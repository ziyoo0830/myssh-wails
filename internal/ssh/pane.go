package ssh

// pane.go —— 多窗格管理（迁移自 Electron 版 server/pane-manager.js）
//
// 一个窗格 = 一条 SSH 连接 + 一个 PTY 会话 + 一份回放缓冲。
//
// # 内存策略（迁移时最重要的决定）
//
// 回放缓冲里存的是**原始 []byte**，不是 base64 字符串。
// base64 比原数据大 1/3：24 MB 的额度如果按 base64 存，实际要吃掉 32 MB 内存；
// 改成存原始字节、只在推给前端时才转 base64，同样的额度能多存 1/3 的历史。
// 代码里的约定是：bufferChunk.data 永远是原始字节，任何 base64 都是"用完即弃"。
//
// # 锁的约定
//
//   - Manager.mu 保护窗格注册表和容量上限；
//   - Pane.mu 保护单个窗格的状态、缓冲、日志文件；
//   - 加锁顺序固定为 Manager.mu → Pane.mu，绝不允许反过来
//     （Pane 里凡是需要访问 Manager 的地方，都先把 Pane.mu 放掉再调用）。
//
// 这条规则是并发安全的关键：读取 goroutine、保活 goroutine、UI 线程
// 会同时碰窗格，锁顺序一旦反向就是死锁。

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
)

const (
	// MaxBufferBytes 是单个窗格回放缓冲的上限（原始字节）。
	//
	// 从 1 MB 降到 256 KB：回放缓冲只用来"切走再切回来时补一段历史"，
	// 256 KB 约 1 万行，足够。真要看更早的输出该用远端 scrollback，
	// 不该让客户端常驻 1 MB × 窗格数 的旧数据。
	MaxBufferBytes int64 = 256 * 1024
	// MaxTotalBufferBytes 是所有窗格回放缓冲的总上限。
	// 32 个窗格各自 256 KB 就是 8 MB，超过这个总额度会淘汰最旧的块，
	// 防止用户开一堆窗格把内存吃光。
	MaxTotalBufferBytes int64 = 8 * 1024 * 1024
	// MaxPanes 是同时存在的窗格数硬上限。
	MaxPanes = 32
)

// PaneStatus 是窗格状态，取值与 Electron 版一致（前端 setStatus 直接消费）。
type PaneStatus string

// 窗格状态常量。
const (
	StatusConnecting PaneStatus = "connecting"
	StatusConnected  PaneStatus = "connected"
	StatusClosed     PaneStatus = "closed"
	StatusError      PaneStatus = "error"
)

// 事件类型，对应前端 onMessage 里的 switch (msg.type)。
const (
	EventPane    = "pane"
	EventStatus  = "status"
	EventData    = "data"
	EventError   = "error"
	EventClosed  = "closed"
	EventLog     = "log"
	EventHostKey = "hostkey"
)

// PaneData 是一段终端输出。
//
// Data 是原始字节（供 Wails 事件或自绘终端直接使用），
// Base64 只在需要 JSON 传输时才由调用方通过 Base64() 生成，
// 避免缓冲里常驻 1.33 倍的字符串。
type PaneData struct {
	PaneID string
	Seq    uint64
	Data   []byte
	// Replay 为 true 表示这是回放历史，前端不会据此点亮"工作中"图标。
	Replay bool
}

// Base64 返回标准 base64 编码（按需计算，不缓存）。
func (d PaneData) Base64() string {
	return base64.StdEncoding.EncodeToString(d.Data)
}

// JSON 生成前端协议里的 data 消息：{"type":"data","b64":"...","seq":1,"replay":true}。
func (d PaneData) JSON() []byte {
	msg := struct {
		Type   string `json:"type"`
		B64    string `json:"b64"`
		Seq    uint64 `json:"seq"`
		Replay bool   `json:"replay,omitempty"`
	}{Type: EventData, B64: d.Base64(), Seq: d.Seq, Replay: d.Replay}
	raw, _ := json.Marshal(msg)
	return raw
}

// PaneEvent 是窗格的非数据类事件（状态、错误、关闭、日志、主机密钥）。
type PaneEvent struct {
	Type    string     `json:"type"`
	PaneID  string     `json:"paneId,omitempty"`
	State   PaneStatus `json:"state,omitempty"`
	Message string     `json:"message,omitempty"`
	Reason  string     `json:"reason,omitempty"`
	// LogEnabled / LogPath 对应前端 setLogging 之后的提示。
	LogEnabled bool   `json:"enabled,omitempty"`
	LogPath    string `json:"path,omitempty"`
	// HostKey 在 type=hostkey 时携带指纹变化详情。
	HostKey *HostKeyEvent `json:"hostKey,omitempty"`
}

// PaneInfo 是窗格的可序列化摘要，字段名与 Electron 版 paneInfo 一致，
// 前端 handlePane 直接读这些字段。
type PaneInfo struct {
	PaneID       string     `json:"paneId"`
	Title        string     `json:"title"`
	Host         string     `json:"host"`
	Port         int        `json:"port"`
	Username     string     `json:"username"`
	Status       PaneStatus `json:"status"`
	CreatedAt    int64      `json:"createdAt"`
	LastActivity int64      `json:"lastActivity"`
	Error        string     `json:"error,omitempty"`
	LogPath      string     `json:"logPath,omitempty"`
	BufferBytes  int64      `json:"bufferBytes"`
	Seq          uint64     `json:"seq"`
}

