/**
 * Agent 探测与「提供方」注册表。
 *
 * 目标：Ctrl+K 弹出的状态面板不只认 hermes，还能认其它终端 agent
 * （Claude Code / Codex / OpenCode / Gemini CLI …）。以后要加新类型，
 * 只要在 PROVIDERS 里加一项，实现 detect(ctx) 即可，界面无需改动。
 *
 * ctx 是一次 SSH 探测拿到的公共数据：
 *   { profiles, sessions, procs, panes, previews }
 *   - profiles：~/.local/bin 下的 agent 包装脚本名（hermes / agent2 …）
 *   - sessions：tmux 会话（name / attached / activity / created）
 *   - procs   ：进程（pid / cpu / etimes / profile）
 *   - panes   ：tmux 窗格（session / pid / 前台命令，用来认 CLI agent）
 *   - previews：每个 tmux 会话最近若干行画面（session -> string）
 */
import { Client } from 'ssh2';
import { buildAuth, verifyHostKey } from './ssh-auth.js';
import { classify, extractChoices, extractQuestion } from './agent-state.js';

const MARK = {
  profiles: '@@PROFILES',
  sessions: '@@SESSIONS',
  procs: '@@PROCS',
  panes: '@@PANES',
  cpu: '@@CPU',
  preview: '@@PREVIEW',
  end: '@@END',
};

const PROBE_SCRIPT = [
  'BIN="$HOME/.local/bin"',
  `echo ${MARK.profiles}`,
  'ls -1 "$BIN" 2>/dev/null | grep -E "^(hermes|agent[0-9]+)$" | sort',
  `echo ${MARK.sessions}`,
  'tmux ls -F "#{session_name}|#{session_attached}|#{session_activity}|#{session_created}" 2>/dev/null',
  `echo ${MARK.procs}`,
  'ps -eo pid,pcpu,etimes,args 2>/dev/null | grep -E "hermes-agent/.hermes/bin/hermes|$BIN/(hermes|agent[0-9]+)" | grep -v grep',
  `echo ${MARK.panes}`,
  'tmux list-panes -a -F "#{session_name}|#{pane_pid}|#{pane_current_command}|#{pane_current_path}" 2>/dev/null',
  /*
   * ps 的 pcpu 是「进程生命周期平均值」，agent 干完活后还会挂着很高的旧值，
   * 所以这里采样两次 /proc/<pid>/stat 自己算瞬时占用。
   */
  `echo ${MARK.cpu}`,
  'HZ=$(getconf CLK_TCK 2>/dev/null || echo 100)',
  'echo "H $HZ"',
  'PIDS=$(ps -eo pid,args 2>/dev/null | grep -E "hermes-agent/.hermes/bin/hermes|$BIN/(hermes|agent[0-9]+)" | grep -v grep | grep -v "tmux new" | awk "{print \\$1}")',
  'for p in $PIDS; do echo "B $p $(awk "{print \\$14+\\$15}" /proc/$p/stat 2>/dev/null)"; done',
  'sleep 0.6',
  'for p in $PIDS; do',
  '  T=$(awk "{print \\$14+\\$15}" /proc/$p/stat 2>/dev/null)',
  '  PP=$(awk "/^PPid:/{print \\$2}" /proc/$p/status 2>/dev/null)',
  '  C=$(tr "\\000" " " < /proc/$p/cmdline 2>/dev/null)',
  '  D=$(readlink /proc/$p/cwd 2>/dev/null)',
  '  echo "A $p $T $PP $C ||CWD||$D"',
  'done',
  `echo ${MARK.preview}`,
  'tmux ls -F "#{session_name}" 2>/dev/null | head -20 | while read -r s; do',
  '  echo "~~$s"',
  /*
   * 注意：这里不能接 `| tail -14`。tmux capture-pane 在非交互 exec 环境里
   * 把内容写进 pty，套一层管道会让它变成空输出 —— 结果就是面板永远显示
   * 「空闲」（画面为空）。-S -14 本身已经限定了取最近 14 行，不需要 tail。
   */
  '  tmux capture-pane -p -J -t "$s" -S -14 2>/dev/null',
  'done',
  `echo ${MARK.end}`,
].join('\n');

