/**
 * 远程 agent 扫描：给 Ctrl+K 表格兜底。
 *
 * 为什么需要：窗格里的 OSC 7501 上报只覆盖「在本程序窗格里跑的」agent。
 * 如果你用 MobaXterm / 系统 ssh 跑 agent2，MySSH 收不到任何上报。
 *
 * 这时靠读 hermes 自己写在磁盘上的运行时状态：
 *   ~/.hermes/profiles/<name>/runtime/active_sessions.json  → 有没有活跃会话
 *   ~/.hermes/profiles/<name>/state.db 的 async_delegations → 有没有后台任务在跑
 *   ps                                                   → 进程在不在
 *
 * 只能判断「在跑 / 没跑」，判断不了「忙碌 / 空闲」—— 那要靠 OSC。
 * 所以表格里外部 agent 显示「运行中」，窗格里的显示精确状态。
 */
import { execOn } from './agent-providers.js';

/**
 * 读远程主机的 agent 清单。
 * @returns {Promise<Array<{name,label,running,pid,busy,activeSessions}>>}
 */
export async function listAgents(session) {
  /*
   * 一次 SSH 拿全部信息。用 python 读 json/sqlite 比 shell 拼接可靠，
   * 而且 sqlite 只能通过 python（或 sqlite3 CLI，不一定装了）读。
   */
  const py = `
import json, os, sqlite3, sys

home = os.path.expanduser('~/.hermes/profiles')
bin_dir = os.path.expanduser('~/.local/bin')

# 1) profile 清单：~/.local/bin 下的 hermes / agentN
names = set()
try:
    for f in os.listdir(bin_dir):
        if f == 'hermes' or (f.startswith('agent') and f[5:].isdigit()):
            names.add(f)
except OSError:
    pass

# 2) 进程：谁在跑
procs = {}
for pid_dir in os.listdir('/proc'):
    if not pid_dir.isdigit():
        continue
    try:
        with open('/proc/%s/cmdline' % pid_dir, 'rb') as fh:
            args = fh.read().decode('utf-8', 'replace').replace('\\x00', ' ').strip()
    except OSError:
        continue
    if 'bin/hermes' not in args or 'hermes-agent' not in args:
        continue
    # 从 -p <profile> 或 /<hermes|agentN> 里认出 profile
    prof = ''
    parts = args.split()
    for i, p in enumerate(parts):
        if p == '-p' and i + 1 < len(parts):
            prof = parts[i + 1]
            break
    if not prof:
        import re as _re
        m = _re.search(r'/(hermes|agent\\d+)(?:\\s|$)', args)
        prof = m.group(1) if m else 'hermes'
    procs.setdefault(prof, int(pid_dir))
    names.add(prof)

# 3) 每个 profile 的磁盘状态
out = []
for name in sorted(names):
    prof_dir = os.path.join(home, name)
    active = 0
    f = os.path.join(prof_dir, 'runtime', 'active_sessions.json')
    if os.path.exists(f):
        try:
            active = len(json.load(open(f)).get('entries') or [])
        except Exception:
            active = 0
    busy = 0
    db = os.path.join(prof_dir, 'state.db')
    if os.path.exists(db):
        try:
            con = sqlite3.connect('file:' + db + '?mode=ro', uri=True, timeout=2)
            cols = [r[1] for r in con.execute('pragma table_info(async_delegations)').fetchall()]
            if 'status' in cols:
                busy = con.execute(
                    "select count(*) from async_delegations where status in ('running','pending')"
                ).fetchone()[0]
            con.close()
        except Exception:
            busy = 0
    out.append({
        'name': name,
        'pid': procs.get(name),
        'activeSessions': active,
        'busy': busy > 0,
    })

print('@@JSON')
print(json.dumps(out))
print('@@END')
`;

  const b64 = Buffer.from(py, 'utf8').toString('base64');
  const raw = await execOn(session, `echo '${b64}' | base64 -d | python3 - 2>/dev/null`, 20000);

  const start = raw.indexOf('@@JSON');
  const end = raw.indexOf('@@END', start);
  if (start < 0 || end < 0) {
    throw new Error('远程读取 agent 清单失败（python3 不可用或输出异常）');
  }
  const json = raw.slice(start + '@@JSON'.length, end).trim();

  let rows;
  try {
    rows = JSON.parse(json);
  } catch {
    throw new Error('远程返回的 agent 清单不是合法 JSON');
  }

  return (rows || []).map((r) => ({
    name: r.name,
    // 半角括号：全角在表格这一列里空隙太大
    label: r.name === 'hermes' ? 'hermes (默认)' : r.name,
    // 有进程或有活跃会话，都算在跑
    running: Boolean(r.pid) || Number(r.activeSessions) > 0,
    pid: r.pid || null,
    activeSessions: Number(r.activeSessions) || 0,
    busy: Boolean(r.busy),
  }));
}
