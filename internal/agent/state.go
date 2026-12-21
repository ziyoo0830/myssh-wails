// Package agent 实现 MySSH 的 AI agent 状态监控（Go 版）。
//
// 迁移自 Electron 版的：
//   - server/agent-state.js       状态机与画面分类
//   - server/agent-list.js        远程扫描（读 hermes 的运行时状态）
//   - server/agent-providers.js   provider 抽象与 tmux 探测
//   - ui/src/lib/terminal.js      OSC 7501 解析与防抖
//
// 状态来源有两条：
//  1. OSC 7501 终端序列 —— agent 自己上报，最准（见 osc.go）
//  2. 远程扫描 —— SSH 执行命令读 hermes 状态文件 / ps，兜底（见 scan.go、providers.go）
//
// 本文件只放状态机本体：分类规则、跃迁追踪、done 保留期与静默轮次判定。
package agent

import (
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

/* ───────────────────────────── 状态定义 ───────────────────────────── */

// State 是 agent 对外的状态值。
//
// 注意 errored 这个拼写：hermes 的 OSC 7501 协议里叫 error，
// 内部统一叫 errored（Electron 版就是这么映射的，前端也认这个值）。
type State string

const (
	StateUnknown State = "unknown" // 还没有任何上报
	StateOffline State = "offline" // 没有进程 / 没有 tmux 会话
	StateIdle    State = "idle"    // 空闲（= 干完了且已过了 done 保留期）
	StateWorking State = "working" // 工作中
	StateDone    State = "done"    // 刚干完（保留 30 秒后转 idle）
	StateBlocked State = "blocked" // 等待人确认
	StateErrored State = "errored" // 异常
)

// StateLabel 状态的中文名，面板直接用。
var StateLabel = map[State]string{
	StateWorking: "工作中",
	StateIdle:    "空闲",
	StateDone:    "已完成",
	StateBlocked: "等待输入",
	StateErrored: "异常",
	StateOffline: "未启动",
	StateUnknown: "未知",
}

// StateIcon 状态对应的图标 id（前端图标库的键）。
var StateIcon = map[State]string{
	StateWorking: "bolt",
	StateIdle:    "monitor",
	StateDone:    "check",
	StateBlocked: "warning",
	StateErrored: "close",
	StateOffline: "info",
	StateUnknown: "info",
}

// IsAlertState 需要人介入的状态：会打未读标记 + 弹通知。
func IsAlertState(s State) bool {
	switch s {
	case StateBlocked, StateErrored, StateDone:
		return true
	}
	return false
}

// NormalizeState 把协议里的状态名归一化成内部状态。
// hermes 用 error，内部叫 errored；其余（idle/working/done/blocked）一致。
func NormalizeState(raw string) State {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "idle":
		return StateIdle
	case "working":
		return StateWorking
	case "done":
		return StateDone
	case "blocked":
		return StateBlocked
	case "error", "errored":
		return StateErrored
	case "offline":
		return StateOffline
	case "clear":
		// clear 不是状态，是「清空」指令；调用方用 StateClear 判断
		return StateClear
	default:
		return StateUnknown
	}
}

// StateClear 是 OSC 7501 的 state=clear（agent 退出，要求抹掉记录）。
// 它不是真正的状态值，单独放一个常量，避免和 unknown 混淆。
const StateClear State = "clear"

// Source 表示状态是哪来的，前端据此决定是否弹提示（只有 osc 可信）。
type Source string

const (
	SourceOSC    Source = "osc"    // agent 自己用 OSC 7501 上报
	SourceScreen Source = "screen" // 从终端画面猜的
	SourceServer Source = "server" // 服务端扫描出来的
)

/* ───────────────────────────── 分类规则 ───────────────────────────── */