/* ─────────────────────────── 连接池 ───────────────────────────
 * 监控每 5~6 秒扫一次所有主机。如果每次扫描都重新握手，主机一多
 * 服务器上的登录日志就会被刷屏，而且 20 秒的握手超时会让面板明显卡顿。
 * 这里按「用户@主机:端口」复用连接：扫描和面板动作共用同一条连接，
 * 空闲 90 秒后自动关掉。连接挂了就丢掉、下次重连。
 */
const POOL_IDLE_MS = 90_000;
const CONNECT_TIMEOUT_MS = 8000;
const pool = new Map();
let sweepTimer = null;

function poolKey(session) {
  return `${session.username || ''}@${session.host}:${Number(session.port) || 22}`;
}

/** 建立一条新连接：支持密码 / 私钥 / ssh-agent / keyboard-interactive，并走 TOFU 主机密钥校验 */
function openClient(session) {
  const host = String(session.host || '').trim();
  const port = Number(session.port) || 22;
  const username = String(session.username || '').trim();
  let auth;
  try {
    auth = buildAuth(session.auth || {});
  } catch (err) {
    return Promise.reject(err);
  }

  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    let hostKeyError = null;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { client.end(); } catch { /* ignore */ }
      reject(err);
    };

    client.on('ready', () => {
      if (settled) return;
      settled = true;
      resolve(client);
    });
    client.on('error', (err) => fail(hostKeyError || err));
    client.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
      const password = String((session.auth && session.auth.password) || '');
      finish(prompts.map(() => password));
    });

    try {
      client.connect({
        host,
        port,
        username,
        readyTimeout: CONNECT_TIMEOUT_MS,
        keepaliveInterval: 15000,
        keepaliveCountMax: 4,
        tryKeyboard: auth.method === 'keyboard-interactive' || auth.method === 'auto',
        hostVerifier: (key) => {
          const result = verifyHostKey({
            host,
            port,
            key,
            acceptNewHostKey: Boolean(session.acceptNewHostKey),
          });
          if (!result.ok) hostKeyError = new Error(result.error);
          return result.ok;
        },
        ...auth.opts,
      });
    } catch (err) {
      fail(err);
    }
  });
}

function ensureSweep() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of pool) {
      if (entry.pending) continue;
      if (now - entry.lastUsed < POOL_IDLE_MS) continue;
      pool.delete(key);
      try { entry.client.end(); } catch { /* ignore */ }
    }
  }, 30_000);
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
}

async function acquireClient(session) {
  const key = poolKey(session);
  const entry = pool.get(key);
  if (entry) {
    if (entry.client) {
      entry.lastUsed = Date.now();
      return entry.client;
    }
    if (entry.pending) return entry.pending;
  }

  const pending = openClient(session)
    .then((client) => {
      const fresh = { client, pending: null, lastUsed: Date.now() };
      pool.set(key, fresh);
      client.on('close', () => {
        if (pool.get(key) === fresh) pool.delete(key);
      });
      client.on('error', () => {
        if (pool.get(key) === fresh) pool.delete(key);
      });
      ensureSweep();
      return client;
    })
    .catch((err) => {
      const current = pool.get(key);
      if (current && current.pending === pending) pool.delete(key);
      throw err;
    });

  pool.set(key, { client: null, pending, lastUsed: Date.now() });
  return pending;
}

function execOnClient(client, script, timeoutMs) {
  return new Promise((resolve, reject) => {
    client.exec(script, (err, stream) => {
      if (err) return reject(err);
      let out = '';
      let done = false;
      const finish = (error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(out);
      };
      const timer = setTimeout(() => {
        try { stream.close(); } catch { /* ignore */ }
        finish(new Error('远程命令超时'));
      }, timeoutMs);
      stream.on('data', (d) => { out += d.toString('utf8'); });
      stream.stderr.on('data', (d) => { out += d.toString('utf8'); });
      stream.on('close', () => finish());
      stream.on('error', (e) => finish(e));
      return undefined;
    });
  });
}

/** 在复用连接上执行一段脚本；连接已经死掉时重连一次再试 */
export async function execOn(session, script, timeoutMs = 20000) {
  const key = poolKey(session);
  try {
    const client = await acquireClient(session);
    return await execOnClient(client, script, timeoutMs);
  } catch (err) {
    if (!pool.has(key)) {
      const client = await acquireClient(session);
      return await execOnClient(client, script, timeoutMs);
    }
    throw err;
  }
}