// PaneOptions 是打开一个窗格需要的参数。
type PaneOptions struct {
	// ID 为空时自动生成（pane_ + 8 位十六进制），与 Electron 版同形状。
	ID string
	// Title 为空时用 user@host。
	Title string
	// Config 是连接参数。
	Config Config
	// Logging 为 true 时连接成功后立即开始写会话日志。
	Logging bool
	// Reconnect 为 true 时断线自动重连（对应前端的保活会话 startCommand 场景）。
	Reconnect bool
	// Policy 是重连策略，零值使用 DefaultReconnectPolicy。
	Policy ReconnectPolicy
	// OnData 接收终端输出。回调在读取 goroutine 上执行，
	// 必须自己保证不阻塞（例如 Wails 的 EventsEmit 是非阻塞的）。
	OnData func(PaneData)
	// OnEvent 接收状态/错误/关闭等事件。
	OnEvent func(PaneEvent)
}

// PaneLimitError 表示窗格数量已达上限。
// 单独成类型是为了让上层能给前端回一个专门的错误码（pane_limit），
// 前端据此提示用户关窗格，而不是弹一个笼统的失败。
type PaneLimitError struct {
	MaxPanes int
}

// Error 实现 error，文案与 Electron 版一致。
func (e *PaneLimitError) Error() string {
	return fmt.Sprintf("服务端窗格数量已达上限（%d），请先关闭不再使用的窗格", e.MaxPanes)
}

// bufferChunk 是回放缓冲里的一块。data 是原始字节（不是 base64）。
type bufferChunk struct {
	seq  uint64
	data []byte
}

// Pane 是一个窗格。
type Pane struct {
	id      string
	manager *Manager
	opts    PaneOptions

	mu       sync.Mutex
	status   PaneStatus
	errMsg   string
	client   *Client
	shell    *Shell
	buffer   []bufferChunk
	bytes    int64
	seq      uint64
	created  time.Time
	lastSeen time.Time
	logFile  *os.File
	logPath  string
	closed   bool

	/*
	 * logCh 是异步写日志的队列。
	 *
	 * appendOutput 里往这里投递，独立 goroutine 消费写盘，
	 * 避免慢盘把终端读取链路拖住（见 appendOutput 的注释）。
	 * 有缓冲且满了就丢弃：日志是辅助功能，宁可丢几行也不能卡终端。
	 */
	logCh chan []byte

	stop chan struct{}
	/*
	 * shellDone 在 shell 会话结束时关闭。
	 *
	 * 为什么需要它：SSH 连接层的 Wait() 只在 TCP 断开时返回，
	 * 但用户执行 exit 时只是 shell 结束、连接还在。
	 * 没有这个 channel，run() 会一直卡在 waitDisconnected()，
	 * 窗格状态永远是 connected，前端看不到"已断开"。
	 */
	shellDone chan struct{}
	shellOnce sync.Once
	stopOnce  sync.Once
}

// Manager 管理所有窗格，并强制全局内存与数量上限。
type Manager struct {
	mu    sync.Mutex
	panes map[string]*Pane

	knownHosts HostKeyStore
	maxPanes   int
	maxTotal   int64
	policy     ReconnectPolicy

	/*
	 * pendingBytes 是自上次 enforceTotal 以来新写入的字节数。
	 *
	 * enforceTotal 要扫全部窗格找最大的那个，是 O(窗格数) 的操作。
	 * 原来每收到一块输出就调一次，`cat 大文件` 时等于每秒扫几百遍。
	 * 改成累计到 enforceThreshold 才真正执行：总额度最多短暂超出 64 KB，
	 * 对 24 MB 的上限来说可以忽略，换来的是 CPU 开销降一个量级。
	 */
	pendingBytes int64
}

// enforceThreshold 是触发一次全局淘汰所需的累计新增字节数。
const enforceThreshold int64 = 64 * 1024

// ManagerOptions 是 Manager 的可选配置，零值即为默认（32 个窗格 / 24 MB）。
type ManagerOptions struct {
	// KnownHosts 为主机密钥存储；为空时使用 DefaultKnownHostsPath() 的 JSON 文件。
	KnownHosts HostKeyStore
	// MaxPanes 为 0 时使用 MaxPanes。
	MaxPanes int
	// MaxTotalBufferBytes 为 0 时使用 MaxTotalBufferBytes。
	MaxTotalBufferBytes int64
	// Policy 为所有窗格共用的默认重连策略。
	Policy ReconnectPolicy
}

// NewManager 创建窗格管理器。
func NewManager(opts ManagerOptions) *Manager {
	m := &Manager{
		panes:      map[string]*Pane{},
		knownHosts: opts.KnownHosts,
		maxPanes:   opts.MaxPanes,
		maxTotal:   opts.MaxTotalBufferBytes,
		policy:     opts.Policy,
	}
	if m.knownHosts == nil {
		m.knownHosts = NewFileKnownHosts(DefaultKnownHostsPath())
	}
	if m.maxPanes <= 0 {
		m.maxPanes = MaxPanes
	}
	if m.maxTotal <= 0 {
		m.maxTotal = MaxTotalBufferBytes
	}
	return m
}

// OpenPane 注册并启动一个窗格。
//
// 返回是异步的：函数立刻返回 Pane，连接在后台进行，状态通过 OnEvent 推送
// （先 connecting，再 connected 或 error）。这样 UI 不会被 25 秒的握手卡住。
func (m *Manager) OpenPane(opts PaneOptions) (*Pane, error) {
	m.mu.Lock()
	// 先清理已关闭且没人引用的窗格，避免长时间运行后注册表被占满。
	m.pruneLocked()
	if len(m.panes) >= m.maxPanes {
		max := m.maxPanes
		m.mu.Unlock()
		return nil, &PaneLimitError{MaxPanes: max}
	}
	id := strings.TrimSpace(opts.ID)
	if id == "" {
		id = "pane_" + randomHex(4)
	}
	if _, exists := m.panes[id]; exists {
		m.mu.Unlock()
		return nil, fmt.Errorf("窗格 %s 已存在", id)
	}
	if opts.Policy.MaxAttempts == 0 && opts.Policy.BaseDelay == 0 && opts.Policy.MaxDelay == 0 {
		opts.Policy = m.policy
	}
	opts.Config = opts.Config.normalized()
	title := strings.TrimSpace(opts.Title)
	if title == "" {
		title = fmt.Sprintf("%s@%s", opts.Config.Username, opts.Config.Host)
	}
	opts.Title = title

	now := time.Now()
	pane := &Pane{
		id:        id,
		manager:   m,
		opts:      opts,
		status:    StatusConnecting,
		created:   now,
		lastSeen:  now,
		stop:      make(chan struct{}),
		shellDone: make(chan struct{}),
	}
	m.panes[id] = pane
	m.mu.Unlock()

	go pane.run()
	return pane, nil
}