var (
	// 明确的报错
	errorRE = []*regexp.Regexp{
		regexp.MustCompile(`(?i)Traceback \(most recent call last\)`),
		regexp.MustCompile(`\b(FATAL|Fatal error|Unhandled exception|panic:)\b`),
		regexp.MustCompile(`\bError:\s*\S`),
		regexp.MustCompile(`(?i)\bexit code [1-9]\d*\b`),
		regexp.MustCompile(`(?i)命令未找到|No such file or directory|Permission denied`),
	}

	// 等待输入：提问式提示
	blockedRE = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\(\s*[yn]\s*/\s*[yn]\s*\)`),
		regexp.MustCompile(`\[\s*[yY]\s*/\s*[nN]\s*\]`),
		regexp.MustCompile(`(?i)(Do you want to|Would you like to|Shall I|Allow|Approve|Continue\?|Overwrite\?)`),
		regexp.MustCompile(`(继续|确认|是否)[^\n]{0,12}[?？]\s*$`),
		regexp.MustCompile(`(?i)press\s+(any key|enter)`),
		regexp.MustCompile(`(?i)⏵⏵\s*accept edits`),
		// hermes 的确认框（实测）：▸ 确认执行吗？/ 1. 确认执行 / ↑/↓ 选择 / Tab 下一个问题
		regexp.MustCompile(`确认执行吗`),
		// hermes 的澄清提问（实测）：? 澄清：… / ❓ Clarify …
		regexp.MustCompile(`❓\s*Clarify`),
		regexp.MustCompile(`澄清[：:]`),
		regexp.MustCompile(`(?m)^\s*[?？]\s*❯`),
		regexp.MustCompile(`↑\s*/\s*↓\s*选择`),
		regexp.MustCompile(`Tab\s*下一个问题`),
		regexp.MustCompile(`(?m)^\s*[❯›]?\s*\d+\.\s*(确认|取消)`),
	}

	// 工作中：画面里的进行中标记
	workingRE = []*regexp.Regexp{
		regexp.MustCompile(`[\x{2800}-\x{28FF}]`),          // 盲文点阵转圈：hermes 干活时的 spinner
		regexp.MustCompile(`(反思|思考|执行|运行|生成|分析)\.{2,}`), // “反思...” 这类进行中文案
		regexp.MustCompile(`输入以引导本轮`),                      // 干活时才有的输入提示
		regexp.MustCompile(`(?i)\b(esc to interrupt|press esc to stop)\b`),
		regexp.MustCompile(`·\s*\d+s\s*─`), // 标题行里的计时
		regexp.MustCompile(`(?i)\b(thinking|working|running|processing|generating)\b`),
		regexp.MustCompile(`(正在|执行中|思考中|运行中)`),
	}

	// 明确的「回到输入状态」标志
	idleRE = []*regexp.Regexp{
		regexp.MustCompile(`❯\s*输入\s*/\s*浏览命令`), // hermes 的提示符
		regexp.MustCompile(`agent\d*\s*❯`),        // hermes 输入框（用户已经在打字也算空闲）
		regexp.MustCompile(`❯\s*输入以引导本轮`),        // 反例：这是干活中的提示，tailIsPrompt 里会排除
	}

	// shell / agent 提示符：以 $ # ❯ > 结尾，且整行很短
	promptRE = []*regexp.Regexp{
		regexp.MustCompile(`^[\w.@:/~-]*[$#]\s*$`),
		regexp.MustCompile(`^\s*[❯›>]\s*$`),
		regexp.MustCompile(`^\s*⏵⏵.*$`),
		regexp.MustCompile(`(?i)^\s*(hermes|agent\d*)\s*[>›]\s*$`),
	}

	// 干活中的输入提示，不能当成提示符
	workingHintRE = regexp.MustCompile(`输入以引导本轮`)
	// 优先级最高的打断提示
	escInterruptRE = regexp.MustCompile(`(?i)esc to interrupt`)
)

// matchesAny 判断 text 是否命中任意一条规则。
func matchesAny(res []*regexp.Regexp, text string) bool {
	for _, re := range res {
		if re.MatchString(text) {
			return true
		}
	}
	return false
}

/* ───────────────────────────── 画面分类 ───────────────────────────── */

// ClassifyInput 是一次分类的输入。
type ClassifyInput struct {
	Preview   string  // 终端画面（最近若干行）
	CPU       float64 // 进程瞬时 CPU 占用（百分比）
	Running   bool    // 进程 / 会话在不在
	Changed   bool    // 画面在两次轮询之间有没有变化
	PrevState State   // 上一轮状态：用来区分「刚干完」和「一直闲着」
}

// Verdict 是一次分类的结果。
type Verdict struct {
	State  State
	Reason string
}

