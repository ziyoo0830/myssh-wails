package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
)

/*
 * 远程 agent 扫描：给 Ctrl+K 表格兜底。
 *
 * 为什么需要：窗格里的 OSC 7501 上报只覆盖「在本程序窗格里跑的」agent。
 * 如果你用 MobaXterm / 系统 ssh 跑 agent2，MySSH 收不到任何上报。
 *
 * 这时靠读 hermes 自己写在磁盘上的运行时状态：
 *
 *	~/.hermes/profiles/<name>/runtime/active_sessions.json  → 有没有活跃会话
 *	~/.hermes/profiles/<name>/state.db 的 async_delegations → 有没有后台任务在跑
 *	ps                                                      → 进程在不在
 *
 * 只能判断「在跑 / 没跑」和「有没有后台任务」，判断不了「忙碌 / 空闲」——
 * 那要靠 OSC。所以表格里外部 agent 显示「运行中」，窗格里的显示精确状态。
 */

/* ───────────────────────────── Runner 抽象 ───────────────────────────── */

// Runner 在远端执行一段脚本并返回合并后的输出。
//
// 生产实现用 SSH（x/crypto/ssh）；测试或本地调试可以塞一个假实现。
type Runner interface {
	Exec(ctx context.Context, script string, timeout time.Duration) (string, error)
}

// RunnerFunc 让普通函数满足 Runner。
type RunnerFunc func(ctx context.Context, script string, timeout time.Duration) (string, error)

// Exec 实现 Runner。
func (f RunnerFunc) Exec(ctx context.Context, script string, timeout time.Duration) (string, error) {
	return f(ctx, script, timeout)
}

// ErrScanTimeout 是扫描超时。
var ErrScanTimeout = errors.New("远程命令超时")

/* ───────────────────────────── 扫描结果 ───────────────────────────── */

// RemoteAgent 是远程扫描出来的一个 agent（只覆盖在跑 / 没跑）。
type RemoteAgent struct {
	Name           string `json:"name"`
	Label          string `json:"label"`
	Running        bool   `json:"running"`
	PID            *int   `json:"pid"`
	ActiveSessions int    `json:"activeSessions"`
	Busy           bool   `json:"busy"` // 有没有后台任务（async_delegations）
}

// ScanResult 是一次扫描的完整结果。
type ScanResult struct {
	Agents []RemoteAgent `json:"agents"`
	Method string        `json:"method"` // python / shell，说明走的是哪条路
	Raw    string        `json:"raw,omitempty"`
	At     int64         `json:"at"`
}

// scanRow 是远程 python 脚本输出的单行结构。
type scanRow struct {
	Name           string `json:"name"`
	PID            *int   `json:"pid"`
	ActiveSessions int    `json:"activeSessions"`
	Busy           bool   `json:"busy"`
}

// LabelForProfile 给出 profile 的显示名。
//
// 用半角括号：全角在表格这一列里空隙太大。
func LabelForProfile(name string) string {
	if name == "hermes" {
		return "hermes (默认)"
	}
	return name
}

/* ───────────────────────────── 远程脚本 ───────────────────────────── */

const (
	scanMarkBegin = "@@JSON"
	scanMarkEnd   = "@@END"
)

// scanScript 是远端要跑的 python 程序。
//
// 为什么用 python 而不是 shell：读 json / sqlite 用 shell 拼接不可靠，
// 而且 sqlite 只能通过 python（或 sqlite3 CLI，不一定装了）读。
// 整段用 base64 传过去，避免引号转义踩坑。
const scanScript = `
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
try:
    pid_dirs = os.listdir('/proc')
except OSError:
    pid_dirs = []
for pid_dir in pid_dirs:
    if not pid_dir.isdigit():
        continue
    try:
        with open('/proc/%s/cmdline' % pid_dir, 'rb') as fh:
            args = fh.read().decode('utf-8', 'replace').replace('\x00', ' ').strip()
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
        m = _re.search(r'/(hermes|agent\d+)(?:\s|$)', args)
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
            with open(f) as fh:
                active = len((json.load(fh) or {}).get('entries') or [])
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
`