function sections(raw) {
  const get = (name) => {
    const start = raw.indexOf(name);
    if (start < 0) return '';
    const after = raw.slice(start + name.length);
    const next = after.search(/@@(PROFILES|SESSIONS|PROCS|PANES|CPU|PREVIEW|END)/);
    return next < 0 ? after : after.slice(0, next);
  };
  return {
    profiles: get(MARK.profiles).split('\n').map((l) => l.trim()).filter(Boolean),
    sessions: get(MARK.sessions)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const [name, attached, activity, created] = line.split('|');
        return {
          name,
          attached: Number(attached) > 0,
          activity: Number(activity) * 1000 || 0,
          created: Number(created) * 1000 || 0,
        };
      }),
    procs: get(MARK.procs)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split(/\s+/);
        const args = parts.slice(3).join(' ');
        const byFlag = args.match(/-p\s+([A-Za-z0-9_-]+)/);
        const byPath = args.match(/\/(hermes|agent[0-9]+)(?:\s|$)/);
        return {
          pid: Number(parts[0]),
          cpu: Number(parts[1]) || 0,
          etimes: Number(parts[2]),
          profile: byFlag ? byFlag[1] : byPath ? byPath[1] : '',
          args,
        };
      })
      .filter((p) => p.profile),
    panes: get(MARK.panes)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const [session, pid, command, cwd] = line.split('|');
        return { session, pid: Number(pid), command: command || '', cwd: cwd || '' };
      }),
    /*
     * 瞬时 CPU：探测脚本采样两次 /proc/<pid>/stat，这里算差值。
     * 返回值形如 { pid: 23.4 }。
     */
    cpuByPid: (() => {
      const before = new Map();
      const after = new Map();
      const profiles = new Map();
      const parents = new Map();
      const cwds = new Map();
      // 完整命令行（含用户手动加的 --model / --provider 等参数），
      // 重启 agent 时原样重放，避免参数丢失
      const cmds = new Map();
      let hz = 100;
      for (const line of get(MARK.cpu).split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(/\s+/);
        if (parts[0] === 'H') {
          hz = Number(parts[1]) || 100;
        } else if (parts[0] === 'B') {
          before.set(Number(parts[1]), Number(parts[2]) || 0);
        } else if (parts[0] === 'A') {
          const pid = Number(parts[1]);
          after.set(pid, Number(parts[2]) || 0);
          parents.set(pid, Number(parts[3]) || 0);
          const raw = parts.slice(4).join(' ');
          /*
           * 探测脚本在命令行后面用 ||CWD|| 分隔符拼了进程的工作目录
           * （readlink /proc/<pid>/cwd）。没有 tmux 会话时靠它拿 cwd。
           */
          const cut = raw.indexOf('||CWD||');
          const cmd = cut >= 0 ? raw.slice(0, cut) : raw;
          const cwd = cut >= 0 ? raw.slice(cut + 7).trim() : '';
          const byFlag = cmd.match(/-p\s+([A-Za-z0-9_-]+)/);
          const byPath = cmd.match(/\/(hermes|agent[0-9]+)(?:\s|$)/);
          profiles.set(pid, byFlag ? byFlag[1] : byPath ? byPath[1] : '');
          if (cwd) cwds.set(pid, cwd);
          if (cmd) cmds.set(pid, cmd.trim());
        }
      }
      const out = {};
      for (const [pid, ticks] of after) {
        const prev = before.get(pid);
        if (prev === undefined) continue;
        // ticks 是 USER_HZ 单位，采样间隔 0.6 秒
        out[pid] = Math.max(0, ((ticks - prev) / hz / 0.6) * 100);
      }
      /*
       * 真正的计算在子进程里（hermes 的 python），
       * 所以按 profile 汇总时要把它的直接子进程也算进来。
       */
      const totalByProfile = {};
      for (const [pid, cpu] of Object.entries(out)) {
        const profile = profiles.get(Number(pid));
        if (!profile) continue;
        totalByProfile[profile] = (totalByProfile[profile] || 0) + cpu;
        for (const [childPid, parentPid] of parents) {
          if (parentPid === Number(pid) && out[childPid]) totalByProfile[profile] += out[childPid];
        }
      }
      return {
        byPid: out,
        profileOf: Object.fromEntries(profiles),
        totalByProfile,
        cwdByPid: Object.fromEntries(cwds),
        cmdByPid: Object.fromEntries(cmds),
      };
    })(),
    previews: (() => {
      const map = {};
      let current = null;
      for (const line of get(MARK.preview).split('\n')) {
        if (line.startsWith('~~')) {
          current = line.slice(2).trim();
          map[current] = [];
        } else if (current) {
          map[current].push(line);
        }
      }
      return map;
    })(),
  };
}