// lastNonEmptyLines 取最后 n 行非空行（右空白已去掉）。
func lastNonEmptyLines(preview string, n int) []string {
	out := make([]string, 0, n)
	for _, line := range strings.Split(preview, "\n") {
		line = strings.TrimRight(line, " \t\r\n\v\f")
		if line != "" {
			out = append(out, line)
		}
	}
	if len(out) > n {
		out = out[len(out)-n:]
	}
	return out
}

// tailIsPrompt 判断画面末尾是不是回到了输入提示符。
func tailIsPrompt(preview string) bool {
	lines := lastNonEmptyLines(preview, 4)
	if len(lines) == 0 {
		return false
	}
	for _, line := range lines {
		// 干活中的「输入以引导本轮」不是提示符
		if workingHintRE.MatchString(line) {
			continue
		}
		if matchesAny(idleRE, line) || matchesAny(promptRE, line) {
			return true
		}
	}
	return false
}

// Classify 对一帧终端画面做一次状态判定。
//
// 判定顺序和 Electron 版完全一致：
//  1. 没进程            → offline
//  2. 画面为空          → idle
//  3. 有报错            → errored
//  4. 有提问式提示      → blocked
//  5. 回到提示符        → 上一轮 working 且 CPU 降下来 = done，否则 idle
//  6. CPU 在跑 / 有进行中标记 / 画面有变化 → working
//  7. 其它              → idle
func Classify(in ClassifyInput) Verdict {
	if !in.Running {
		return Verdict{State: StateOffline, Reason: "没有 tmux 会话"}
	}

	tail := strings.Join(lastNonEmptyLines(in.Preview, 6), "\n")
	if strings.TrimSpace(tail) == "" {
		return Verdict{State: StateIdle, Reason: "画面为空"}
	}

	// 1) 异常优先：明确的报错
	if matchesAny(errorRE, tail) {
		return Verdict{State: StateErrored, Reason: "画面出现报错"}
	}

	// 2) 等待输入：出现提问式提示（但正在按 esc 打断时不算）
	if matchesAny(blockedRE, tail) && !escInterruptRE.MatchString(tail) {
		return Verdict{State: StateBlocked, Reason: "等待确认"}
	}

	/*
	 * 3) 画面已经回到输入状态。
	 *
	 * 这里要区分两种「停在提示符」：
	 *   - 上一轮在 working，现在停了 → 这一轮干完了 = done
	 *   - 上一轮本来就空闲 → 还是 idle
	 * 「完成」和「空闲」必须是两个状态，否则用户看不出"刚干完"和"一直闲着"。
	 *
	 * 注意：长时间命令（比如跑一个 10 分钟的脚本）画面也会像停在提示符，
	 * 所以这个分支只有在上一轮确实是 working 时才判 done，且 CPU 要降下来。
	 */
	if tailIsPrompt(in.Preview) {
		if in.PrevState == StateWorking && in.CPU < 1 {
			return Verdict{State: StateDone, Reason: "这一轮干完了"}
		}
		return Verdict{State: StateIdle, Reason: "回到提示符"}
	}

	// 4) 工作中：CPU 在跑，或有明确的进行中标记，或画面有变化
	if in.CPU >= 1 {
		return Verdict{State: StateWorking, Reason: "进程占用 CPU"}
	}
	if matchesAny(workingRE, tail) {
		return Verdict{State: StateWorking, Reason: "画面显示进行中"}
	}
	if in.Changed {
		return Verdict{State: StateWorking, Reason: "有新输出"}
	}

	return Verdict{State: StateIdle, Reason: "没有新输出"}
}

/* ───────────────────────────── 静默轮次判定 ───────────────────────────── */

var (
	// 极短应答：只回了一句「OK」「完成」之类
	quietShortRE = regexp.MustCompile(`(?i)^(ok|okay|done|yes|no|finished|success|好的|完成|已处理|收到|已确认)[.!。！\s]*$`)
	// shell 提示符行，形如 user@host:~$
	promptLineRE = regexp.MustCompile(`^\S+@\S+.*[$#❯›>]\s*$`)
	// 提示符前缀，形如 "y3138@debian13:~$ "
	promptPrefixRE = regexp.MustCompile(`^\S+@\S+.*?[$#❯›>]\s*`)
	// 纯 ASCII 可见字符
	asciiRE = regexp.MustCompile(`^[\x20-\x7E]+$`)
)

