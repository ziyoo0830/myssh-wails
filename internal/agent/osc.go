package agent

import (
	"encoding/base64"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

/*
 * OSC 7501 —— hermes 的「程序状态协议」。
 *
 * 格式（来自 hermes_cli/terminal_notify.py）：
 *
 *	ESC ] 7501 ; state=<状态> : app=<app> [ : kind=<类型> ] [ : msg=<base64> ] ESC \
 *
 * 状态：idle / working / done / blocked / error，另有 state=clear 表示清空。
 * kind 只在 blocked 时出现：permission / question / auth。
 * msg 是 base64 编码的 UTF-8 文本，解码后当提示文字。
 *
 * 这是 agent 自己上报的，比猜终端画面准得多 —— 不再需要 capture-pane。
 */

const (
	// OSCParam 是这个协议的 OSC 编号。
	OSCParam = 7501

	// DefaultDoneSettle 是 working → done 的防抖确认时间。
	//
	// hermes 在工具调用之间会频繁上报 working ↔ done，每次切换都会让
	// 右上角图标和整个窗格重渲染，看着在闪。所以 done 要延迟 1.2 秒确认，
	// 期间如果又变回 working 就取消（和 Electron 版一致）。
	DefaultDoneSettle = 1200 * time.Millisecond

	// OSCAuthority 是 OSC 上报的「权威期」。
	//
	// agent 上报之后的一段时间内，屏幕猜测要让位 —— 否则画面识别会把
	// 一个正在干活的 agent 判成空闲。
	OSCAuthority = 30 * time.Second

	// maxOSCData 是单个 OSC 数据段的上限。超过就丢弃，防止远端程序
	// 塞一个几百 MB 的序列把内存吃光。
	maxOSCData = 64 * 1024
)

/* ───────────────────────────── 上报解析 ───────────────────────────── */

// Report 是一条 OSC 7501 上报解析后的结果。
type Report struct {
	Raw     string            // 原始数据段（分号之后的部分）
	State   State             // 归一化后的状态；Clear 时为 StateClear
	App     string            // 程序名：hermes / claude …
	Kind    string            // permission / question / auth（仅 blocked）
	Message string            // base64 解出来的 UTF-8 文本
	Clear   bool              // state=clear：抹掉记录
	Fields  map[string]string // 原始键值对，方便将来扩展
	Err     string            // 解析过程中的问题（不影响 State 的有效性）
}

// OK 表示这条上报带了一个可用的状态。
func (r Report) OK() bool { return r.State != "" && r.State != StateUnknown }

// RuleID 给出判定依据的 id，前端用来显示「为什么是这个状态」。
func (r Report) RuleID() string {
	if r.Kind == "" {
		return ""
	}
	return "osc7501:" + r.Kind
}

// ValidKind 判断 kind 是不是协议里约定的三种之一。
func ValidKind(kind string) bool {
	switch kind {
	case "permission", "question", "auth":
		return true
	}
	return false
}

// ParseOSC7501 解析 OSC 7501 的数据段（分号之后的内容）。
//
// 例：`state=working:app=hermes`
//
// 容错点（比 Electron 版更宽松，但行为一致）：
//   - 字段之间用 `:` 分隔，键值用第一个 `=` 切（msg 的 base64 里带 `=` 填充）
//   - 键和值两边的空格会被去掉（hermes 某些版本会写成 `state=working : app=hermes`）
//   - msg 解不出来只记 Err，不影响状态本身
func ParseOSC7501(data string) Report {
	rep := Report{Raw: data, Fields: make(map[string]string, 4)}

	for _, part := range strings.Split(data, ":") {
		idx := strings.Index(part, "=")
		if idx <= 0 {
			continue
		}
		key := strings.TrimSpace(part[:idx])
		val := strings.TrimSpace(part[idx+1:])
		if key == "" {
			continue
		}
		rep.Fields[key] = val
	}

	rawState := rep.Fields["state"]
	if rawState == "" {
		// 没写 state 时按 working 处理：agent 主动上报基本都在干活
		rawState = "working"
		rep.Err = "缺少 state 字段，按 working 处理"
	}
	rep.State = NormalizeState(rawState)
	if rep.State == StateClear {
		rep.Clear = true
	}

	rep.App = rep.Fields["app"]
	if rep.App == "" {
		rep.App = "hermes"
	}
	rep.Kind = rep.Fields["kind"]
	if rep.Kind != "" && !ValidKind(rep.Kind) {
		rep.Err = "未知的 kind: " + rep.Kind
	}

	if raw := rep.Fields["msg"]; raw != "" {
		text, ok := decodeBase64Text(raw)
		if ok {
			rep.Message = text
		} else {
			rep.Err = "msg 不是合法的 base64"
		}
	}

	return rep
}

// decodeBase64Text 尽力解 base64 并转成 UTF-8。
//
// 远端程序可能用标准编码，也可能省掉 padding，甚至用 URL 安全表，
// 三种都试一遍；坏字节直接替换掉，不让一条脏消息毁掉整个上报。
func decodeBase64Text(raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", false
	}
	candidates := []string{raw}
	if !strings.HasSuffix(raw, "=") {
		// 补 padding 再试一次
		if pad := len(raw) % 4; pad != 0 {
			candidates = append(candidates, raw+strings.Repeat("=", 4-pad))
		}
	}
	for _, c := range candidates {
		if b, err := base64.StdEncoding.DecodeString(c); err == nil {
			return strings.ToValidUTF8(string(b), "\uFFFD"), true
		}
		if b, err := base64.RawStdEncoding.DecodeString(c); err == nil {
			return strings.ToValidUTF8(string(b), "\uFFFD"), true
		}
		if b, err := base64.URLEncoding.DecodeString(c); err == nil {
			return strings.ToValidUTF8(string(b), "\uFFFD"), true
		}
		if b, err := base64.RawURLEncoding.DecodeString(c); err == nil {
			return strings.ToValidUTF8(string(b), "\uFFFD"), true
		}
	}
	return "", false
}

