package agent

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
)

/*
 * Agent 探测与「提供方」注册表。
 *
 * 目标：状态面板不只认 hermes，还能认其它终端 agent
 * （Claude Code / Codex / OpenCode / Gemini CLI …）。以后要加新类型，
 * 只要在 Providers 里加一项，实现 Detect(ctx) 即可，界面无需改动。
 *
 * 迁移自 server/agent-providers.js。
 */

/* ───────────────────────────── CLI agent 表 ───────────────────────────── */

/*
 * KindFromApp / LabelFor 在 kinds.go 里（app 名 → kind / 显示名）。
 * 这里只放「按 tmux 窗格前台命令识别」的那张表。
 */
var cliAgents = map[string]string{
	"claude":   "Claude Code",
	"codex":    "Codex",
	"opencode": "OpenCode",
	"gemini":   "Gemini CLI",
	"aider":    "Aider",
	"goose":    "Goose",
	"cursor":   "Cursor",
	"qwen":     "Qwen Code",
	"crush":    "Crush",
	"amp":      "Amp",
}

/* ───────────────────────────── 探测上下文 ───────────────────────────── */

// Session 是一个 tmux 会话。
type Session struct {
	Name     string `json:"name"`
	Attached bool   `json:"attached"`
	Activity int64  `json:"activity"` // 毫秒时间戳
	Created  int64  `json:"created"`  // 毫秒时间戳
}

// Proc 是一个 agent 进程。
type Proc struct {
	PID     int     `json:"pid"`
	CPU     float64 `json:"cpu"`
	Etimes  int64   `json:"etimes"`
	Profile string  `json:"profile"`
	Args    string  `json:"args"`
}

// Pane 是一个 tmux 窗格。
type Pane struct {
	Session string `json:"session"`
	PID     int    `json:"pid"`
	Command string `json:"command"`
	Cwd     string `json:"cwd"`
}

// CPUInfo 是一次探测算出来的 CPU 信息。
type CPUInfo struct {
	ByPid          map[int]float64
	ProfileOf      map[int]string
	TotalByProfile map[string]float64
	CwdByPid       map[int]string
	CmdByPid       map[int]string
}

// Ctx 是一次 SSH 探测拿到的公共数据。
//
//	profiles：~/.local/bin 下的 agent 包装脚本名（hermes / agent2 …）
//	sessions：tmux 会话
//	procs   ：进程（pid / cpu / etimes / profile）
//	panes   ：tmux 窗格（用来认 CLI agent）
//	previews：每个 tmux 会话最近若干行画面（session -> string）
type Ctx struct {
	Profiles []string
	Sessions []Session
	Procs    []Proc
	Panes    []Pane
	CPU      CPUInfo
	Previews map[string]string
	Raw      string
}

/* ───────────────────────────── 探测脚本 ───────────────────────────── */

const (
	markProfiles = "@@PROFILES"
	markSessions = "@@SESSIONS"
	markProcs    = "@@PROCS"
	markPanes    = "@@PANES"
	markCPU      = "@@CPU"
	markPreview  = "@@PREVIEW"
	markEnd      = "@@END"
)