// IsQuietOutput 判断这一轮输出「没有实质内容」。
//
// 多个 agent 同时跑时，一个只回了「OK」「Done」也算干完了，通知会连着弹。
// 合并通知解决「弹太多」，这里解决「这条根本不该弹」：
// 输出没有实质内容时，事件降级为 finished-quiet —— 面板照常归档，但不发通知。
//
// 判定为「没有实质内容」的情况：
//   - 去掉提示符后基本是空的
//   - 只有极短的应答（OK / Done / 好的 / 完成 等）
//   - 有效行数只有 1 行、纯 ASCII、无空格、极短
func IsQuietOutput(preview string) bool {
	raw := strings.Split(strings.ReplaceAll(preview, "\r\n", "\n"), "\n")
	lines := make([]string, 0, len(raw))
	for _, line := range raw {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		// 去掉 shell 提示符行（形如 user@host:~$ ）
		if promptLineRE.MatchString(line) {
			continue
		}
		lines = append(lines, line)
	}
	if len(lines) == 0 {
		return true
	}
	joined := strings.TrimSpace(strings.Join(lines, "\n"))
	if joined == "" {
		return true
	}
	/*
	 * 去掉提示符前缀后再看最后一行是不是"就一句应答"。
	 * 例如 "y3138@debian13:~$ OK" → 去掉 "y3138@debian13:~$ " 后剩 "OK"。
	 */
	last := strings.TrimSpace(promptPrefixRE.ReplaceAllString(lines[len(lines)-1], ""))
	if quietShortRE.MatchString(last) {
		return true
	}
	/*
	 * 单行、无空格、纯 ASCII、极短 → 当作安静的应答（如 "OK."、"1"、"y"）。
	 * 中文短句（「已部署到测试机」）通常是有信息的，不算安静。
	 */
	if len(lines) == 1 && len(joined) <= 12 && asciiRE.MatchString(joined) && !strings.ContainsAny(joined, " \t\r\n") {
		return true
	}
	return false
}

/* ───────────────────────────── 批量追踪器 ───────────────────────────── */

// Agent 是扫描出来的一个 agent（追踪器的输入）。
type Agent struct {
	Name    string  `json:"name"`
	Preview string  `json:"preview,omitempty"`
	CPU     float64 `json:"cpu"`
	Running bool    `json:"running"`
}

// AgentStatus 是追踪器输出的一个 agent 状态。
type AgentStatus struct {
	Agent
	State   State  `json:"state"`
	Reason  string `json:"reason"`
	Changed bool   `json:"changed"`
	Since   int64  `json:"since"`   // 进入当前状态的时间戳（毫秒）
	Elapsed int64  `json:"elapsed"` // 在当前状态停留了多久（毫秒）
}

// EventKind 是状态跃迁事件的类型。
type EventKind string

const (
	EventStarted       EventKind = "started"        // 开始干活
	EventFinished      EventKind = "finished"       // 干完了（有实质输出）
	EventFinishedQuiet EventKind = "finished-quiet" // 干完了，但输出没实质内容（不弹通知）
	EventBlocked       EventKind = "blocked"        // 在等人确认
	EventErrored       EventKind = "errored"        // 出错
	EventIdle          EventKind = "idle"           // 回到空闲
	EventCleared       EventKind = "cleared"        // agent 退出
)

// Event 是一次状态跃迁。
type Event struct {
	TerminalID string    `json:"terminalId,omitempty"`
	Kind       EventKind `json:"kind"`
	State      State     `json:"state"`
	PrevState  State     `json:"prevState,omitempty"`
	AgentKind  string    `json:"agentKind,omitempty"`
	Message    string    `json:"message,omitempty"`
	Reason     string    `json:"reason,omitempty"`
	Quiet      bool      `json:"quiet,omitempty"`
	At         int64     `json:"at"`
}

// EventKindFor 根据跃迁算出事件类型。
//
// 返回空字符串表示「不值得发事件」。
func EventKindFor(prev, next State, quiet bool) EventKind {
	switch next {
	case StateWorking:
		if prev == StateWorking {
			return ""
		}
		return EventStarted
	case StateDone:
		if prev == StateWorking {
			if quiet {
				return EventFinishedQuiet
			}
			return EventFinished
		}
		return ""
	case StateIdle:
		/*
		 * 安静轮次降级为 finished-quiet：面板照常归档，但不弹通知。
		 * 判断依据是这一轮的输出有没有实质内容。
		 */
		if prev == StateWorking {
			if quiet {
				return EventFinishedQuiet
			}
			return EventFinished
		}
		return EventIdle
	case StateBlocked:
		if prev == StateBlocked {
			return ""
		}
		return EventBlocked
	case StateErrored:
		if prev == StateErrored {
			return ""
		}
		return EventErrored
	}
	return ""
}