// Get 按 id 取窗格，不存在返回 nil。
func (m *Manager) Get(id string) *Pane {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.panes[id]
}

// Count 返回当前注册的窗格数（含正在关闭的）。
func (m *Manager) Count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.panes)
}

// List 返回所有窗格的摘要。
func (m *Manager) List() []PaneInfo {
	m.mu.Lock()
	panes := make([]*Pane, 0, len(m.panes))
	for _, p := range m.panes {
		panes = append(panes, p)
	}
	m.mu.Unlock()

	infos := make([]PaneInfo, 0, len(panes))
	for _, p := range panes {
		infos = append(infos, p.Info())
	}
	return infos
}

// ClosePane 关闭指定窗格，返回是否存在。
func (m *Manager) ClosePane(id string) bool {
	pane := m.Get(id)
	if pane == nil {
		return false
	}
	_ = pane.Close()
	return true
}

// CloseAll 关闭所有窗格（程序退出时调用）。
func (m *Manager) CloseAll() {
	m.mu.Lock()
	panes := make([]*Pane, 0, len(m.panes))
	for _, p := range m.panes {
		panes = append(panes, p)
	}
	m.mu.Unlock()
	for _, p := range panes {
		_ = p.Close()
	}
}

// TotalBufferBytes 返回所有窗格回放缓冲占用的原始字节数。
// 界面上的"内存占用"读数用它，统计的是真实占用（不含 base64 膨胀）。
func (m *Manager) TotalBufferBytes() int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.totalBytesLocked()
}

// ReadPane 返回窗格最后 lines 行纯文本（去掉 ANSI 转义），用于让代理读取屏幕内容。
func (m *Manager) ReadPane(id string, lines int) (string, error) {
	pane := m.Get(id)
	if pane == nil {
		return "", errors.New("窗格不存在")
	}
	return pane.Read(lines), nil
}

// remove 从注册表移除窗格（由 Pane.Close 调用）。
func (m *Manager) remove(id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.panes, id)
}

// pruneLocked 移除已关闭的窗格。调用方需持有 m.mu。
func (m *Manager) pruneLocked() {
	for id, p := range m.panes {
		if p.isClosed() {
			p.releaseBuffer()
			delete(m.panes, id)
		}
	}
}

// totalBytesLocked 统计所有窗格的缓冲字节数。调用方需持有 m.mu（内部会拿 Pane.mu）。
func (m *Manager) totalBytesLocked() int64 {
	var total int64
	for _, p := range m.panes {
		total += p.bufferBytes()
	}
	return total
}

// noteAppended 记录新写入的字节，累计到阈值才触发一次全局淘汰。
//
// 每个窗格写缓冲后调一次。enforceTotal 本身是 O(窗格数) 的全表扫描，
// 逐块调用在高速输出时会吃掉大量 CPU（见 Manager.pendingBytes 的注释）。
func (m *Manager) noteAppended(n int) {
	m.mu.Lock()
	m.pendingBytes += int64(n)
	shouldRun := m.pendingBytes >= enforceThreshold
	if shouldRun {
		m.pendingBytes = 0
	}
	m.mu.Unlock()
	if shouldRun {
		m.enforceTotal()
	}
}

// enforceTotal 把全局缓冲压回上限：反复淘汰"最大窗格"里最旧的一块。
//
// 为什么挑最大的窗格而不是最久没动的：淘汰的目的是降内存，
// 从最大的开始删能最快把总额度压下来，删除块数最少。
// 每个窗格至少保留最新一块——丢掉正在显示的输出比多占点内存更糟。
func (m *Manager) enforceTotal() int {
	m.mu.Lock()
	defer m.mu.Unlock()

	panes := make([]*Pane, 0, len(m.panes))
	for _, p := range m.panes {
		panes = append(panes, p)
	}
	/*
	 * 先快照每个窗格的字节数，之后每轮淘汰只在这个快照上扣减。
	 *
	 * 原来每丢一块都要重新扫全部窗格调 bufferStat（各拿一次 Pane.mu），
	 * 32 个窗格 × 要丢 N 块就是 32N 次加锁 + 全表扫描。
	 * 快照之后每轮只做一次 O(窗格数) 的比较，不再碰 Pane.mu。
	 */
	type snap struct {
		pane   *Pane
		bytes  int64
		chunks int
	}
	snaps := make([]snap, 0, len(panes))
	total := int64(0)
	for _, p := range panes {
		b, n := p.bufferStat()
		snaps = append(snaps, snap{pane: p, bytes: b, chunks: n})
		total += b
	}
	dropped := 0
	// guard 防止极端情况下的死循环（例如字节数统计出错）。
	for guard := 0; total > m.maxTotal && guard < 100000; guard++ {
		best := -1
		for i := range snaps {
			if snaps[i].chunks <= 1 {
				continue // 只剩最新一块的窗格不再淘汰
			}
			if best < 0 || snaps[i].bytes > snaps[best].bytes {
				best = i
			}
		}
		if best < 0 {
			break
		}
		freed := snaps[best].pane.dropOldest()
		if freed == 0 {
			// 窗格实际已经没得丢了（快照与真实状态不一致），跳过它。
			snaps[best].chunks = 1
			continue
		}
		snaps[best].bytes -= freed
		snaps[best].chunks--
		total -= freed
		dropped++
	}
	return dropped
}