/* ───────────────────────────── 流式切分 ───────────────────────────── */

// parseState 是 OSC 切分器的状态。
//
// 关键点：状态跨 Write 调用保留，所以一个序列被拆成两块（甚至 ESC 和 \ 分在
// 两块里）也能正确拼回来。
type parseState int

const (
	psGround  parseState = iota // 普通文本
	psEsc                       // 刚读到 ESC，等下一个字节
	psEscSkip                   // ESC 后面跟了一个不认识的字节，丢掉它
	psCSI                       // ESC [ …，跳到终止字节
	psStr                       // ESC P / X / ^ / _ …，跳到 ST
	psStrEsc                    // 字符串里遇到 ESC
	psOSCNum                    // ESC ] 之后的数字
	psOSCData                   // ESC ] 7501 ; 之后的数据
	psOSCEsc                    // OSC 数据里遇到 ESC
)

// OSCParser 从终端输出流里切出 OSC 序列。
//
// 用法：把 SSH 收到的每一块字节都喂进 Write；每切出一个完整的 OSC
// 就调用 handler(params, data)。handler 返回 false 表示这个序列不关心。
type OSCParser struct {
	handler func(params int, data string) bool

	state parseState
	num   []byte // OSC 编号
	data  []byte // OSC 数据段
	hasN  bool   // 是否读到过编号
	depth int    // 当前序列已经吃掉多少字节（用于封顶）
	over  bool   // 超长，丢弃直到序列结束

	// 统计信息，方便排查「为什么没收到上报」
	seen int64
}

// NewOSCParser 建一个切分器。
func NewOSCParser(handler func(params int, data string) bool) *OSCParser {
	return &OSCParser{handler: handler}
}

// Seen 返回已经成功切出的 OSC 序列数量。
func (p *OSCParser) Seen() int64 { return p.seen }

// Reset 丢掉所有半截状态（重连、清屏时调用）。
func (p *OSCParser) Reset() {
	p.state = psGround
	p.num = p.num[:0]
	p.data = p.data[:0]
	p.hasN = false
	p.depth = 0
	p.over = false
}

// Write 喂一块终端输出。
//
// 逐字节走状态机，因此分片位置在哪都不影响结果 ——
// 这是「OSC 解析要健壮」这条要求的关键实现。
func (p *OSCParser) Write(chunk []byte) {
	for _, b := range chunk {
		p.step(b)
	}
}