type trackerEntry struct {
	state   State
	since   int64
	preview string
}

// Tracker 给一批 agent 记状态，把跃迁变成事件。
//
// 和 Electron 版的 createTracker 一一对应：
//   - 记住上一次状态和画面，算出「有没有新输出」
//   - 只有真正发生跃迁才产生事件
type Tracker struct {
	mu      sync.Mutex
	entries map[string]*trackerEntry
}

// NewTracker 建一个追踪器。
func NewTracker() *Tracker {
	return &Tracker{entries: make(map[string]*trackerEntry)}
}

// Update 刷新一批 agent，返回带状态的列表和本轮产生的事件。
func (t *Tracker) Update(agents []Agent, now int64) ([]AgentStatus, []Event) {
	t.mu.Lock()
	defer t.mu.Unlock()

	events := make([]Event, 0, 4)
	result := make([]AgentStatus, 0, len(agents))

	for _, a := range agents {
		prev := t.entries[a.Name]
		changed := prev != nil && prev.preview != a.Preview

		prevState := State("")
		if prev != nil {
			prevState = prev.state
		}
		verdict := Classify(ClassifyInput{
			Preview:   a.Preview,
			CPU:       a.CPU,
			Running:   a.Running,
			Changed:   changed,
			PrevState: prevState,
		})

		entry := prev
		if entry == nil {
			entry = &trackerEntry{state: verdict.State, since: now, preview: a.Preview}
			t.entries[a.Name] = entry
		}
		if verdict.State != entry.state {
			entry.state = verdict.State
			entry.since = now
		}
		entry.preview = a.Preview

		/*
		 * 和 Electron 版一致：第一次见到某个 agent 不算跃迁，不发事件；
		 * 只有「上一轮有状态、这一轮变了」才发。
		 */
		if prev != nil && prev.state != verdict.State {
			quiet := IsQuietOutput(a.Preview)
			if kind := EventKindFor(prev.state, verdict.State, quiet); kind != "" {
				events = append(events, Event{
					Kind: kind, State: verdict.State, PrevState: prev.state,
					AgentKind: a.Name, Reason: verdict.Reason, Quiet: quiet, At: now,
				})
			}
		}

		result = append(result, AgentStatus{
			Agent:   a,
			State:   verdict.State,
			Reason:  verdict.Reason,
			Changed: changed,
			Since:   entry.since,
			Elapsed: now - entry.since,
		})
	}

	return result, events
}

// Snapshot 只读快照：名字 → 上次状态（用于渲染时间等）。
func (t *Tracker) Snapshot() map[string]State {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := make(map[string]State, len(t.entries))
	for name, entry := range t.entries {
		out[name] = entry.state
	}
	return out
}

// Forget 忘掉某个 agent（agent 被删掉时用）。
func (t *Tracker) Forget(name string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.entries, name)
}

/* ───────────────────────────── 单 agent 状态机 ───────────────────────────── */

// DoneHold 是 done 状态的保留期。
//
// done 是个「瞬时」状态：用户看到「已完成」之后应该回到空闲，
// 但一闪就没了也不行，所以保留 30 秒再转 idle（和 Electron 版一致）。
const DoneHold = 30 * time.Second

// Evidence 是判定依据，前端用来显示「为什么是这个状态」。
type Evidence struct {
	RuleID string   `json:"ruleId,omitempty"`
	Lines  []string `json:"lines,omitempty"`
}

// Snapshot 是一个终端上 agent 的完整快照。
type Snapshot struct {
	Kind     string    `json:"kind"` // agent 类型：hermes / claude / codex …
	Label    string    `json:"label"`
	State    State     `json:"state"`
	Source   Source    `json:"source"`
	Message  string    `json:"message,omitempty"`
	Evidence *Evidence `json:"evidence,omitempty"`
	// Silent 表示这一轮输出没有实质内容（事件要降级为 finished-quiet）
	Silent bool  `json:"silent,omitempty"`
	At     int64 `json:"at"`
	Since  int64 `json:"since"`
}