// ProbeScript 是那条一次性探测脚本。
//
// 一次 SSH 拿全部信息，避免每样东西都握一次手。
var ProbeScript = strings.Join([]string{
	`BIN="$HOME/.local/bin"`,
	"echo " + markProfiles,
	`ls -1 "$BIN" 2>/dev/null | grep -E "^(hermes|agent[0-9]+)$" | sort`,
	"echo " + markSessions,
	`tmux ls -F "#{session_name}|#{session_attached}|#{session_activity}|#{session_created}" 2>/dev/null`,
	"echo " + markProcs,
	`ps -eo pid,pcpu,etimes,args 2>/dev/null | grep -E "hermes-agent/.hermes/bin/hermes|$BIN/(hermes|agent[0-9]+)" | grep -v grep`,
	"echo " + markPanes,
	`tmux list-panes -a -F "#{session_name}|#{pane_pid}|#{pane_current_command}|#{pane_current_path}" 2>/dev/null`,
	/*
	 * ps 的 pcpu 是「进程生命周期平均值」，agent 干完活后还会挂着很高的旧值，
	 * 所以这里采样两次 /proc/<pid>/stat 自己算瞬时占用。
	 */
	"echo " + markCPU,
	`HZ=$(getconf CLK_TCK 2>/dev/null || echo 100)`,
	`echo "H $HZ"`,
	`PIDS=$(ps -eo pid,args 2>/dev/null | grep -E "hermes-agent/.hermes/bin/hermes|$BIN/(hermes|agent[0-9]+)" | grep -v grep | grep -v "tmux new" | awk "{print \$1}")`,
	`for p in $PIDS; do echo "B $p $(awk "{print \$14+\$15}" /proc/$p/stat 2>/dev/null)"; done`,
	`sleep 0.6`,
	`for p in $PIDS; do`,
	`  T=$(awk "{print \$14+\$15}" /proc/$p/stat 2>/dev/null)`,
	`  PP=$(awk "/^PPid:/{print \$2}" /proc/$p/status 2>/dev/null)`,
	`  C=$(tr "\000" " " < /proc/$p/cmdline 2>/dev/null)`,
	`  D=$(readlink /proc/$p/cwd 2>/dev/null)`,
	`  echo "A $p $T $PP $C ||CWD||$D"`,
	`done`,
	"echo " + markPreview,
	`tmux ls -F "#{session_name}" 2>/dev/null | head -20 | while read -r s; do`,
	`  echo "~~$s"`,
	/*
	 * 注意：这里不能接 `| tail -14`。tmux capture-pane 在非交互 exec 环境里
	 * 把内容写进 pty，套一层管道会让它变成空输出 —— 结果就是面板永远显示
	 * 「空闲」（画面为空）。-S -14 本身已经限定了取最近 14 行，不需要 tail。
	 */
	`  tmux capture-pane -p -J -t "$s" -S -14 2>/dev/null`,
	`done`,
	"echo " + markEnd,
}, "\n")

// sectionRE 用来切分探测输出里的各段。
var sectionRE = regexp.MustCompile(`@@(PROFILES|SESSIONS|PROCS|PANES|CPU|PREVIEW|END)`)

// section 取出某个标记到下一个标记之间的内容。
func section(raw, mark string) string {
	start := strings.Index(raw, mark)
	if start < 0 {
		return ""
	}
	after := raw[start+len(mark):]
	if next := sectionRE.FindStringIndex(after); next != nil {
		return after[:next[0]]
	}
	return after
}

// RunProbe 一次 SSH 拿到所有公共数据。
func RunProbe(ctx context.Context, runner Runner) (Ctx, error) {
	raw, err := runner.Exec(ctx, ProbeScript, 25*time.Second)
	if err != nil {
		return Ctx{}, err
	}
	return ParseProbe(raw), nil
}

// ParseProbe 把探测输出切成结构化数据。
//
// 抽出来单独一个函数，方便脱离 SSH 调试。
func ParseProbe(raw string) Ctx {
	out := Ctx{Raw: raw, Previews: make(map[string]string, 8)}

	// profiles
	for _, line := range strings.Split(section(raw, markProfiles), "\n") {
		if line = strings.TrimSpace(line); line != "" {
			out.Profiles = append(out.Profiles, line)
		}
	}

	// sessions
	for _, line := range strings.Split(section(raw, markSessions), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.Split(line, "|")
		if len(parts) < 4 {
			continue
		}
		attached, _ := parseInt(parts[1])
		activity, _ := parseInt(parts[2])
		created, _ := parseInt(parts[3])
		out.Sessions = append(out.Sessions, Session{
			Name:     parts[0],
			Attached: attached > 0,
			Activity: int64(activity) * 1000,
			Created:  int64(created) * 1000,
		})
	}

	// procs
	for _, line := range strings.Split(section(raw, markProcs), "\n") {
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
		profile := profileOf(args)
		if profile == "" {
			continue
		}
		out.Procs = append(out.Procs, Proc{
			PID: pid, CPU: cpu, Etimes: int64(etimes), Profile: profile, Args: args,
		})
	}

	// panes
	for _, line := range strings.Split(section(raw, markPanes), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.Split(line, "|")
		if len(parts) < 4 {
			continue
		}
		pid, _ := parseInt(parts[1])
		out.Panes = append(out.Panes, Pane{
			Session: parts[0], PID: pid, Command: parts[2], Cwd: parts[3],
		})
	}

	// 瞬时 CPU：探测脚本采样两次 /proc/<pid>/stat，这里算差值
	out.CPU = parseCPU(section(raw, markCPU))

	// previews
	current := ""
	for _, line := range strings.Split(section(raw, markPreview), "\n") {
		if strings.HasPrefix(line, "~~") {
			current = strings.TrimSpace(line[2:])
			out.Previews[current] = ""
			continue
		}
		if current == "" {
			continue
		}
		out.Previews[current] += line + "\n"
	}

	return out
}