/** 一次 SSH 拿到所有公共数据 */
export async function runProbe(session) {
  const raw = await execOn(session, PROBE_SCRIPT);
  return { raw, ...sections(raw) };
}

/** 每个 tmux 会话最近几行画面 */
function previewOf(ctx, name) {
  const lines = (ctx.previews[name] || []).filter((l) => l.trim());
  return lines.slice(-24).join('\n');
}

function stateOf(preview, cpu, running) {
  return classify({ preview, cpu, running, changed: false });
}

/* ───────────────────────── 提供方注册表 ───────────────────────── */

/**
 * 已知的终端 CLI agent：按 tmux 窗格的前台命令识别。
 * 以后加新 agent，往这里加一行即可。
 */
const CLI_AGENTS = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  aider: 'Aider',
  goose: 'Goose',
  cursor: 'Cursor',
  qwen: 'Qwen Code',
  crush: 'Crush',
  amp: 'Amp',
};

export const PROVIDERS = [
  {
    id: 'hermes',
    label: 'Hermes',
    /** 包装脚本 hermes / agentN + tmux 会话 hermes-<name> */
    detect(ctx) {
      return ctx.profiles.map((name) => {
        const tmuxName = `hermes-${name}`;
        const sess = ctx.sessions.find((s) => s.name === tmuxName) || null;
        const proc = ctx.procs.find((p) => p.profile === name) || null;
        const preview = previewOf(ctx, tmuxName);
        const running = Boolean(sess) || Boolean(proc);
        // 瞬时 CPU（含子进程），比 ps 的平均值可靠
        const live = ctx.cpuByPid && ctx.cpuByPid.totalByProfile ? ctx.cpuByPid.totalByProfile[name] : undefined;
        const cpu = live !== undefined ? live : proc ? proc.cpu : 0;
        const verdict = running ? stateOf(preview, cpu, true) : { state: 'offline', reason: '没有进程也没有 tmux 会话' };
        const blocked = verdict.state === 'blocked';
        // 工作目录：重启时用它把 agent 拉回原来的目录。
        // 优先取 tmux 窗格路径；没有 tmux 会话时退回到进程的 /proc/<pid>/cwd。
        const pane = ctx.panes.find((p) => p.session === tmuxName) || null;
        const procCwd =
          proc && ctx.cpuByPid && ctx.cpuByPid.cwdByPid ? ctx.cpuByPid.cwdByPid[proc.pid] || '' : '';
        const cwd = (pane && pane.cwd) || procCwd || '';
        /*
         * 完整命令行：用户可能手动加了 --model / --provider 之类的参数，
         * 重启时原样重放才不会丢。取不到（进程已退出）就是空串。
         */
        const procCmd =
          proc && ctx.cpuByPid && ctx.cpuByPid.cmdByPid ? ctx.cpuByPid.cmdByPid[proc.pid] || '' : '';
        // 只保留可执行文件之后的参数部分，重放时由 launchAgent 自己拼可执行文件
        const extraArgs = procCmd ? procCmd.replace(/^.*?\/(hermes|agent[0-9]+)(\s+|$)/, '').trim() : '';
        return {
          id: `hermes:${name}`,
          provider: 'hermes',
          kind: 'hermes',
          name,
          label: `hermes-${name}`,
          tmuxSession: tmuxName,
          inTmux: Boolean(sess),
          attached: Boolean(sess && sess.attached),
          running,
          cwd: cwd,
          cmdline: extraArgs,
          pid: proc ? proc.pid : null,
          cpu: Math.round(cpu * 10) / 10,
          uptimeSeconds: proc ? proc.etimes : null,
          state: verdict.state,
          reason: verdict.reason,
          question: blocked ? extractQuestion(preview) : '',
          choices: blocked ? extractChoices(preview) : [],
          preview,
          lastActivity: sess ? sess.activity : null,
        };
      });
    },
  },
  {
    id: 'cli',
    label: '终端 Agent',
    /** 其它 CLI agent：看 tmux 窗格的前台命令 */
    detect(ctx) {
      const seen = new Set();
      const out = [];
      for (const pane of ctx.panes) {
        const cmd = (pane.command || '').toLowerCase();
        const kind = Object.keys(CLI_AGENTS).find((k) => cmd === k || cmd.startsWith(`${k}-`));
        if (!kind) continue;
        if (seen.has(pane.session)) continue;
        seen.add(pane.session);
        const preview = previewOf(ctx, pane.session);
        const proc = ctx.procs.find((p) => p.pid === pane.pid) || null;
        out.push({
          id: `cli:${pane.session}`,
          provider: 'cli',
          kind,
          name: pane.session,
          label: `${CLI_AGENTS[kind]}`,
          tmuxSession: pane.session,
          inTmux: true,
          attached: Boolean((ctx.sessions.find((s) => s.name === pane.session) || {}).attached),
          running: true,
          cwd: pane.cwd || '',
          pid: pane.pid,
          cpu: proc ? proc.cpu : 0,
          uptimeSeconds: null,
          // stateOf 返回 { state, reason }，这里只取状态字符串
          ...(() => {
            const verdict = stateOf(preview, proc ? proc.cpu : 0, true);
            return { state: verdict.state, reason: verdict.reason };
          })(),
          preview,
          lastActivity: null,
        });
      }
      return out;
    },
  },
];