// Change 是一次状态跃迁（状态机 → 调用方）。
type Change struct {
	Prev    Snapshot
	HadPrev bool
	Next    Snapshot
	Cleared bool
	Reason  string
}

// Machine 是单个 agent 的状态机。
//
// 职责：
//   - 接住一次状态更新，算出「有没有真的跃迁」
//   - done 状态保留 30 秒后自动转 idle
//   - 重复上报同一状态时只刷新时间，不算跃迁
//
// 回调 onChange 一定在内部锁之外调用，回调里可以安全地再调 Machine 的方法。
type Machine struct {
	mu       sync.Mutex
	cur      *Snapshot
	timer    *time.Timer
	gen      int
	doneHold time.Duration
	now      func() time.Time
	closed   bool
	onChange func(Change)
}

// NewMachine 建一个状态机；onChange 可为 nil。
func NewMachine(onChange func(Change)) *Machine {
	return &Machine{
		doneHold: DoneHold,
		now:      time.Now,
		onChange: onChange,
	}
}

// SetDoneHold 改 done 保留期（0 表示不自动转 idle）。
func (m *Machine) SetDoneHold(d time.Duration) {
	m.mu.Lock()
	m.doneHold = d
	m.mu.Unlock()
}

func (m *Machine) stateLocked() State {
	if m.cur == nil {
		return State("")
	}
	return m.cur.State
}

// State 返回当前状态；没有 agent 时返回空串。
func (m *Machine) State() State {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.stateLocked()
}

// Snapshot 返回当前快照。
func (m *Machine) Snapshot() (Snapshot, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cur == nil {
		return Snapshot{}, false
	}
	return *m.cur, true
}

func ruleID(ev *Evidence) string {
	if ev == nil {
		return ""
	}
	return ev.RuleID
}

// Apply 应用一次状态更新。
func (m *Machine) Apply(update Snapshot, reason string) {
	m.mu.Lock()
	ch, ok := m.applyLocked(update, reason)
	cb := m.onChange
	m.mu.Unlock()
	if ok && cb != nil {
		cb(ch)
	}
}

func (m *Machine) applyLocked(update Snapshot, reason string) (Change, bool) {
	if m.closed {
		return Change{}, false
	}
	// kind 或 state 为空 → 视为「没有 agent」
	if update.Kind == "" || update.State == "" || update.State == StateUnknown {
		return m.clearLocked(reason)
	}

	now := m.now().UnixMilli()
	prev, had := m.cur, m.cur != nil
	next := update
	next.At = now

	if had && prev.Kind == next.Kind && prev.State == next.State &&
		prev.Source == next.Source && ruleID(prev.Evidence) == ruleID(next.Evidence) {
		// 同一状态重复上报：只刷新时间与消息，不算跃迁
		prev.At = now
		prev.Message = next.Message
		prev.Silent = next.Silent
		return Change{}, false
	}

	if had {
		next.Since = prev.Since
		if prev.State != next.State {
			next.Since = now
		}
	} else {
		next.Since = now
	}
	m.cur = &next

	if next.State == StateDone {
		m.scheduleIdleLocked()
	} else {
		m.cancelTimerLocked()
	}

	change := Change{HadPrev: had, Next: next, Reason: reason}
	if had {
		change.Prev = *prev
	}
	return change, true
}

// scheduleIdleLocked 排一个「done 到期转 idle」的定时器。
func (m *Machine) scheduleIdleLocked() {
	m.cancelTimerLocked()
	if m.doneHold <= 0 {
		return
	}
	gen := m.gen
	m.timer = time.AfterFunc(m.doneHold, func() {
		m.mu.Lock()
		if m.closed || gen != m.gen || m.cur == nil || m.cur.State != StateDone {
			m.mu.Unlock()
			return
		}
		m.timer = nil
		prev := *m.cur
		next := prev
		now := m.now().UnixMilli()
		next.State = StateIdle
		next.Since = now
		next.At = now
		m.cur = &next
		ch := Change{
			Prev: prev, HadPrev: true, Next: next,
			Reason: "done 保留到期，回到空闲",
		}
		cb := m.onChange
		m.mu.Unlock()
		if cb != nil {
			cb(ch)
		}
	})
}