// profileOf 从命令行里认出 profile：`-p <name>` 或路径里的 /<hermes|agentN>。
func profileOf(args string) string {
	if m := procFlagRE.FindStringSubmatch(args); m != nil {
		return m[1]
	}
	if m := procPathRE.FindStringSubmatch(args); m != nil {
		return m[1]
	}
	return ""
}

// parseCPU 解析 @@CPU 段，算出每个 pid 的瞬时占用（百分比）。
//
// ticks 是 USER_HZ 单位，采样间隔 0.6 秒。
func parseCPU(raw string) CPUInfo {
	info := CPUInfo{
		ByPid:          make(map[int]float64),
		ProfileOf:      make(map[int]string),
		TotalByProfile: make(map[string]float64),
		CwdByPid:       make(map[int]string),
		CmdByPid:       make(map[int]string),
	}
	before := make(map[int]float64)
	after := make(map[int]float64)
	parents := make(map[int]int)
	hz := 100.0

	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := procSpaceRE.Split(line, 5)
		switch parts[0] {
		case "H":
			if len(parts) >= 2 {
				if v, ok := parseFloat(parts[1]); ok && v > 0 {
					hz = v
				}
			}
		case "B":
			if len(parts) >= 3 {
				pid, _ := parseInt(parts[1])
				ticks, _ := parseFloat(parts[2])
				before[pid] = ticks
			}
		case "A":
			if len(parts) < 4 {
				continue
			}
			pid, _ := parseInt(parts[1])
			ticks, _ := parseFloat(parts[2])
			parent, _ := parseInt(parts[3])
			after[pid] = ticks
			parents[pid] = parent
			rest := ""
			if len(parts) >= 5 {
				rest = parts[4]
			}
			/*
			 * 探测脚本在命令行后面用 ||CWD|| 分隔符拼了进程的工作目录
			 * （readlink /proc/<pid>/cwd）。没有 tmux 会话时靠它拿 cwd。
			 */
			cmd := rest
			cwd := ""
			if cut := strings.Index(rest, "||CWD||"); cut >= 0 {
				cmd = rest[:cut]
				cwd = strings.TrimSpace(rest[cut+len("||CWD||"):])
			}
			info.ProfileOf[pid] = profileOf(cmd)
			if cwd != "" {
				info.CwdByPid[pid] = cwd
			}
			if cmd = strings.TrimSpace(cmd); cmd != "" {
				info.CmdByPid[pid] = cmd
			}
		}
	}

	for pid, ticks := range after {
		prev, ok := before[pid]
		if !ok {
			continue
		}
		cpu := ((ticks - prev) / hz / 0.6) * 100
		if cpu < 0 {
			cpu = 0
		}
		info.ByPid[pid] = cpu
	}

	/*
	 * 真正的计算在子进程里（hermes 的 python），
	 * 所以按 profile 汇总时要把它的直接子进程也算进来。
	 */
	for pid, cpu := range info.ByPid {
		profile := info.ProfileOf[pid]
		if profile == "" {
			continue
		}
		info.TotalByProfile[profile] += cpu
		for childPid, parentPid := range parents {
			if parentPid != pid {
				continue
			}
			if childCPU, ok := info.ByPid[childPid]; ok {
				info.TotalByProfile[profile] += childCPU
			}
		}
	}

	return info
}