// disconnectReason 是 waitDisconnected 的结果，区分"会话结束"和"连接断开"。
//
// 为什么要区分：SSH 连接本身是复用的，一个 client 上可以反复开 session。
// 用户执行 exit 时只是 shell 结束、TCP 和加密通道都还在，
// 这时候只需要在同一条连接上开个新 shell，省掉 25 秒握手；
// 只有 TCP 真的断了才需要重新 Dial。
type disconnectReason int

const (
	// reasonConnClosed 表示底层 TCP/SSH 连接已断，必须重新 Dial。
	reasonConnClosed disconnectReason = iota
	// reasonShellExited 表示只是 shell 会话结束，连接仍然可用。
	reasonShellExited
	// reasonPaneClosed 表示窗格被关闭，直接退出。
	reasonPaneClosed
)

// run 是窗格的主循环：连接 → 等待断开 → 按需重连。
func (p *Pane) run() {
	attempt := 0
	// keepConn 为 true 表示可以复用现有连接、只重建 shell。
	keepConn := false
	for {
		if p.isClosed() {
			return
		}
		/*
		 * 只在连接真的断了（或第一次进循环）时释放并重连。
		 *
		 * 上一轮的连接可能只是"半死"（TCP 还在但会话已结束）——
		 * 那种情况走下面的 reuseShell，不用付 25 秒握手成本。
		 */
		if !keepConn {
			p.releaseConn()
			p.emitEvent(PaneEvent{Type: EventStatus, PaneID: p.id, State: StatusConnecting})
			if err := p.connectOnce(); err != nil {
				msg := MapError(err)
				p.setError(msg)
				p.emitEvent(PaneEvent{Type: EventError, PaneID: p.id, Message: msg})
				p.emitEvent(PaneEvent{Type: EventStatus, PaneID: p.id, State: StatusError, Message: msg})
				if !p.canReconnect(attempt) {
					return
				}
				if !p.waitRetry(attempt) {
					return
				}
				attempt++
				continue
			}
		} else {
			// 复用已有连接：只开新 shell。
			p.emitEvent(PaneEvent{Type: EventStatus, PaneID: p.id, State: StatusConnecting,
				Message: "会话已结束，正在重开会话"})
			if err := p.reuseShell(); err != nil {
				// 复用失败说明连接其实已经不可用，下一轮完整重连。
				keepConn = false
				if !p.canReconnect(attempt) {
					p.releaseConn()
					p.finish(MapError(err))
					return
				}
				if !p.waitRetry(attempt) {
					return
				}
				attempt++
				continue
			}
		}
		keepConn = false
		attempt = 0

		// 连接/会话就绪：等它断开。
		reason, kind := p.waitDisconnected()
		if p.isClosed() || kind == reasonPaneClosed {
			return
		}
		if !p.canReconnect(attempt) {
			p.releaseConn()
			p.finish(reason)
			return
		}
		// 只是会话结束且连接还活着 → 下一轮复用连接，省掉握手。
		if kind == reasonShellExited {
			keepConn = true
		}
		if !p.waitRetry(attempt) {
			return
		}
		attempt++
	}
}

// releaseConn 关闭并清空当前连接（幂等，调用方不应持有 p.mu）。
func (p *Pane) releaseConn() {
	p.mu.Lock()
	shell := p.shell
	client := p.client
	p.shell = nil
	p.client = nil
	/*
	 * 重连前重置 shellDone，否则新一轮连接会因为
	 * 上一轮已经关闭的 channel 而立即判定"已断开"。
	 */
	p.shellDone = make(chan struct{})
	p.shellOnce = sync.Once{}
	p.mu.Unlock()
	if shell != nil {
		_ = shell.Close()
	}
	if client != nil {
		_ = client.Close()
	}
}

// connectOnce 建立连接并打开 shell，成功返回 nil。
func (p *Pane) connectOnce() error {
	cfg := p.opts.Config
	// 主机密钥事件转发给前端，和 Electron 版一样用 hostkey 消息提示。
	opts := DialOptions{
		KnownHosts: p.manager.knownHosts,
		OnHostKey: func(ev HostKeyEvent) {
			e := ev
			p.emitEvent(PaneEvent{Type: EventHostKey, PaneID: p.id, HostKey: &e})
		},
	}
	client, err := Dial(contextBackground(), cfg, opts)
	if err != nil {
		return err
	}
	shell, err := client.OpenShell()
	if err != nil {
		_ = client.Close()
		return err
	}

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		_ = shell.Close()
		_ = client.Close()
		return errPaneClosed
	}
	p.client = client
	p.shell = shell
	p.status = StatusConnected
	p.errMsg = ""
	p.mu.Unlock()

	p.emitEvent(PaneEvent{Type: EventStatus, PaneID: p.id, State: StatusConnected})

	if p.opts.Logging {
		_ = p.SetLogging(true)
	}
	// startCommand 是保活会话的启动命令（tmux attach 之类），
	// 连接成功就注入，和前端 sendStartCommand 的时机一致。
	if cmd := strings.TrimSpace(cfg.StartCommand); cmd != "" {
		_, _ = shell.Write([]byte(cmd + "\r"))
	}

	go p.readLoop(shell)
	return nil
}

/*
 * reuseShell 在已有连接上重开一个 PTY 会话。
 *
 * 用户执行 exit 之后，TCP 和加密通道都还活着，只是 shell 进程没了。
 * 这种时候重新 Dial 要付完整的 25 秒握手成本（网络差时更久），
 * 而实际上只需要在同一条连接上 NewSession + RequestPty + Shell。
 *
 * 返回错误表示连接已经不可用，调用方应改为完整重连。
 */