func (m *Machine) cancelTimerLocked() {
	m.gen++
	if m.timer != nil {
		m.timer.Stop()
		m.timer = nil
	}
}

// Clear 抹掉当前 agent（agent 退出 / OSC state=clear）。
func (m *Machine) Clear(reason string) {
	m.mu.Lock()
	ch, ok := m.clearLocked(reason)
	cb := m.onChange
	m.mu.Unlock()
	if ok && cb != nil {
		cb(ch)
	}
}

func (m *Machine) clearLocked(reason string) (Change, bool) {
	m.cancelTimerLocked()
	prev, had := m.cur, m.cur != nil
	m.cur = nil
	if !had {
		return Change{}, false
	}
	return Change{Prev: *prev, HadPrev: true, Cleared: true, Reason: reason}, true
}

// Close 关掉状态机，停掉定时器（窗口销毁时调用）。
func (m *Machine) Close() {
	m.mu.Lock()
	m.closed = true
	m.cancelTimerLocked()
	m.mu.Unlock()
}

/* ───────────────────────────── 画面提炼 ───────────────────────────── */

// 去掉 TUI 的边框字符，保留 `❯` 这类选择标记（解析选项要用）
var (
	boxPrefixRE = regexp.MustCompile(`^[\s│╭╮╰╯├┤┌┐└┘─┬┴┼]+`)
	boxSuffixRE = regexp.MustCompile(`[\s│╭╮╰╯├┤┌┐└┘─┬┴┼]+$`)
	spinnerRE   = regexp.MustCompile(`^[\x{2800}-\x{28FF}]\s*`)
	bulletRE    = regexp.MustCompile(`^[?？❓▸❯›⏵]\s*`)
	timerTailRE = regexp.MustCompile(`\s+\d+(\.\d+)?s\s*$`)
	questionRE  = regexp.MustCompile(`❓|澄清[：:]|确认执行吗|(?i)Do you want|(?i)Would you like|(?i)Continue\?`)
	chromeRE    = []*regexp.Regexp{
		regexp.MustCompile(`^[\x{2800}-\x{28FF}]`), // 盲文点阵转圈
		regexp.MustCompile(`^[☤✻✽✶◉⏲⏱]`),
		regexp.MustCompile(`^─{3,}`),
		regexp.MustCompile(`(?i)输入以引导本轮|Tab\s*排到之后|上下文 --|sensenova|flash-lite`),
		regexp.MustCompile(`^↑\s*/\s*↓|Tab\s*下一个问题`),
	}
	choiceRE = regexp.MustCompile(`^([❯›>]?)\s*(\d+)\.\s+(.+?)\s*$`)

	// 提炼提问时用的几条清理规则（放在循环外，避免每行都编译一次）
	choiceStartRE   = regexp.MustCompile(`^\d+\.\s`)
	clarifyPrefixRE = regexp.MustCompile(`^[?？]\s*澄清[：:]\s*`)
	clarifyEnRE     = regexp.MustCompile(`^❓\s*Clarify\s*`)
	onlyPromptRE    = regexp.MustCompile(`^[?？❯›>❓\s]*$`)
	multiSpaceRE    = regexp.MustCompile(`\s+`)
	choiceTailRE    = regexp.MustCompile(`[│|]+\s*$`)
	recommendedRE   = regexp.MustCompile(`(?i)\(Recommended\)`)
)

// stripBox 只去掉盒子边框，保留 `❯` 这类选择标记（解析选项要用）。
func stripBox(line string) string {
	line = boxPrefixRE.ReplaceAllString(line, "")
	return boxSuffixRE.ReplaceAllString(line, "")
}

// cleanBox 去掉边框、转圈和提示符号，留出正文。
func cleanBox(line string) string {
	line = stripBox(line)
	line = spinnerRE.ReplaceAllString(line, "")
	line = bulletRE.ReplaceAllString(line, "")
	return strings.TrimSpace(line)
}

// isChrome 判断这一行是不是 TUI 的状态栏 / 装饰，不是正文。
func isChrome(text string) bool {
	if text == "" {
		return true
	}
	return matchesAny(chromeRE, text)
}