// PreviewOf 取某个 tmux 会话最近几行画面。
func PreviewOf(ctx Ctx, name string) string {
	raw := ctx.Previews[name]
	lines := make([]string, 0, 24)
	for _, line := range strings.Split(raw, "\n") {
		if strings.TrimSpace(line) != "" {
			lines = append(lines, line)
		}
	}
	if len(lines) > 24 {
		lines = lines[len(lines)-24:]
	}
	return strings.Join(lines, "\n")
}

/* ───────────────────────────── Provider ───────────────────────────── */

// DetectedAgent 是一个探测出来的 agent。
type DetectedAgent struct {
	ID            string   `json:"id"`
	Provider      string   `json:"provider"`
	Kind          string   `json:"kind"`
	Name          string   `json:"name"`
	Label         string   `json:"label"`
	TmuxSession   string   `json:"tmuxSession"`
	InTmux        bool     `json:"inTmux"`
	Attached      bool     `json:"attached"`
	Running       bool     `json:"running"`
	Cwd           string   `json:"cwd,omitempty"`
	Cmdline       string   `json:"cmdline,omitempty"`
	PID           *int     `json:"pid"`
	CPU           float64  `json:"cpu"`
	UptimeSeconds *int64   `json:"uptimeSeconds"`
	State         State    `json:"state"`
	Reason        string   `json:"reason"`
	Question      string   `json:"question,omitempty"`
	Choices       []Choice `json:"choices,omitempty"`
	Preview       string   `json:"preview,omitempty"`
	LastActivity  *int64   `json:"lastActivity"`
}

// Provider 是一种 agent 类型的适配器。
//
// 以后要加新类型，只要在 Providers 里加一项，实现 Detect 即可。
type Provider interface {
	ID() string
	Label() string
	Detect(ctx Ctx) []DetectedAgent
}

// Providers 是已注册的提供方。
var Providers = []Provider{
	hermesProvider{},
	cliProvider{},
}

// ProviderUsage 是本次扫描用到了哪些提供方。
type ProviderUsage struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Count int    `json:"count"`
}

// ScanAgentsResult 是一次完整扫描的结果。
type ScanAgentsResult struct {
	Providers []ProviderUsage `json:"providers"`
	Agents    []DetectedAgent `json:"agents"`
	Sessions  []Session       `json:"sessions"`
	Raw       string          `json:"raw,omitempty"`
}

// ScanAgents 探测一台主机上所有提供方发现的 agent。
//
// 单个提供方失败不影响其它。
func ScanAgents(ctx context.Context, runner Runner) (ScanAgentsResult, error) {
	probe, err := RunProbe(ctx, runner)
	if err != nil {
		return ScanAgentsResult{}, err
	}
	res := ScanAgentsResult{Sessions: probe.Sessions, Raw: probe.Raw}
	for _, provider := range Providers {
		found := provider.Detect(probe)
		if len(found) > 0 {
			res.Providers = append(res.Providers, ProviderUsage{
				ID: provider.ID(), Label: provider.Label(), Count: len(found),
			})
		}
		res.Agents = append(res.Agents, found...)
	}
	sort.Slice(res.Agents, func(i, j int) bool { return res.Agents[i].ID < res.Agents[j].ID })
	return res, nil
}

/* ───────────────────────────── hermes 提供方 ───────────────────────────── */

type hermesProvider struct{}

func (hermesProvider) ID() string    { return "hermes" }
func (hermesProvider) Label() string { return "Hermes" }