func (p *Pane) reuseShell() error {
	p.mu.Lock()
	client := p.client
	cfg := p.opts.Config
	p.mu.Unlock()
	if client == nil {
		return errors.New("连接已释放")
	}

	shell, err := client.OpenShell()
	if err != nil {
		return err
	}

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		_ = shell.Close()
		return errPaneClosed
	}
	// 重开 shell 后必须换一个新的 shellDone，否则上一轮已关闭的 channel
	// 会让 waitDisconnected 立刻返回。
	p.shell = shell
	p.shellDone = make(chan struct{})
	p.shellOnce = sync.Once{}
	p.status = StatusConnected
	p.errMsg = ""
	p.mu.Unlock()

	p.emitEvent(PaneEvent{Type: EventStatus, PaneID: p.id, State: StatusConnected})

	// startCommand 同样要重新注入（重开的是全新 shell，上一次的已经退出）。
	if cmd := strings.TrimSpace(cfg.StartCommand); cmd != "" {
		_, _ = shell.Write([]byte(cmd + "\r"))
	}

	go p.readLoop(shell)
	return nil
}

// errPaneClosed 表示窗格在连接过程中被关闭。
var errPaneClosed = errors.New("窗格已关闭")

/*
 * coalesceWindow 是终端输出的合并窗口。
 *
 * 远端把输出拆成 TCP 段送过来，readLoop 每收到一段就 appendOutput 一次，
 * 每次都做 base64 + EventsEmit（跨 WebView2 边界的 JSON 序列化）。
 * `cat 大文件` 这种场景下 32 KB 一块，每秒几百次事件，IPC 成了瓶颈。
 *
 * 攒 8ms 再一起发：终端显示 60 fps 已经足够，而 IPC 次数降到 1/10 量级。
 * 取 8ms 而不是 16ms，是因为按键回显也要走这条路，
 * 超过 10ms 用户就能感觉到"敲键有延迟"。
 */
const coalesceWindow = 8 * time.Millisecond

// shellReader 是 readLoop 需要的读接口。
// 用接口而不是直接收 *Shell，是为了让测试能塞假的实现验证合并逻辑。
type shellReader interface {
	Read(p []byte) (int, error)
}

// readLoop 持续读取终端输出，写缓冲、写日志并推给前端。
func (p *Pane) readLoop(shell shellReader) {
	/*
	 * 读和合并拆成两个 goroutine：shell.Read 是阻塞的，
	 * 如果在同一个循环里用 default 分支检查定时器，
	 * 一旦远端安静下来就会卡在 Read 里，攒着的输出永远发不出去。
	 */
	chunks := make(chan []byte, 64)
	readErr := make(chan error, 1)
	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, err := shell.Read(buf)
			if n > 0 {
				// 必须复制：buf 会被下一次 Read 覆盖。
				c := make([]byte, n)
				copy(c, buf[:n])
				chunks <- c
			}
			if err != nil {
				readErr <- err
				return
			}
		}
	}()

	var pending []byte
	var timerC <-chan time.Time

	flush := func() {
		if len(pending) == 0 {
			return
		}
		p.appendOutput(pending)
		pending = pending[:0]
	}

	for {
		select {
		case c := <-chunks:
			pending = append(pending, c...)
			if timerC == nil {
				timerC = time.After(coalesceWindow)
			}
		case <-timerC:
			flush()
			timerC = nil
		case err := <-readErr:
			/*
			 * shell 结束时 chunks 里可能还有没消费的块
			 * （select 是随机选就绪分支的），必须先把它们排空再 flush，
			 * 否则尾部数据会丢。
			 */
			for {
				select {
				case c := <-chunks:
					pending = append(pending, c...)
					continue
				default:
				}
				break
			}
			// 先把攒着的输出发出去，再通知断开。
			flush()
			/*
			 * 通知 waitDisconnected 可以返回了 —— 否则它会一直
			 * 卡在 client.Wait()（那条只在 TCP 断开时才返回）。
			 */
			p.mu.Lock()
			done := p.shellDone
			once := &p.shellOnce
			p.mu.Unlock()
			once.Do(func() { close(done) })
			_ = err
			return
		}
	}
}

// appendOutput 追加一段输出：写缓冲 → 按需转 base64 推给前端 → 写日志。
func (p *Pane) appendOutput(chunk []byte) {
	if len(chunk) == 0 {
		return
	}
	data := make([]byte, len(chunk))
	copy(data, chunk) // 原始字节入缓冲，见文件头注释

	p.mu.Lock()
	if p.closed || p.status != StatusConnected {
		p.mu.Unlock()
		return
	}
	p.seq++
	p.buffer = append(p.buffer, bufferChunk{seq: p.seq, data: data})
	p.bytes += int64(len(data))
	p.trimLocked(MaxBufferBytes)
	p.lastSeen = time.Now()
	seq := p.seq
	logFile := p.logFile
	onData := p.opts.OnData
	p.mu.Unlock()

	// 锁外做 base64：编码 32 KB 数据要花时间，不该占着窗格锁。
	if onData != nil {
		onData(PaneData{PaneID: p.id, Seq: seq, Data: data})
	}
	if logFile != nil {
		/*
		 * 日志写盘不能阻塞 appendOutput：慢盘（HDD、网络盘）上
		 * 一次 Write 可能要几毫秒到几十毫秒，期间整个读取链路都被卡住。
		 * 这里改成非阻塞投递，满了就丢——日志是辅助功能，
		 * 丢几行远好于卡住终端。
		 */
		select {
		case p.logCh <- data:
		default:
			// 缓冲区满：丢弃这一块，避免拖慢终端
		}
	}
	// 累计到阈值才做全表淘汰，避免每块都扫一遍所有窗格。
	// manager 为 nil 时跳过：单元测试里会直接构造 Pane 而不建 Manager。
	if p.manager != nil {
		p.manager.noteAppended(len(data))
	}
}

