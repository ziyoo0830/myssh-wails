import ssh2 from 'ssh2';
import { buildAuth, verifyHostKey } from './ssh-auth.js';
import { mapError } from './ssh.js';

const { Client } = ssh2;

/**
 * Shell probe that reports running agent processes, their working directories
 * and recently touched session files. Output is a small TSV protocol:
 *   ##PS      -> ps lines (pid, etime, args)
 *   CWD\tpid\tb64
 *   FILE\tmtime\tsize\tb64
 */
const PROBE_SCRIPT = `#!/bin/sh
echo "AGENT_PROBE_V1"
echo "##PS"
(ps -eo pid=,etime=,args= 2>/dev/null || ps -ef 2>/dev/null)
echo "##CWD"
if [ -d /proc ]; then
  ps -eo pid= 2>/dev/null | while read -r p; do
    c=$(readlink /proc/$p/cwd 2>/dev/null)
    [ -n "$c" ] && printf 'CWD\\t%s\\t%s\\n' "$p" "$(printf '%s' "$c" | base64 2>/dev/null | tr -d '\\n')"
  done
fi
echo "##FILES"
for d in "$HOME/.claude" "$HOME/.codex" "$HOME/.dsh" "$HOME/.hermes" "$HOME/.local/share/opencode" "$HOME/.gemini" "$HOME/.aider" "$HOME/.config/opencode" "$HOME/.cache/opencode"; do
  [ -d "$d" ] || continue
  find "$d" -type f \\( -name '*.jsonl' -o -name '*.jsonl.zstd' -o -name '*.json' -o -name '*.log' \\) -mmin -720 2>/dev/null | head -80
done | while read -r f; do
  if stat -c '%Y %s' "$f" >/dev/null 2>&1; then
    m=$(stat -c '%Y' "$f" 2>/dev/null); s=$(stat -c '%s' "$f" 2>/dev/null)
  else
    m=$(stat -f '%m' "$f" 2>/dev/null); s=$(stat -f '%z' "$f" 2>/dev/null)
  fi
  printf 'FILE\\t%s\\t%s\\t%s\\n' "\${m:-0}" "\${s:-0}" "$(printf '%s' "$f" | base64 2>/dev/null | tr -d '\\n')"
done
echo "AGENT_PROBE_END"`;

const AGENT_KINDS = [
  { kind: 'claude', label: 'Claude Code', re: /(^|[\s/])claude([\s]|$)/ },
  { kind: 'codex', label: 'Codex', re: /(^|[\s/])codex([\s]|$)/ },
  { kind: 'dsh', label: 'DeepSeek Harness', re: /(^|[\s/])dsh([\s]|$)/ },
  { kind: 'hermes', label: 'Hermes Agent', re: /(^|[\s/])hermes(-agent)?([\s]|$)/ },
  { kind: 'opencode', label: 'OpenCode', re: /(^|[\s/])opencode([\s]|$)/ },
  { kind: 'aider', label: 'Aider', re: /(^|[\s/])aider([\s]|$)/ },
  { kind: 'gemini', label: 'Gemini CLI', re: /(^|[\s/])gemini([\s]|$)/ },
  { kind: 'qwen', label: 'Qwen Code', re: /(^|[\s/])qwen([\s]|$)/ },
  { kind: 'cursor-agent', label: 'Cursor Agent', re: /cursor-agent/ },
  { kind: 'goose', label: 'Goose', re: /(^|[\s/])goose([\s]|$)/ },
  { kind: 'amp', label: 'Amp', re: /(^|[\s/])amp([\s]|$)/ },
];

const KIND_LABEL = Object.fromEntries(AGENT_KINDS.map((k) => [k.kind, k.label]));

function kindOfPath(filePath) {
  if (filePath.includes('/.claude/')) return 'claude';
  if (filePath.includes('/.codex/')) return 'codex';
  if (filePath.includes('/.dsh/')) return 'dsh';
  if (filePath.includes('/.hermes/')) return 'hermes';
  if (filePath.includes('/opencode/')) return 'opencode';
  if (filePath.includes('/.gemini/')) return 'gemini';
  if (filePath.includes('/.aider')) return 'aider';
  return 'other';
}