// Detect 认 hermes：包装脚本 hermes / agentN + tmux 会话 hermes-<name>。
func (hermesProvider) Detect(ctx Ctx) []DetectedAgent {
	out := make([]DetectedAgent, 0, len(ctx.Profiles))
	for _, name := range ctx.Profiles {
		tmuxName := "hermes-" + name
		sess := findSession(ctx.Sessions, tmuxName)
		proc := findProc(ctx.Procs, name)
		preview := PreviewOf(ctx, tmuxName)
		running := sess != nil || proc != nil

		// 瞬时 CPU（含子进程），比 ps 的平均值可靠
		cpu := 0.0
		if live, ok := ctx.CPU.TotalByProfile[name]; ok {
			cpu = live
		} else if proc != nil {
			cpu = proc.CPU
		}

		var verdict Verdict
		if running {
			verdict = Classify(ClassifyInput{Preview: preview, CPU: cpu, Running: true})
		} else {
			verdict = Verdict{State: StateOffline, Reason: "没有进程也没有 tmux 会话"}
		}

		/*
		 * 工作目录：重启时用它把 agent 拉回原来的目录。
		 * 优先取 tmux 窗格路径；没有 tmux 会话时退回到进程的 /proc/<pid>/cwd。
		 */
		pane := findPane(ctx.Panes, tmuxName)
		cwd := ""
		if pane != nil {
			cwd = pane.Cwd
		}
		if cwd == "" && proc != nil {
			cwd = ctx.CPU.CwdByPid[proc.PID]
		}

		/*
		 * 完整命令行：用户可能手动加了 --model / --provider 之类的参数，
		 * 重启时原样重放才不会丢。只保留可执行文件之后的参数部分，
		 * 由 LaunchAgent 自己拼可执行文件。
		 */
		extraArgs := ""
		if proc != nil {
			if cmd := ctx.CPU.CmdByPid[proc.PID]; cmd != "" {
				extraArgs = strings.TrimSpace(hermesExeRE.ReplaceAllString(cmd, ""))
			}
		}

		blocked := verdict.State == StateBlocked
		agent := DetectedAgent{
			ID:          "hermes:" + name,
			Provider:    "hermes",
			Kind:        "hermes",
			Name:        name,
			Label:       "hermes-" + name,
			TmuxSession: tmuxName,
			InTmux:      sess != nil,
			Attached:    sess != nil && sess.Attached,
			Running:     running,
			Cwd:         cwd,
			Cmdline:     extraArgs,
			CPU:         round1(cpu),
			State:       verdict.State,
			Reason:      verdict.Reason,
			Preview:     preview,
		}
		if proc != nil {
			pid := proc.PID
			uptime := proc.Etimes
			agent.PID = &pid
			agent.UptimeSeconds = &uptime
		}
		if sess != nil {
			activity := sess.Activity
			agent.LastActivity = &activity
		}
		if blocked {
			agent.Question = ExtractQuestion(preview)
			agent.Choices = ExtractChoices(preview)
		}
		out = append(out, agent)
	}
	return out
}

var hermesExeRE = regexp.MustCompile(`^.*?/(hermes|agent[0-9]+)(\s+|$)`)

/* ───────────────────────────── CLI 提供方 ───────────────────────────── */

type cliProvider struct{}

func (cliProvider) ID() string    { return "cli" }
func (cliProvider) Label() string { return "终端 Agent" }

// Detect 认其它 CLI agent：看 tmux 窗格的前台命令。
func (cliProvider) Detect(ctx Ctx) []DetectedAgent {
	seen := make(map[string]bool, 8)
	out := make([]DetectedAgent, 0, 8)
	for _, pane := range ctx.Panes {
		cmd := strings.ToLower(pane.Command)
		kind := ""
		// 按确定顺序匹配，否则同一个窗格可能认成不同 kind
		for _, key := range sortedKeys(cliAgents) {
			if cmd == key || strings.HasPrefix(cmd, key+"-") {
				kind = key
				break
			}
		}
		if kind == "" || seen[pane.Session] {
			continue
		}
		seen[pane.Session] = true

		preview := PreviewOf(ctx, pane.Session)
		proc := findProcByPID(ctx.Procs, pane.PID)
		cpu := 0.0
		if proc != nil {
			cpu = proc.CPU
		}
		verdict := Classify(ClassifyInput{Preview: preview, CPU: cpu, Running: true})
		attached := false
		if sess := findSession(ctx.Sessions, pane.Session); sess != nil {
			attached = sess.Attached
		}
		pid := pane.PID
		out = append(out, DetectedAgent{
			ID:          "cli:" + pane.Session,
			Provider:    "cli",
			Kind:        kind,
			Name:        pane.Session,
			Label:       cliAgents[kind],
			TmuxSession: pane.Session,
			InTmux:      true,
			Attached:    attached,
			Running:     true,
			Cwd:         pane.Cwd,
			PID:         &pid,
			CPU:         round1(cpu),
			State:       verdict.State,
			Reason:      verdict.Reason,
			Preview:     preview,
		})
	}
	return out
}