// trimLocked 把单窗格缓冲压回 maxBytes，丢弃最旧的块。
// 至少保留最新一块：丢掉正在显示的输出比暂时超一点额度更糟。
//
// 用 copy + 重新切片而不是 p.buffer[1:]：后者只是把切片头往前挪，
// 底层数组永远不缩容，容量会一直停在历史峰值。曾经冲到 10 MB
// （重连/回放时）的窗格会一直挂着那 10 MB。
func (p *Pane) trimLocked(maxBytes int64) int {
	if p.bytes <= maxBytes || len(p.buffer) <= 1 {
		return 0
	}
	// 先算要丢几块，再一次性搬移，避免逐块 copy。
	drop, bytes := 0, p.bytes
	for bytes > maxBytes && drop < len(p.buffer)-1 {
		bytes -= int64(len(p.buffer[drop].data))
		drop++
	}
	if drop == 0 {
		return 0
	}
	for i := 0; i < drop; i++ {
		p.buffer[i] = bufferChunk{}
	}
	// 把剩余块搬到数组开头。注意 p.buffer[:n] 不改变 cap，
	// Go 的切片缩长度不缩容量，要真正缩容必须新建数组。
	n := copy(p.buffer, p.buffer[drop:])
	if n < cap(p.buffer) {
		shrunk := make([]bufferChunk, n)
		copy(shrunk, p.buffer[:n])
		p.buffer = shrunk
	} else {
		p.buffer = p.buffer[:n]
	}
	p.bytes = bytes
	if p.bytes < 0 {
		p.bytes = 0
	}
	return drop
}

// dropOldest 丢弃最旧的一块并返回释放的字节数。
func (p *Pane) dropOldest() int64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.buffer) <= 1 {
		return 0
	}
	size := int64(len(p.buffer[0].data))
	p.buffer[0] = bufferChunk{}
	n := copy(p.buffer, p.buffer[1:])
	p.buffer[n] = bufferChunk{}
	p.buffer = p.buffer[:n]
	p.bytes -= size
	if p.bytes < 0 {
		p.bytes = 0
	}
	return size
}

// bufferStat 返回 (字节数, 块数)。
func (p *Pane) bufferStat() (int64, int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.bytes, len(p.buffer)
}

// bufferBytes 返回缓冲占用的原始字节数。
func (p *Pane) bufferBytes() int64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.bytes
}

// releaseBuffer 释放回放缓冲（窗格被移除时调用，及时把内存还给系统）。
func (p *Pane) releaseBuffer() {
	p.mu.Lock()
	p.buffer = nil
	p.bytes = 0
	p.mu.Unlock()
}

// waitDisconnected 阻塞到连接断开，返回给用户看的原因。
func (p *Pane) waitDisconnected() (string, disconnectReason) {
	p.mu.Lock()
	client := p.client
	shellDone := p.shellDone
	p.mu.Unlock()
	if client == nil {
		return "连接已断开", reasonConnClosed
	}

	/*
	 * 两种断开方式都要处理：
	 *   1. TCP 断开（网络问题）→ client.Wait() 返回
	 *   2. shell 退出（用户 exit）→ readLoop 关闭 shellDone
	 *
	 * 之前只等第 1 种，导致 exit 之后窗格状态永远停在 connected。
	 * 现在还要区分这两种：会话结束可以复用连接，连接断开必须重拨。
	 */
	connDone := make(chan struct{})
	go func() {
		_ = client.Wait()
		close(connDone)
	}()

	select {
	case <-connDone:
		return "连接已断开", reasonConnClosed
	case <-shellDone:
		// shell 退出，但连接可能还在 —— 交给 run 决定是复用还是重拨。
		return "会话已结束", reasonShellExited
	case <-p.stop:
		return "窗格已关闭", reasonPaneClosed
	}
}

// canReconnect 判断是否还要重试。
func (p *Pane) canReconnect(attempt int) bool {
	if p.isClosed() || !p.opts.Reconnect {
		return false
	}
	return attempt < p.opts.Policy.maxAttempts()
}

// waitRetry 等待退避时间；窗格被关闭时返回 false。
func (p *Pane) waitRetry(attempt int) bool {
	delay := p.opts.Policy.Delay(attempt)
	p.emitEvent(PaneEvent{
		Type:    EventStatus,
		PaneID:  p.id,
		State:   StatusConnecting,
		Message: fmt.Sprintf("连接断开，%d 秒后自动重连（第 %d 次）", int(delay.Seconds()), attempt+1),
	})
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-p.stop:
		return false
	case <-timer.C:
		return true
	}
}

// finish 结束窗格（不再重连时）。
func (p *Pane) finish(reason string) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.status = StatusClosed
	p.mu.Unlock()
	p.emitEvent(PaneEvent{Type: EventClosed, PaneID: p.id, Reason: reason})
}

// setError 记录错误状态。
func (p *Pane) setError(msg string) {
	p.mu.Lock()
	p.status = StatusError
	p.errMsg = msg
	p.mu.Unlock()
}

// isClosed 报告窗格是否已关闭。
func (p *Pane) isClosed() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.closed
}

// ID 返回窗格 id。
func (p *Pane) ID() string { return p.id }

// Title 返回窗格标题。
func (p *Pane) Title() string { return p.opts.Title }

// Status 返回当前状态。
func (p *Pane) Status() PaneStatus {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.status
}

// Info 返回窗格摘要。
func (p *Pane) Info() PaneInfo {
	p.mu.Lock()
	defer p.mu.Unlock()
	return PaneInfo{
		PaneID:       p.id,
		Title:        p.opts.Title,
		Host:         p.opts.Config.Host,
		Port:         p.opts.Config.Port,
		Username:     p.opts.Config.Username,
		Status:       p.status,
		CreatedAt:    p.created.UnixMilli(),
		LastActivity: p.lastSeen.UnixMilli(),
		Error:        p.errMsg,
		LogPath:      p.logPath,
		BufferBytes:  p.bytes,
		Seq:          p.seq,
	}
}