/** 探测一台主机上所有提供方发现的 agent */
export async function scanAgents(session) {
  const ctx = await runProbe(session);
  const agents = [];
  const used = [];
  for (const provider of PROVIDERS) {
    try {
      const found = provider.detect(ctx);
      if (found.length) used.push({ id: provider.id, label: provider.label, count: found.length });
      agents.push(...found);
    } catch (err) {
      /* 单个提供方失败不影响其它 */
    }
  }
  return { providers: used, agents, sessions: ctx.sessions, raw: ctx.raw };
}

/**
 * 多主机总览：并发扫描一组会话，单台失败不影响其它主机。
 * 返回每台主机一条记录，agents 里带上 host / hostLabel 方便面板直接渲染。
 */
export async function scanHosts(sessions, options = {}) {
  const list = (sessions || []).filter((session) => session && session.host);
  const concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 4));
  const results = new Array(list.length);
  let next = 0;

  const worker = async () => {
    while (next < list.length) {
      const index = next;
      next += 1;
      const session = list[index];
      const startedAt = Date.now();
      const label = session.name || `${session.username || ''}@${session.host}`;
      try {
        const scan = await scanAgents(session);
        results[index] = {
          sessionId: session.id || null,
          host: session.host,
          port: Number(session.port) || 22,
          label,
          ok: true,
          agents: (scan.agents || []).map((agent) => ({
            ...agent,
            host: session.host,
            hostLabel: label,
          })),
          providers: scan.providers || [],
          scannedAt: Date.now(),
          elapsed: Date.now() - startedAt,
        };
      } catch (err) {
        results[index] = {
          sessionId: session.id || null,
          host: session.host,
          port: Number(session.port) || 22,
          label,
          ok: false,
          error: (err && err.message) || '探测失败',
          agents: [],
          scannedAt: Date.now(),
          elapsed: Date.now() - startedAt,
        };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
  return results;
}

/**
 * 停掉一个 agent 的 tmux 会话（等价于 tmux kill-session -t <name>）。
 * 只允许合法的会话名，避免拼进 shell。
 */
export async function stopAgent(session, tmuxSession) {
  const name = String(tmuxSession || '');
  if (!/^[A-Za-z0-9._:-]+$/.test(name)) throw new Error('会话名不合法');
  /*
   * 停止必须可验证。
   *
   * 原来写的是 `kill-session ... || true`，失败也当成功——面板说「已停止」，
   * 但 agent 可能还在跑。Orca 的语义是：沉默、超时、无法验证都不算退出证明。
   * 所以 kill 完要回读一次 has-session，确认真的没了。
   */
  const out = await execOn(
    session,
    [
      `tmux kill-session -t '${name}' 2>&1`,
      'sleep 0.4',
      `tmux has-session -t '${name}' 2>/dev/null && echo __ALIVE__ || echo __GONE__`,
    ].join('; ')
  );
  if (out.includes('__ALIVE__')) {
    throw new Error(`停止失败：会话 ${name} 仍然存在（可能没有权限或被占用）`);
  }
  return { ok: true, session: name, output: out.trim() };
}

/** tmux 里发一段字面文本（-l 保证特殊字符不被当按键解释） */
function sendKeysCmd(tmuxSession, text) {
  const escaped = JSON.stringify(String(text));
  return `tmux send-keys -t '${tmuxSession}' -l ${escaped}`;
}

/**
 * 给 agent 追加指令。
 * steer=true 时先打断当前轮次（Esc），再投递 —— 对应 herdr2 的 `--steer`。
 */
export async function sendToAgent(session, tmuxSession, text, options = {}) {
  const name = String(tmuxSession || '');
  if (!/^[A-Za-z0-9._:-]+$/.test(name)) throw new Error('会话名不合法');
  const body = String(text || '').trim();
  if (!body) throw new Error('消息不能为空');
  const steps = [];
  if (options.steer) {
    steps.push(`tmux send-keys -t '${name}' Escape`);
    steps.push('sleep 0.4');
  }
  /*
   * answer 模式：agent 正停在确认框里等你回答。
   * 此时先把输入行清干净（Ctrl+U），再打字，避免和残留内容拼在一起。
   * task 模式：正常追加指令。
   */
  const mode = options.mode === 'answer' ? 'answer' : 'task';
  if (mode === 'answer') {
    steps.push(`tmux send-keys -t '${name}' C-u`);
    steps.push('sleep 0.15');
  }
  steps.push(sendKeysCmd(name, body));
  steps.push('sleep 0.3');
  steps.push(`tmux send-keys -t '${name}' Enter`);
  await execOn(session, steps.join('; '));
  return { ok: true, session: name, steer: Boolean(options.steer), mode };
}

/**
 * 在确认框里选一项（一键审批）。
 * 用方向键把光标挪到目标项再回车，比直接发数字更稳。
 */
export async function answerAgent(session, tmuxSession, options = {}) {
  const name = String(tmuxSession || '');
  if (!/^[A-Za-z0-9._:-]+$/.test(name)) throw new Error('会话名不合法');
  const target = Number(options.index);
  const current = Number(options.current) || 1;
  if (!Number.isFinite(target) || target < 1 || target > 9) throw new Error('选项序号不合法');
  const steps = [];
  const delta = target - current;
  const key = delta > 0 ? 'Down' : 'Up';
  for (let i = 0; i < Math.abs(delta); i += 1) steps.push(`tmux send-keys -t '${name}' ${key}`);
  if (steps.length) steps.push('sleep 0.2');
  steps.push(`tmux send-keys -t '${name}' Enter`);
  await execOn(session, steps.join('; '));
  return { ok: true, session: name, index: target };
}

/** 启动一个新的 agent（可选工作目录 / 权限模式 / git worktree） */
export async function launchAgent(session, options = {}) {
  const agent = String(options.agent || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!agent) throw new Error('agent 名称不合法');
  const tmuxSession = `hermes-${agent}`;
  const flags = [];
  const mode = String(options.permissionMode || 'default');
  if (mode === 'yolo') flags.push('--yolo');
  else if (mode === 'checkpoints') flags.push('--checkpoints');
  if (options.worktree) flags.push('--worktree');
  /*
   * 重放用户原来的额外参数（--model xxx、--provider yyy 等）。
   * 白名单式校验：只放行字母数字、横线、下划线、点、等号、斜杠、@、空格和冒号，
   * 拒绝引号、分号、$、反引号等所有能拼出 shell 语句的字符。
   */
  const rawExtra = String(options.extraArgs || '').trim();
  if (rawExtra) {
    if (!/^[A-Za-z0-9._:=@\/ -]+$/.test(rawExtra)) {
      throw new Error('额外参数含不支持的字符，已拒绝');
    }
    flags.push(rawExtra);
  }
  const cwd = String(options.cwd || '').trim();
  const dirArg = cwd ? ` -c ${JSON.stringify(cwd)}` : '';
  const cmd = `"$HOME/.local/bin/${agent}"${flags.length ? ' ' + flags.join(' ') : ''}`;
  const script = [
    `tmux kill-session -t '${tmuxSession}' 2>/dev/null || true`,
    `tmux new -d -s '${tmuxSession}'${dirArg} ${JSON.stringify(cmd)} 2>&1 || true`,
    'sleep 1',
    `tmux has-session -t '${tmuxSession}' 2>/dev/null && echo STARTED || echo FAILED`,
  ].join('; ');
  const out = await execOn(session, script);
  if (!out.includes('STARTED')) throw new Error('启动失败：' + out.trim().slice(0, 120));
  return { ok: true, session: tmuxSession, flags, cwd: cwd || null };
}