func (p *OSCParser) step(b byte) {
	switch p.state {
	case psGround:
		if b == 0x1b {
			p.state = psEsc
		}

	case psEsc:
		switch b {
		case ']':
			p.beginOSC()
		case '[':
			p.state = psCSI
		case 'P', 'X', '^', '_':
			p.state = psStr
		case 0x1b:
			// 连续两个 ESC：前一个作废，后一个重新开始
			p.state = psEsc
		default:
			p.state = psGround
		}

	case psEscSkip:
		p.state = psGround

	case psCSI:
		// CSI 的终止字节在 0x40..0x7E
		if b >= 0x40 && b <= 0x7e {
			p.state = psGround
		}

	case psStr:
		if b == 0x07 { // BEL 也能结束字符串
			p.state = psGround
		} else if b == 0x1b {
			p.state = psStrEsc
		}

	case psStrEsc:
		if b == '\\' {
			p.state = psGround
		} else {
			p.state = psStr
		}

	case psOSCNum:
		switch {
		case b >= '0' && b <= '9':
			if len(p.num) < 8 {
				p.num = append(p.num, b)
			}
			p.hasN = true
		case b == ';':
			p.state = psOSCData
		case b == 0x07: // BEL 直接结束：无参数 OSC
			p.finishOSC()
		case b == 0x1b:
			p.state = psOSCEsc
		default:
			// 不是合法的 OSC 编号，当普通序列丢掉
			p.abort()
		}

	case psOSCData:
		switch b {
		case 0x07: // BEL 结束
			p.finishOSC()
		case 0x1b:
			p.state = psOSCEsc
		default:
			if p.over {
				return
			}
			if len(p.data) >= maxOSCData {
				p.over = true
				p.data = p.data[:0]
				return
			}
			p.data = append(p.data, b)
		}

	case psOSCEsc:
		if b == '\\' {
			p.finishOSC()
			return
		}
		/*
		 * ESC 后面不是 \：说明这个 OSC 没有 ST 结尾（有些程序用 BEL，
		 * 有些干脆不结尾）。当前这条直接作废，并把刚读到的字节
		 * 重新按「ESC 之后」处理，避免吃掉下一个序列的开头。
		 */
		p.abort()
		p.step(b)
	}
}

func (p *OSCParser) beginOSC() {
	p.state = psOSCNum
	p.num = p.num[:0]
	p.data = p.data[:0]
	p.hasN = false
	p.over = false
}

func (p *OSCParser) abort() {
	p.state = psGround
	p.num = p.num[:0]
	p.data = p.data[:0]
	p.hasN = false
	p.over = false
}

// finishOSC 序列完整结束：解析编号并交给 handler。
func (p *OSCParser) finishOSC() {
	hasNum := p.hasN
	params := 0
	for _, d := range p.num {
		params = params*10 + int(d-'0')
	}
	data := ""
	if !p.over {
		data = string(p.data)
	}
	over := p.over
	p.abort()

	// 超长的（多半是被截断的脏数据）和无编号的序列都丢掉
	if over || !hasNum {
		return
	}
	p.seen++
	if p.handler != nil {
		p.handler(params, data)
	}
}

/* ───────────────────────────── 防抖监控器 ───────────────────────────── */

// Monitor 把一个终端上的 OSC 7501 上报接到状态机上，并做防抖。
//
// 防抖规则（和 Electron 版逐条一致）：
//   - 状态没变：直接忽略（连状态机都不进），但 working 时顺手取消挂起的 done
//   - 变成 working：立即生效（干活要马上看到）
//   - working → done：等 DefaultDoneSettle 确认真的停了，否则不上报
//   - 其它状态：立即生效
type Monitor struct {
	mu        sync.Mutex
	terminalID string
	machine   *Machine
	parser    *OSCParser
	settle    time.Duration
	timer     *time.Timer
	gen       int
	closed    bool

	reportAt int64  // 最后一次可信上报的时间（毫秒）
	last     Report // 最后一条上报
}

// NewMonitor 建一个监控器。onChange 可为 nil。
func NewMonitor(terminalID string, onChange func(Change)) *Monitor {
	m := &Monitor{
		terminalID: terminalID,
		machine:    NewMachine(onChange),
		settle:     DefaultDoneSettle,
	}
	m.parser = NewOSCParser(func(params int, data string) bool {
		if params != OSCParam {
			return false
		}
		m.Handle(data)
		return true
	})
	return m
}

// SetDoneSettle 改 working → done 的确认时间（测试或调参用）。
func (m *Monitor) SetDoneSettle(d time.Duration) {
	m.mu.Lock()
	m.settle = d
	m.mu.Unlock()
}