// Write 把用户输入写进远程终端。
func (p *Pane) Write(data []byte) error {
	p.mu.Lock()
	shell := p.shell
	p.mu.Unlock()
	if shell == nil {
		return errors.New("窗格尚未连接")
	}
	if _, err := shell.Write(data); err != nil {
		return &ConnectError{Message: MapError(err), Err: err}
	}
	return nil
}

/*
 * Exec 复用窗格的 SSH 连接执行一条非交互命令。
 *
 * 用途：上传文件时用独立 session 写盘，而不是往 PTY 里灌 heredoc。
 * 往 PTY 写数据会被远端 shell 回显，屏幕上就是满屏 base64 乱码；
 * 独立 session 不分配 PTY，没有行规程，屏幕上干干净净。
 *
 * 复用同一条连接（而不是新开一条 SSH）的好处是省掉一次握手，
 * 也保证"窗格连的是哪台机器，文件就写到哪台机器"。
 */
func (p *Pane) Exec(ctx context.Context, cmd string, stdin io.Reader) (*ExecResult, error) {
	p.mu.Lock()
	client := p.client
	p.mu.Unlock()
	if client == nil {
		return nil, errors.New("窗格尚未连接")
	}
	return client.Exec(ctx, cmd, stdin)
}

/*
 * SFTP 在窗格的连接上开一个 SFTP 子系统。
 *
 * 为什么值得单独加这个方法：Exec + `cat > file` 是单条 SSH channel 单流传输，
 * 受 SSH 窗口（默认 2 MB）限制，Windows → Linux 传大文件时吞吐远低于 SFTP。
 * SFTP 能协商更大的窗口和并发请求，实测同一条链路吞吐能高 5~10 倍。
 *
 * 复用已有连接：不重新握手，也保证文件和终端在同一台机器上。
 * 调用方负责 Close 返回的 client（它不持有连接本身，关它不影响窗格）。
 */
func (p *Pane) SFTP() (*sftp.Client, error) {
	p.mu.Lock()
	client := p.client
	p.mu.Unlock()
	if client == nil {
		return nil, errors.New("窗格尚未连接")
	}
	conn := client.Conn()
	if conn == nil {
		return nil, errors.New("窗格尚未连接")
	}
	return sftp.NewClient(conn)
}

// Resize 调整终端大小（cols, rows 会被 clamp 到安全范围）。
func (p *Pane) Resize(cols, rows int) error {
	cols = clampInt(cols, 20, 500, 80)
	rows = clampInt(rows, 2, 300, 24)
	p.mu.Lock()
	shell := p.shell
	p.mu.Unlock()
	if shell == nil {
		return errors.New("窗格尚未连接")
	}
	return shell.Resize(cols, rows)
}

// Signal 向远程会话发信号（"INT" / "TERM" / "KILL" 等）。
func (p *Pane) Signal(sig string) error {
	p.mu.Lock()
	shell := p.shell
	p.mu.Unlock()
	if shell == nil {
		return errors.New("窗格尚未连接")
	}
	return shell.Signal(strings.ToUpper(strings.TrimSpace(sig)))
}

// SetLogging 开/关会话日志，返回日志文件路径。
//
// 文件名规则与 Electron 版一致：<host>_<port>_<ISO 时间戳>.log，
// 放在数据目录的 logs/ 下，这样两版写出的日志能放在同一个地方。
func (p *Pane) SetLogging(enabled bool) error {
	p.mu.Lock()
	if !enabled {
		file := p.logFile
		ch := p.logCh
		p.logFile = nil
		p.logPath = ""
		p.logCh = nil
		p.mu.Unlock()
		/*
		 * 先关 channel 让写盘 goroutine 退出并 flush，
		 * 再关文件。顺序反了的话 goroutine 可能往已关闭的 fd 写。
		 */
		if ch != nil {
			close(ch)
		}
		if file != nil {
			_ = file.Close()
		}
		p.emitEvent(PaneEvent{Type: EventLog, PaneID: p.id, LogEnabled: false})
		return nil
	}
	if p.logFile != nil {
		path := p.logPath
		p.mu.Unlock()
		p.emitEvent(PaneEvent{Type: EventLog, PaneID: p.id, LogEnabled: true, LogPath: path})
		return nil
	}
	host := p.opts.Config.Host
	port := p.opts.Config.Port
	p.mu.Unlock()

	dir := filepath.Join(DefaultDataDir(), "logs")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("创建日志目录失败: %w", err)
	}
	safeHost := sanitizeHost(host)
	stamp := strings.NewReplacer(":", "-", ".", "-").Replace(time.Now().UTC().Format("2006-01-02T15:04:05.000Z"))
	path := filepath.Join(dir, fmt.Sprintf("%s_%d_%s.log", safeHost, port, stamp))
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return fmt.Errorf("打开日志文件失败: %w", err)
	}

	ch := make(chan []byte, 256)
	// 写盘 goroutine：channel 关闭时退出，退出前把剩余数据写完。
	go func() {
		for data := range ch {
			if _, err := file.Write(data); err != nil {
				return
			}
		}
	}()

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		close(ch)
		_ = file.Close()
		return errPaneClosed
	}
	p.logFile = file
	p.logPath = path
	p.logCh = ch
	p.mu.Unlock()
	p.emitEvent(PaneEvent{Type: EventLog, PaneID: p.id, LogEnabled: true, LogPath: path})
	return nil
}

// Close 关闭窗格：断开连接、释放缓冲、停掉重连定时器。
func (p *Pane) Close() error {
	return p.closeWithReason("窗格已关闭")
}