/* ───────────────────────────── 查找小工具 ───────────────────────────── */

func findSession(list []Session, name string) *Session {
	for i := range list {
		if list[i].Name == name {
			return &list[i]
		}
	}
	return nil
}

func findProc(list []Proc, profile string) *Proc {
	for i := range list {
		if list[i].Profile == profile {
			return &list[i]
		}
	}
	return nil
}

func findProcByPID(list []Proc, pid int) *Proc {
	for i := range list {
		if list[i].PID == pid {
			return &list[i]
		}
	}
	return nil
}

func findPane(list []Pane, session string) *Pane {
	for i := range list {
		if list[i].Session == session {
			return &list[i]
		}
	}
	return nil
}

// sortedKeys 让 map 遍历有确定顺序。
func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// round1 保留一位小数。
func round1(v float64) float64 {
	return float64(int64(v*10+0.5)) / 10
}

/* ───────────────────────────── 面板动作 ───────────────────────────── */

// validTmuxName 只允许合法的会话名，避免拼进 shell。
var validTmuxName = regexp.MustCompile(`^[A-Za-z0-9._:-]+$`)

// StopAgent 停掉一个 agent 的 tmux 会话（等价于 tmux kill-session -t <name>）。
//
// 停止必须可验证：原来写的是 `kill-session ... || true`，失败也当成功 ——
// 面板说「已停止」，但 agent 可能还在跑。所以 kill 完要回读一次
// has-session，确认真的没了。
func StopAgent(ctx context.Context, runner Runner, tmuxSession string) error {
	name := tmuxSession
	if !validTmuxName.MatchString(name) {
		return errors.New("会话名不合法")
	}
	out, err := runner.Exec(ctx, strings.Join([]string{
		"tmux kill-session -t '" + name + "' 2>&1",
		"sleep 0.4",
		"tmux has-session -t '" + name + "' 2>/dev/null && echo __ALIVE__ || echo __GONE__",
	}, "; "), 20*time.Second)
	if err != nil {
		return err
	}
	if strings.Contains(out, "__ALIVE__") {
		return fmt.Errorf("停止失败：会话 %s 仍然存在（可能没有权限或被占用）", name)
	}
	return nil
}

// SendToAgent 给 agent 追加指令。
//
// steer=true 时先打断当前轮次（Esc），再投递。
func SendToAgent(ctx context.Context, runner Runner, tmuxSession, text string, steer, answer bool) error {
	name := tmuxSession
	if !validTmuxName.MatchString(name) {
		return errors.New("会话名不合法")
	}
	body := strings.TrimSpace(text)
	if body == "" {
		return errors.New("消息不能为空")
	}
	steps := make([]string, 0, 6)
	if steer {
		steps = append(steps, "tmux send-keys -t '"+name+"' Escape", "sleep 0.4")
	}
	/*
	 * answer 模式：agent 正停在确认框里等你回答。
	 * 此时先把输入行清干净（Ctrl+U），再打字，避免和残留内容拼在一起。
	 */
	if answer {
		steps = append(steps, "tmux send-keys -t '"+name+"' C-u", "sleep 0.15")
	}
	steps = append(steps,
		"tmux send-keys -t '"+name+"' -l "+shellQuote(body),
		"sleep 0.3",
		"tmux send-keys -t '"+name+"' Enter",
	)
	_, err := runner.Exec(ctx, strings.Join(steps, "; "), 20*time.Second)
	return err
}