function matchKind(args) {
  return AGENT_KINDS.find((k) => k.re.test(args)) || null;
}

function b64decode(value) {
  try {
    return Buffer.from(value, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function parseProbe(output) {
  const processes = [];
  const cwds = new Map();
  const files = [];
  let section = '';

  for (const line of String(output).split(/\r?\n/)) {
    if (!line) continue;
    if (line === '##PS') {
      section = 'ps';
      continue;
    }
    if (line === '##CWD') {
      section = 'cwd';
      continue;
    }
    if (line === '##FILES') {
      section = 'files';
      continue;
    }
    if (line.startsWith('AGENT_PROBE_')) continue;

    if (section === 'ps') {
      const linux = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
      if (linux) {
        processes.push({ pid: Number(linux[1]), etime: linux[2], args: linux[3] });
        continue;
      }
      const bsd = line.match(/^\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(.*)$/);
      if (bsd) processes.push({ pid: Number(bsd[1]), etime: '', args: bsd[2] });
    } else if (section === 'cwd') {
      const m = line.match(/^CWD\t(\d+)\t(\S+)$/);
      if (m) cwds.set(Number(m[1]), b64decode(m[2]));
    } else if (section === 'files') {
      const m = line.match(/^FILE\t(\d+)\t(\d+)\t(\S+)$/);
      if (m) {
        const filePath = b64decode(m[3]);
        if (filePath) files.push({ mtime: Number(m[1]) * 1000, size: Number(m[2]), path: filePath });
      }
    }
  }
  return { processes, cwds, files };
}

function bestSession(files, kind, cwd) {
  const candidates = files.filter((f) => kindOfPath(f.path) === kind);
  if (!candidates.length) return null;
  const encoded = String(cwd || '').replace(/[\\/]/g, '-');
  const exact = encoded ? candidates.filter((f) => f.path.includes(encoded)) : [];
  const pool = exact.length ? exact : candidates;
  return pool.sort((a, b) => b.mtime - a.mtime)[0];
}

function buildAgents({ processes, cwds, files }, host, now = Date.now()) {
  const agents = [];
  const seenPids = new Set();

  for (const proc of processes) {
    if (seenPids.has(proc.pid)) continue;
    if (/AGENT_PROBE|AGENT_FEED|base64 -d/.test(proc.args)) continue;
    const kind = matchKind(proc.args);
    if (!kind) continue;
    seenPids.add(proc.pid);
    const cwd = cwds.get(proc.pid) || '';
    const session = bestSession(files, kind.kind, cwd);
    const lastActivity = session ? session.mtime : now;
    const age = now - lastActivity;
    const status = age < 90_000 ? 'working' : 'idle';
    agents.push({
      id: `${host}:${proc.pid}`,
      kind: kind.kind,
      label: kind.label,
      pid: proc.pid,
      etime: proc.etime,
      command: proc.args.slice(0, 240),
      cwd,
      sessionPath: session ? session.path : null,
      sessionSize: session ? session.size : 0,
      lastActivity,
      status,
      hasProcess: true,
    });
  }

  const usedSessions = new Set(agents.map((a) => a.sessionPath).filter(Boolean));
  for (const file of files) {
    if (usedSessions.has(file.path)) continue;
    const kind = kindOfPath(file.path);
    if (kind === 'other') continue;
    if (now - file.mtime > 3 * 60 * 60 * 1000) continue;
    usedSessions.add(file.path);
    agents.push({
      id: `${host}:file:${file.path}`,
      kind,
      label: KIND_LABEL[kind] || kind,
      pid: null,
      etime: '',
      command: '',
      cwd: '',
      sessionPath: file.path,
      sessionSize: file.size,
      lastActivity: file.mtime,
      status: 'stopped',
      hasProcess: false,
    });
  }

  return agents
    .sort((a, b) => {
      const weight = { working: 0, idle: 1, blocked: 2, stopped: 3 };
      if (weight[a.status] !== weight[b.status]) return weight[a.status] - weight[b.status];
      return b.lastActivity - a.lastActivity;
    })
    .slice(0, 40);
}

function parseEvents(text, kind) {
  const events = [];
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj = null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      obj = null;
    }
    if (!obj) {
      events.push({ role: 'raw', text: trimmed.slice(0, 2000) });
      continue;
    }
    if (kind === 'claude' || (obj.type === 'user' || obj.type === 'assistant') && obj.message) {
      const role = obj.message && obj.message.role ? obj.message.role : obj.type;
      const blocks = obj.message && Array.isArray(obj.message.content) ? obj.message.content : [];
      if (typeof obj.message?.content === 'string') {
        events.push({ role, text: obj.message.content.slice(0, 4000), ts: obj.timestamp });
        continue;
      }
      for (const block of blocks) {
        if (block.type === 'text') {
          events.push({ role, text: String(block.text || '').slice(0, 4000), ts: obj.timestamp });
        } else if (block.type === 'tool_use') {
          const input = block.input ? JSON.stringify(block.input).slice(0, 300) : '';
          events.push({ role: 'tool', text: `${block.name || 'tool'} ${input}`, ts: obj.timestamp, tool: block.name });
        } else if (block.type === 'tool_result') {
          const content = typeof block.content === 'string' ? block.content : JSON.stringify(block.content || '');
          events.push({ role: 'tool-result', text: content.slice(0, 600), ts: obj.timestamp });
        }
      }
      if (!blocks.length && !obj.message?.content && obj.message?.content !== '') {
        events.push({ role, text: '', ts: obj.timestamp });
      }
    } else if (kind === 'codex' || obj.type === 'response_item' || obj.type === 'event_msg') {
      const payload = obj.payload || obj;
      const text = payload.message || payload.text || payload.content || '';
      const role = payload.role || (payload.type === 'function_call' ? 'tool' : 'assistant');
      events.push({
        role,
        text: typeof text === 'string' ? text.slice(0, 4000) : JSON.stringify(text).slice(0, 4000),
        ts: obj.timestamp || obj.ts,
      });
    } else if (obj.role || obj.message) {
      const text = typeof obj.message === 'string' ? obj.message : obj.text || '';
      events.push({ role: obj.role || 'assistant', text: String(text).slice(0, 4000), ts: obj.timestamp });
    } else {
      events.push({ role: 'raw', text: trimmed.slice(0, 2000) });
    }
  }
  return events.slice(-200);
}

export function attachAgentSocket(ws) {
  let client = null;
  let current = null;
  let probeTimer = null;
  let probing = false;
  let hostKeyError = null;
  let allowedPaths = new Set();

  const send = (obj) => {
    try {
      if (ws.readyState === 1) ws.send(JSON.stringify(obj));
    } catch {
      /* ignore */
    }
  };

  function stop() {
    if (probeTimer) clearInterval(probeTimer);
    probeTimer = null;
    probing = false;
    if (client) {
      try {
        client.end();
      } catch {
        /* ignore */
      }
    }
    client = null;
    current = null;
    allowedPaths = new Set();
  }

  function runExec(command, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (!client) return reject(new Error('机器尚未连接'));
      client.exec(command, { pty: false }, (err, stream) => {
        if (err) return reject(err);
        let out = '';
        let errOut = '';
        const timer = setTimeout(() => {
          try {
            stream.close();
          } catch {
            /* ignore */
          }
          reject(new Error('远程命令超时'));
        }, timeoutMs);
        stream.on('data', (chunk) => {
          out += chunk.toString('utf8');
          if (out.length > 2 * 1024 * 1024) {
            try {
              stream.close();
            } catch {
              /* ignore */
            }
          }
        });
        stream.stderr.on('data', (chunk) => {
          errOut += chunk.toString('utf8');
        });
        stream.on('close', () => {
          clearTimeout(timer);
          resolve({ out, errOut });
        });
      });
    });
  }

  async function probe() {
    if (!client || probing) return;
    probing = true;
    try {
      const { out } = await runExec(PROBE_SCRIPT, 25000);
      const parsed = parseProbe(out);
      allowedPaths = new Set(parsed.files.map((f) => f.path));
      const agents = buildAgents(parsed, current.host);
      send({
        type: 'agents',
        agents,
        machine: { host: current.host, port: current.port, sessionId: current.sessionId },
        scannedAt: Date.now(),
      });
    } catch (err) {
      send({ type: 'machine', state: 'error', message: mapError(err) });
    } finally {
      probing = false;
    }
  }

  function start(config, sessionId) {
    stop();
    const host = String(config.host || '').trim();
    const port = Number(config.port) || 22;
    const username = String(config.username || '').trim();
    if (!host || !username) {
      send({ type: 'machine', state: 'error', message: '机器信息不完整' });
      return;
    }
    current = { host, port, username, sessionId };

    let auth;
    try {
      auth = buildAuth(config.auth || {});
    } catch (err) {
      send({ type: 'machine', state: 'error', message: err.message });
      return;
    }

    const c = new Client();
    client = c;
    send({ type: 'machine', state: 'connecting', host, port, sessionId });

    c.on('ready', () => {
      send({ type: 'machine', state: 'connected', host, port, sessionId });
      probe();
      probeTimer = setInterval(probe, 6000);
    });
    c.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
      finish(prompts.map(() => String((config.auth && config.auth.password) || '')));
    });
    c.on('error', (err) => {
      if (probeTimer) {
        clearInterval(probeTimer);
        probeTimer = null;
      }
      send({ type: 'machine', state: 'error', message: hostKeyError || mapError(err) });
    });
    c.on('close', () => {
      if (probeTimer) {
        clearInterval(probeTimer);
        probeTimer = null;
      }
      if (client === c) {
        client = null;
        send({ type: 'machine', state: 'closed' });
      }
    });

    try {
      c.connect({
        host,
        port,
        username,
        readyTimeout: 25000,
        keepaliveInterval: 15000,
        keepaliveCountMax: 4,
        tryKeyboard: auth.method === 'keyboard-interactive' || auth.method === 'auto',
        hostVerifier: (key) => {
          const result = verifyHostKey({
            host,
            port,
            key,
            acceptNewHostKey: Boolean(config.acceptNewHostKey),
            onEvent: (event) => send({ type: 'hostkey', ...event }),
          });
          if (!result.ok) hostKeyError = result.error;
          return result.ok;
        },
        ...auth.opts,
      });
    } catch (err) {
      send({ type: 'machine', state: 'error', message: mapError(err) });
    }
  }

  async function feed(msg) {
    const filePath = String(msg.path || '');
    if (!filePath || !allowedPaths.has(filePath)) {
      send({ type: 'feed', ok: false, agentId: msg.agentId, error: '该文件不在最近扫描结果中' });
      return;
    }
    const kind = msg.kind || kindOfPath(filePath);
    const lines = Math.min(400, Math.max(20, Number(msg.lines) || 120));
    let command;
    if (filePath.endsWith('.zstd')) {
      command = `command -v zstd >/dev/null 2>&1 && zstd -dc ${shQuote(filePath)} | tail -n ${lines} || tail -c 20000 ${shQuote(filePath)}`;
    } else {
      command = `tail -n ${lines} -- ${shQuote(filePath)} 2>/dev/null || tail -n ${lines} ${shQuote(filePath)}`;
    }
    try {
      const { out } = await runExec(command, 20000);
      const events = parseEvents(out, kind);
      send({
        type: 'feed',
        ok: true,
        agentId: msg.agentId,
        path: filePath,
        kind,
        events,
        scannedAt: Date.now(),
      });
    } catch (err) {
      send({ type: 'feed', ok: false, agentId: msg.agentId, path: filePath, error: mapError(err) });
    }
  }

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    switch (msg.type) {
      case 'watch':
        start(msg.config || {}, msg.sessionId || null);
        break;
      case 'stop':
        stop();
        break;
      case 'feed':
        await feed(msg);
        break;
      case 'ping':
        send({ type: 'pong' });
        break;
      default:
        break;
    }
  });

  ws.on('close', stop);
  ws.on('error', stop);
}