// shellScanScript 是 python 不可用时的纯 shell 兜底：只查进程。
//
// 拿不到 active_sessions / state.db，所以只能判断「进程在不在」。
// 有总比整张表空着强。
const shellScanScript = `
BIN="$HOME/.local/bin"
echo @@JSON
for f in "$BIN"/hermes "$BIN"/agent*; do
  [ -x "$f" ] || continue
  n=$(basename "$f")
  case "$n" in hermes|agent[0-9]*) ;; *) continue ;; esac
  pid=$(ps -eo pid,args 2>/dev/null | grep -F "hermes-agent/.hermes/bin/hermes" | grep -F "$n" | grep -v grep | awk '{print $1; exit}')
  if [ -z "$pid" ]; then
    pid=$(ps -eo pid,args 2>/dev/null | grep -F "$BIN/$n" | grep -v grep | awk '{print $1; exit}')
  fi
  if [ -n "$pid" ]; then
    echo "{\"name\":\"$n\",\"pid\":$pid,\"activeSessions\":0,\"busy\":false}"
  else
    echo "{\"name\":\"$n\",\"pid\":null,\"activeSessions\":0,\"busy\":false}"
  fi
done
echo @@END
`

// buildScanCommand 把 python 脚本 base64 后拼成一条远端命令。
func buildScanCommand() string {
	b64 := base64.StdEncoding.EncodeToString([]byte(scanScript))
	return "echo '" + b64 + "' | base64 -d | python3 - 2>/dev/null"
}

// extractBetween 取出标记之间的内容。
func extractBetween(raw, begin, end string) (string, bool) {
	start := strings.Index(raw, begin)
	if start < 0 {
		return "", false
	}
	rest := raw[start+len(begin):]
	stop := strings.Index(rest, end)
	if stop < 0 {
		return "", false
	}
	return strings.TrimSpace(rest[:stop]), true
}

// scanOnce 走一条路（python 或 shell）扫一遍。
func scanOnce(ctx context.Context, runner Runner, script string, timeout time.Duration) ([]scanRow, error) {
	out, err := runner.Exec(ctx, script, timeout)
	if err != nil {
		return nil, err
	}
	body, ok := extractBetween(out, scanMarkBegin, scanMarkEnd)
	if !ok {
		return nil, errors.New("远程输出里没有找到 @@JSON/@@END 标记")
	}
	var rows []scanRow
	if err := json.Unmarshal([]byte(body), &rows); err != nil {
		return nil, fmt.Errorf("远程返回的 agent 清单不是合法 JSON: %w", err)
	}
	return rows, nil
}

// Scan 读远程主机的 agent 清单。
//
// 优先用 python（能读到活跃会话数和后台任务数），失败再退回纯 shell。
// 两条路都失败才报错。
func Scan(ctx context.Context, runner Runner) (ScanResult, error) {
	if runner == nil {
		return ScanResult{}, errors.New("没有可用的 SSH 连接")
	}
	const timeout = 20 * time.Second

	rows, err := scanOnce(ctx, runner, buildScanCommand(), timeout)
	method := "python"
	if err != nil {
		rows, err = scanOnce(ctx, runner, shellScanScript, timeout)
		method = "shell"
		if err != nil {
			return ScanResult{}, fmt.Errorf("远程读取 agent 清单失败（python3 不可用或输出异常）: %w", err)
		}
	}

	agents := make([]RemoteAgent, 0, len(rows))
	for _, r := range rows {
		/*
		 * 有进程或有活跃会话，都算在跑。
		 * 只读 active_sessions 时 pid 可能是 null，但会话还在，说明 agent 活着。
		 */
		agents = append(agents, RemoteAgent{
			Name:           r.Name,
			Label:          LabelForProfile(r.Name),
			Running:        (r.PID != nil && *r.PID > 0) || r.ActiveSessions > 0,
			PID:            r.PID,
			ActiveSessions: r.ActiveSessions,
			Busy:           r.Busy,
		})
	}
	sort.Slice(agents, func(i, j int) bool { return agents[i].Name < agents[j].Name })

	return ScanResult{
		Agents: agents,
		Method: method,
		At:     time.Now().UnixMilli(),
	}, nil
}