// AnswerAgent 在确认框里选一项（一键审批）。
//
// 用方向键把光标挪到目标项再回车，比直接发数字更稳。
func AnswerAgent(ctx context.Context, runner Runner, tmuxSession string, index, current int) error {
	name := tmuxSession
	if !validTmuxName.MatchString(name) {
		return errors.New("会话名不合法")
	}
	if index < 1 || index > 9 {
		return errors.New("选项序号不合法")
	}
	if current < 1 {
		current = 1
	}
	steps := make([]string, 0, 12)
	delta := index - current
	key := "Up"
	if delta > 0 {
		key = "Down"
	}
	for i := 0; i < absInt(delta); i++ {
		steps = append(steps, "tmux send-keys -t '"+name+"' "+key)
	}
	if len(steps) > 0 {
		steps = append(steps, "sleep 0.2")
	}
	steps = append(steps, "tmux send-keys -t '"+name+"' Enter")
	_, err := runner.Exec(ctx, strings.Join(steps, "; "), 20*time.Second)
	return err
}

// LaunchOptions 是启动一个 agent 的选项。
type LaunchOptions struct {
	Agent          string // 包装脚本名：hermes / agent2
	PermissionMode string // default / yolo / checkpoints
	Worktree       bool
	ExtraArgs      string // 重放用户原来的额外参数
	Cwd            string
}

// LaunchResult 是启动结果。
type LaunchResult struct {
	OK      bool     `json:"ok"`
	Session string   `json:"session"`
	Flags   []string `json:"flags"`
	Cwd     string   `json:"cwd,omitempty"`
}

var (
	validAgentName = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	// 白名单式校验：只放行字母数字、横线、下划线、点、等号、斜杠、@、空格和冒号，
	// 拒绝引号、分号、$、反引号等所有能拼出 shell 语句的字符。
	validExtraArgs  = regexp.MustCompile(`^[A-Za-z0-9._:=@/ -]+$`)
	invalidAgentChr = regexp.MustCompile(`[^A-Za-z0-9_-]`)
)

// LaunchAgent 启动一个新的 agent（可选工作目录 / 权限模式 / git worktree）。
func LaunchAgent(ctx context.Context, runner Runner, opts LaunchOptions) (LaunchResult, error) {
	agent := invalidAgentChr.ReplaceAllString(opts.Agent, "")
	if agent == "" || !validAgentName.MatchString(agent) {
		return LaunchResult{}, errors.New("agent 名称不合法")
	}
	tmuxSession := "hermes-" + agent

	flags := make([]string, 0, 3)
	switch opts.PermissionMode {
	case "yolo":
		flags = append(flags, "--yolo")
	case "checkpoints":
		flags = append(flags, "--checkpoints")
	}
	if opts.Worktree {
		flags = append(flags, "--worktree")
	}
	if raw := strings.TrimSpace(opts.ExtraArgs); raw != "" {
		if !validExtraArgs.MatchString(raw) {
			return LaunchResult{}, errors.New("额外参数含不支持的字符，已拒绝")
		}
		flags = append(flags, raw)
	}

	cwd := strings.TrimSpace(opts.Cwd)
	dirArg := ""
	if cwd != "" {
		dirArg = " -c " + shellQuote(cwd)
	}
	cmd := `"$HOME/.local/bin/` + agent + `"`
	if len(flags) > 0 {
		cmd += " " + strings.Join(flags, " ")
	}
	script := strings.Join([]string{
		"tmux kill-session -t '" + tmuxSession + "' 2>/dev/null || true",
		"tmux new -d -s '" + tmuxSession + "'" + dirArg + " " + shellQuote(cmd) + " 2>&1 || true",
		"sleep 1",
		"tmux has-session -t '" + tmuxSession + "' 2>/dev/null && echo STARTED || echo FAILED",
	}, "; ")
	out, err := runner.Exec(ctx, script, 25*time.Second)
	if err != nil {
		return LaunchResult{}, err
	}
	if !strings.Contains(out, "STARTED") {
		trimmed := strings.TrimSpace(out)
		if len(trimmed) > 120 {
			trimmed = trimmed[:120]
		}
		return LaunchResult{}, fmt.Errorf("启动失败：%s", trimmed)
	}
	return LaunchResult{OK: true, Session: tmuxSession, Flags: flags, Cwd: cwd}, nil
}

// shellQuote 用单引号把字符串包成 shell 字面量。
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}