// ExtractQuestion 从 blocked 画面里提炼「它在问什么」，给面板一行摘要用。
//
// hermes 实测有两种形态：
//  1. 编号确认框：`▸ 确认执行吗？将运行：…` + `❯ 1. 确认执行`
//  2. 澄清提问：  `? 澄清：确认执行 … 吗？ → 确认，执行` + `❓ Clarify …`
//
// 画面底部还有状态栏（`☤ … 上下文 …`），必须剔掉，否则摘要会混进乱码。
func ExtractQuestion(preview string) string {
	lines := strings.Split(preview, "\n")
	start := -1
	for i, line := range lines {
		if questionRE.MatchString(line) {
			start = i
			break
		}
	}
	if start < 0 {
		return ""
	}

	parts := make([]string, 0, 4)
	for i := start; i < len(lines) && i < start+10; i++ {
		text := cleanBox(lines[i])
		if isChrome(text) {
			// 已经在收集了才遇到状态栏 → 问题到此结束
			if len(parts) > 0 {
				break
			}
			continue
		}
		// 选项列表开始就不要了
		if choiceStartRE.MatchString(text) {
			break
		}
		text = clarifyPrefixRE.ReplaceAllString(text, "")
		text = clarifyEnRE.ReplaceAllString(text, "")
		text = timerTailRE.ReplaceAllString(text, "") // 去掉尾部计时
		text = strings.TrimSpace(text)
		// 只剩一个提示符（`? ❯` 清掉后剩 `❯`）就不要了
		if onlyPromptRE.MatchString(text) {
			continue
		}
		if text == "" {
			continue
		}
		parts = append(parts, text)
		if len(strings.Join(parts, " ")) > 140 {
			break
		}
	}

	out := strings.Join(parts, " ")
	out = multiSpaceRE.ReplaceAllString(out, " ")
	return truncateRunes(out, 160)
}

// Choice 是确认框里的一个选项。
type Choice struct {
	Index    int    `json:"index"`
	Label    string `json:"label"`
	Selected bool   `json:"selected"`
}

// ExtractChoices 从 blocked 画面里解析选项列表，用于「一键审批」按钮。
//
// 例：[{1, 确认执行, true}, {2, 取消, false}]
func ExtractChoices(preview string) []Choice {
	out := make([]Choice, 0, 4)
	seen := make(map[int]bool)

	for _, raw := range strings.Split(preview, "\n") {
		// 选项行常带边框：`│ ❯ 1. 确认，执行 (Recommended)  │`
		line := stripBox(raw)
		m := choiceRE.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		index := 0
		for _, ch := range m[2] {
			if ch < '0' || ch > '9' {
				index = -1
				break
			}
			index = index*10 + int(ch-'0')
			if index > 9 {
				break
			}
		}
		if index < 1 || index > 9 || seen[index] {
			continue
		}
		label := strings.TrimSpace(m[3])
		label = choiceTailRE.ReplaceAllString(label, "")
		label = recommendedRE.ReplaceAllString(label, "")
		label = strings.TrimSpace(label)
		if label == "" {
			continue
		}
		seen[index] = true
		out = append(out, Choice{
			Index:    index,
			Label:    truncateRunes(label, 40),
			Selected: m[1] == "❯" || m[1] == "›" || m[1] == ">",
		})
	}

	sort.Slice(out, func(i, j int) bool { return out[i].Index < out[j].Index })
	return out
}

// truncateRunes 按字符（不是字节）截断，避免把中文切成半个。
func truncateRunes(s string, n int) string {
	runes := []rune(s)
	if len(runes) <= n {
		return s
	}
	return string(runes[:n])
}

// FormatAgo 相对时间：刚刚 / 3 分钟前 / 2 小时前。
func FormatAgo(ms int64) string {
	if ms < 0 {
		ms = 0
	}
	if ms < 15000 {
		return "刚刚"
	}
	seconds := (ms + 500) / 1000
	if seconds < 60 {
		return itoa(seconds) + " 秒前"
	}
	minutes := (seconds + 30) / 60
	if minutes < 60 {
		return itoa(minutes) + " 分钟前"
	}
	hours := (minutes + 30) / 60
	if hours < 24 {
		return itoa(hours) + " 小时前"
	}
	return itoa((hours+12)/24) + " 天前"
}

// itoa 是 int64 转字符串的小工具，避免为一行格式化引入 strconv。
func itoa(v int64) string {
	if v == 0 {
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