// closeWithReason 关闭窗格并告知前端原因。
func (p *Pane) closeWithReason(reason string) error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	p.status = StatusClosed
	shell := p.shell
	client := p.client
	file := p.logFile
	ch := p.logCh
	p.shell = nil
	p.client = nil
	p.logFile = nil
	p.logCh = nil
	p.mu.Unlock()

	p.stopOnce.Do(func() { close(p.stop) })
	if shell != nil {
		_ = shell.Close()
	}
	if client != nil {
		_ = client.Close()
	}
	// 先关 channel 让写盘 goroutine 退出并 flush，再关文件。
	if ch != nil {
		close(ch)
	}
	if file != nil {
		_ = file.Close()
	}
	p.emitEvent(PaneEvent{Type: EventClosed, PaneID: p.id, Reason: reason})
	p.manager.remove(p.id)
	return nil
}

// Read 返回最后 lines 行纯文本（去掉 ANSI 转义）。
//
// 只从缓冲尾部取数据：一个 1 MB 缓冲对应几十万行，
// 而调用方最多要 2000 行。原来把整个缓冲拼起来再跑正则，
// 光是 string 转换和正则扫描就要几十毫秒，而这个方法被
// 代理读屏幕 / 前端刷新时频繁调用。
//
// 取多少字节：按每行 200 字节估算，再留 4 倍余量给长行和转义序列。
// 拼完再按行切，多切掉的行最后会被 rows 截断，不影响结果。
func (p *Pane) Read(lines int) string {
	n := clampInt(lines, 1, 2000, 80)
	budget := n * 200 * 4
	if budget < 64*1024 {
		budget = 64 * 1024
	}

	p.mu.Lock()
	// 从最新一块往前累加，凑够 budget 就停。
	var chunks [][]byte
	total := 0
	for i := len(p.buffer) - 1; i >= 0 && total < budget; i-- {
		c := p.buffer[i].data
		chunks = append(chunks, c)
		total += len(c)
	}
	// chunks 是从新到旧，反转成从旧到新，保证拼接顺序正确。
	for i, j := 0, len(chunks)-1; i < j; i, j = i+1, j-1 {
		chunks[i], chunks[j] = chunks[j], chunks[i]
	}
	joined := make([]byte, 0, total)
	for _, c := range chunks {
		joined = append(joined, c...)
	}
	p.mu.Unlock()

	// 截断可能落在多字节字符中间，先回退到 UTF-8 边界再转字符串。
	joined = trimToUTF8Start(joined)

	/*
	 * 只切需要的尾部行，不 Split 整个缓冲。
	 *
	 * 64 KB 的缓冲 strings.Split 会切出几千个字符串再丢掉大半，
	 * 白白分配几千个对象。从尾部往前数 n 个换行符定位起点即可。
	 *
	 * 注意必须先 stripAnsi 再切行：转义序列会打乱行数估算，
	 * 且 ReadPaneHistory 的输出是给代理读的，必须是纯文本。
	 */
	plain := strings.ReplaceAll(stripAnsi(string(joined)), "\r\n", "\n")
	/*
	 * 要取最后 n 行，需要找到倒数第 n 个换行符之前的那个换行符。
	 * 从末尾往前数 n 个换行符后，start 停在第 n 个上；
	 * 跳过一个才能让剩下的正好是 n 行（末行结尾可能没有换行符）。
	 */
	start := len(plain)
	for i := 0; i <= n && start > 0; i++ {
		idx := strings.LastIndexByte(plain[:start], '\n')
		if idx < 0 {
			start = 0
			break
		}
		start = idx
	}
	if start < len(plain) && plain[start] == '\n' {
		start++
	}
	return plain[start:]
}

// trimToUTF8Start 去掉开头不完整的 UTF-8 序列（最多 3 个字节）。
// 从缓冲中间截断时首字节可能是续字节，直接转字符串会出现替换字符。
func trimToUTF8Start(b []byte) []byte {
	for i := 0; i < len(b) && i < 4; i++ {
		if b[i]&0xC0 != 0x80 {
			return b[i:]
		}
	}
	return b
}

// Replay 把缓冲里的历史按块回调给前端（replay=true）。
// 回调前先复制一份切片，避免持有锁调用外部代码。
func (p *Pane) Replay(onData func(PaneData)) {
	if onData == nil {
		return
	}
	p.mu.Lock()
	chunks := make([]bufferChunk, len(p.buffer))
	copy(chunks, p.buffer)
	p.mu.Unlock()
	for _, c := range chunks {
		onData(PaneData{PaneID: p.id, Seq: c.seq, Data: c.data, Replay: true})
	}
}

// emitEvent 安全地推送事件（回调可能为空）。
func (p *Pane) emitEvent(ev PaneEvent) {
	if p.opts.OnEvent == nil {
		return
	}
	p.opts.OnEvent(ev)
}

// ansiRe 匹配常见 ANSI 转义序列（CSI、OSC、字符集切换），用于给代理输出纯文本。
var ansiRe = regexp.MustCompile("\x1b\\[[0-?]*[ -/]*[@-~]|\x1b\\][^\x07]*\x07|\x1b[()][A-Z0-9]")

// stripAnsi 去掉 ANSI 转义序列，和 Electron 版 stripAnsi 等价。
func stripAnsi(text string) string {
	return ansiRe.ReplaceAllString(text, "")
}

// sanitizeHost 把主机名里不适合出现在文件名中的字符替换掉。
func sanitizeHost(host string) string {
	if host == "" {
		return "session"
	}
	var b strings.Builder
	for _, r := range host {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9',
			r == '.', r == '_', r == '-':
			b.WriteRune(r)
		default:
			b.WriteRune('_')
		}
	}
	return b.String()
}

// randomHex 生成 n 字节随机数的十六进制串（窗格 id 后缀）。
func randomHex(n int) string {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		// crypto/rand 失败极罕见；退化成时间戳，至少保证 id 不重复。
		return fmt.Sprintf("%08x", time.Now().UnixNano()&0xffffffff)
	}
	return hex.EncodeToString(buf)
}

// contextBackground 返回一个永不过期的 context。
// 单独包一层是为了让 pane.go 不必 import context，保持依赖清爽。
func contextBackground() context.Context {
	return context.Background()
}
