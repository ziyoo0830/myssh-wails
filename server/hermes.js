/**
 * 远端 hermes 多 agent 探测。
 *
 * 约定（来自实测）：每个 agent 是 ~/.local/bin 下的一个可执行包装脚本，
 * 名字形如 hermes / agent2 / agent3 …，在 tmux 里以 hermes-<name> 会话保活。
 * 这里只做只读探测：列出 agent、对应的 tmux 会话、进程、以及最近几行画面。
 */
import { Client } from 'ssh2';

const MARK = {
  profiles: '@@PROFILES',
  sessions: '@@SESSIONS',
  procs: '@@PROCS',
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
  `echo ${MARK.preview}`,
  'tmux ls -F "#{session_name}" 2>/dev/null | grep "^hermes-" | while read -r s; do',
  '  echo "~~$s"',
  '  tmux capture-pane -p -J -t "$s" -S -14 2>/dev/null | tail -14',
  'done',
  `echo ${MARK.end}`,
].join('\n');

function execOnce(session, script, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let done = false;
    const finish = (err, out) => {
      if (done) return;
      done = true;
      try { client.end(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(out);
    };
    client.on('ready', () => {
      client.exec(script, (err, stream) => {
        if (err) return finish(err);
        let out = '';
        stream.on('data', (d) => { out += d.toString('utf8'); });
        stream.stderr.on('data', (d) => { out += d.toString('utf8'); });
        stream.on('close', () => finish(null, out));
        return undefined;
      });
    });
    client.on('error', (e) => finish(e));
    client.connect({
      host: session.host,
      port: Number(session.port) || 22,
      username: session.username,
      password: session.auth && session.auth.password ? session.auth.password : undefined,
      privateKey: session.auth && session.auth.keyPath ? undefined : undefined,
      readyTimeout: timeoutMs,
    });
  });
}

/** 从 capture-pane 的最后几行猜状态。 */
function guessState(lines, hasProcess) {
  const text = lines.join('\n');
  if (!hasProcess && !text.trim()) return 'offline';
  if (/Traceback \(most recent call last\)|Error:|error:|异常|failed/i.test(text)) return 'errored';
  if (/[?？]\s*$|\(y\/n\)|继续\?|press (any key|enter)/i.test(text.trim())) return 'blocked';
  if (/^\s*[$#>]\s*$/.test(text.trim().split('\n').pop() || '')) return 'idle';
  if (/正在|working|思考|运行中|⏳|✻|·{2,}/.test(text)) return 'working';
  return hasProcess ? 'working' : 'idle';
}

/**
 * 探测一台主机上的所有 hermes agent。
 * @returns {Promise<{profiles:Array, sessions:Array, agents:Array, raw:string}>}
 */
export async function probeHermes(session) {
  const raw = await execOnce(session, PROBE_SCRIPT);
  const section = (name) => {
    const start = raw.indexOf(name);
    if (start < 0) return '';
    const after = raw.slice(start + name.length);
    const nextIdx = after.search(/@@(PROFILES|SESSIONS|PROCS|PREVIEW|END)/);
    return nextIdx < 0 ? after : after.slice(0, nextIdx);
  };

  const profiles = section(MARK.profiles)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const sessions = section(MARK.sessions)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, attached, activity, created] = line.split('|');
      return {
        name,
        profile: name.replace(/^hermes-/, ''),
        attached: Number(attached) > 0,
        activity: Number(activity) * 1000 || 0,
        created: Number(created) * 1000 || 0,
      };
    });

  const procs = section(MARK.procs)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(/\s+/);
      const pid = Number(parts[0]);
      const cpu = Number(parts[1]) || 0;
      const etimes = Number(parts[2]);
      const args = parts.slice(3).join(' ');
      /*
       * 两种起法都要认：
       *   1) wrapper：tmux new -d -s hermes-agent2 /home/u/.local/bin/agent2
       *   2) 真实进程：.../hermes-agent/.hermes/bin/hermes -p agent2 --cli ...
       */
      const byFlag = args.match(/-p\s+([A-Za-z0-9_-]+)/);
      const byPath = args.match(/\/(hermes|agent[0-9]+)(?:\s|$)/);
      const profile = byFlag ? byFlag[1] : byPath ? byPath[1] : '';
      return { pid, cpu, etimes, profile, args };
    })
    .filter((p) => p.profile);

  const previews = {};
  const previewBlock = section(MARK.preview);
  let current = null;
  for (const line of previewBlock.split('\n')) {
    if (line.startsWith('~~')) {
      current = line.slice(2).trim();
      previews[current] = [];
    } else if (current) {
      previews[current].push(line);
    }
  }

  const agents = profiles.map((name) => {
    const tmuxName = `hermes-${name}`;
    const sess = sessions.find((x) => x.name === tmuxName) || null;
    const proc = procs.find((x) => x.profile === name) || null;
    const lines = previews[tmuxName] || [];
    const inTmux = Boolean(sess);
    return {
      name,
      tmuxSession: tmuxName,
      inTmux,
      running: inTmux || Boolean(proc),
      attached: Boolean(sess && sess.attached),
      pid: proc ? proc.pid : null,
      uptimeSeconds: proc ? proc.etimes : null,
      cpu: proc ? proc.cpu : 0,
      state: sess ? guessState(lines, Boolean(proc)) : proc ? 'working' : 'offline',
      preview: lines.filter((l) => l.trim()).slice(-6).join('\n'),
      lastActivity: sess ? sess.activity : null,
    };
  });

  return { agents, sessions, profiles, raw };
}