/* ───────────────────────────── ps 查询 ───────────────────────────── */

// procRow 是 ps 输出解析出来的一行。
type procRow struct {
	PID     int
	CPU     float64
	Etimes  int64 // 进程已运行秒数
	Profile string
	Args    string
}

var (
	// ps 里认 profile 的两种写法：`-p <profile>` 或路径里的 /<hermes|agentN>
	procFlagRE  = regexp.MustCompile(`-p\s+([A-Za-z0-9_-]+)`)
	procPathRE  = regexp.MustCompile(`/(hermes|agent[0-9]+)(?:\s|$)`)
	procSpaceRE = regexp.MustCompile(`\s+`)
)

// parsePS 解析 `ps -eo pid,pcpu,etimes,args` 的输出。
func parsePS(out string) []procRow {
	rows := make([]procRow, 0, 8)
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := procSpaceRE.Split(line, 4)
		if len(parts) < 4 {
			continue
		}
		pid, ok := parseInt(parts[0])
		if !ok {
			continue
		}
		cpu, _ := parseFloat(parts[1])
		etimes, _ := parseInt(parts[2])
		args := parts[3]
		profile := ""
		if m := procFlagRE.FindStringSubmatch(args); m != nil {
			profile = m[1]
		} else if m := procPathRE.FindStringSubmatch(args); m != nil {
			profile = m[1]
		}
		if profile == "" {
			continue
		}
		rows = append(rows, procRow{
			PID: pid, CPU: cpu, Etimes: int64(etimes), Profile: profile, Args: args,
		})
	}
	return rows
}

// psScript 只查进程（不依赖 python），给扫描失败时兜底。
const psScript = `ps -eo pid,pcpu,etimes,args 2>/dev/null | grep -E "hermes-agent/.hermes/bin/hermes|/(hermes|agent[0-9]+)( |$)" | grep -v grep`

// ListProcesses 用 ps 查 agent 进程。
func ListProcesses(ctx context.Context, runner Runner) ([]procRow, error) {
	out, err := runner.Exec(ctx, psScript, 15*time.Second)
	if err != nil {
		return nil, err
	}
	return parsePS(out), nil
}

/* ───────────────────────────── 小工具 ───────────────────────────── */

// parseInt 解析十进制整数。
func parseInt(s string) (int, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	neg := false
	i := 0
	if s[0] == '-' || s[0] == '+' {
		neg = s[0] == '-'
		i = 1
	}
	n := 0
	for ; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
		n = n*10 + int(s[i]-'0')
	}
	if neg {
		n = -n
	}
	return n, true
}

// parseFloat 解析非负浮点数（ps 的 pcpu 不会带符号）。
func parseFloat(s string) (float64, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	neg := false
	if s[0] == '-' || s[0] == '+' {
		neg = s[0] == '-'
		s = s[1:]
	}
	intPart := 0.0
	frac := 0.0
	scale := 1.0
	i := 0
	seenDigit := false
	for ; i < len(s) && s[i] >= '0' && s[i] <= '9'; i++ {
		intPart = intPart*10 + float64(s[i]-'0')
		seenDigit = true
	}
	if i < len(s) && s[i] == '.' {
		i++
		for ; i < len(s) && s[i] >= '0' && s[i] <= '9'; i++ {
			frac = frac*10 + float64(s[i]-'0')
			scale *= 10
			seenDigit = true
		}
	}
	if !seenDigit {
		return 0, false
	}
	v := intPart + frac/scale
	if neg {
		v = -v
	}
	return v, true
}