// Write 把 SSH 收到的字节喂进来；非 7501 的序列会被忽略。
func (m *Monitor) Write(chunk []byte) {
	m.mu.Lock()
	parser := m.parser
	m.mu.Unlock()
	parser.Write(chunk)
}

// Machine 返回底层状态机（读取当前状态、手动清除等）。
func (m *Monitor) Machine() *Machine { return m.machine }

// LastReport 返回最后一条上报。
func (m *Monitor) LastReport() Report {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.last
}

// HasOSCAuthority 判断 OSC 上报是否还在权威期内。
//
// 在权威期内，屏幕识别应该让位给 agent 自己报的状态。
func (m *Monitor) HasOSCAuthority() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.reportAt == 0 {
		return false
	}
	return time.Now().UnixMilli()-m.reportAt < OSCAuthority.Milliseconds()
}

// ReportAt 返回最后一次上报的时间戳（毫秒，0 表示没有）。
func (m *Monitor) ReportAt() int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.reportAt
}

// UserTyped 在用户往终端打字时调用：撤销 OSC 权威，让画面重新说话。
//
// 用户一动手，agent 的旧状态就不再可信了。
func (m *Monitor) UserTyped() {
	m.mu.Lock()
	m.reportAt = 0
	m.mu.Unlock()
}

// Handle 处理一条 OSC 7501 数据段（分号之后的内容）。
func (m *Monitor) Handle(data string) {
	rep := ParseOSC7501(data)

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.last = rep

	// state=clear：agent 退出，把自己在终端上留下的记录抹掉
	if rep.Clear {
		m.reportAt = 0
		cur, ok := m.machine.Snapshot()
		m.mu.Unlock()
		if ok && cur.Source == SourceOSC {
			m.machine.Clear("agent 上报 clear")
		}
		return
	}
	if !rep.OK() {
		m.mu.Unlock()
		return
	}

	state := rep.State
	prev := m.machine.State()
	m.reportAt = time.Now().UnixMilli()

	/*
	 * 重复上报同一状态：忽略。
	 * 但如果状态是 working，还得顺手取消挂起的 done ——
	 * 否则 working→done(挂起)→working 会让那个 done 定时器到点后
	 * 发现 agent 还是 working 就跳过，看似没问题，
	 * 可万一下次真完成了，残留的定时器会误判。这里主动清掉更安全。
	 */
	if prev == state {
		if state == StateWorking {
			m.cancelLocked()
		}
		m.mu.Unlock()
		return
	}

	update := Snapshot{
		Kind:     KindFromApp(rep.App),
		Label:    LabelFor(KindFromApp(rep.App)),
		State:    state,
		Source:   SourceOSC,
		Message:  rep.Message,
		Evidence: evidenceFor(rep),
	}

	// working → done：延迟确认，期间变回 working 就取消
	if state == StateDone && prev == StateWorking {
		m.cancelLocked()
		gen := m.gen
		settle := m.settle
		m.timer = time.AfterFunc(settle, func() {
			m.mu.Lock()
			// 期间又变回 working（或被 clear）：这个 done 作废
			if m.closed || gen != m.gen || m.machine.State() != StateWorking {
				m.mu.Unlock()
				return
			}
			m.timer = nil
			m.mu.Unlock()
			m.machine.Apply(update, "这一轮干完了（OSC 确认）")
		})
		m.mu.Unlock()
		return
	}

	// 状态又变回 working 了：取消挂起的 done
	m.cancelLocked()
	m.mu.Unlock()

	m.machine.Apply(update, "agent 上报 "+string(state))
}

// cancelLocked 取消挂起的 done 定时器。调用方必须持锁。
func (m *Monitor) cancelLocked() {
	m.gen++
	if m.timer != nil {
		m.timer.Stop()
		m.timer = nil
	}
}

// Close 关掉监控器：停定时器、关状态机。
func (m *Monitor) Close() {
	m.mu.Lock()
	m.closed = true
	m.cancelLocked()
	m.mu.Unlock()
	m.machine.Close()
}

// evidenceFor 把 kind 变成判定依据。
func evidenceFor(rep Report) *Evidence {
	if rep.Kind == "" {
		return nil
	}
	return &Evidence{RuleID: rep.RuleID()}
}

/* ───────────────────────────── 小工具 ───────────────────────────── */

// isValidUTF8 判断一段字节是不是合法 UTF-8（写终端时用得上）。
func isValidUTF8(b []byte) bool { return utf8.Valid(b) }
