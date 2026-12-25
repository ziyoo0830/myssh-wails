// Package ssh 是 MySSH 的 SSH 连接核心（从 Electron 版的 server/ssh.js、
// server/ssh-auth.js、server/pane-manager.js 迁移而来）。
//
// 三个文件的分工：
//   - client.go：连接管理、主机密钥 TOFU、超时、保活、错误消息映射；
//   - auth.go：认证方式（密码 / 公钥 / 键盘交互 / SSH Agent）；
//   - pane.go：窗格（PTY 会话）、回放缓冲、日志、事件推送。
//
// 设计原则：和 Electron 版保持"行为一致"而不只是"功能一致"——
// 超时数值、重连次数、错误文案都照抄原版，这样两个版本可以共用前端和文档，
// 用户在两版之间切换时不会觉得是另一个软件。
package ssh

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	xssh "golang.org/x/crypto/ssh"
)

// 与 Electron 版对齐的连接参数。
//
// 这几个数字不是随手挑的：readyTimeout/keepalive 直接来自原版 ssh2 的
// connOpts。调小会让弱网（尤其是跳板机后面的机器）频繁握手失败，
// 调大则会让"服务器已经挂了"这种情况迟迟不报错。
const (
	// ReadyTimeout 是 TCP 建连 + SSH 握手的总超时，对应 ssh2 的 readyTimeout: 25000。
	ReadyTimeout = 25 * time.Second
	// KeepAliveInterval 是保活探测间隔，对应 keepaliveInterval: 15000。
	//
	// 从 15s 放宽到 30s：SSH 服务端默认 ClientAliveInterval 通常是 60s，
	// 30s 一次足以在 NAT 超时前保活，而 4 个窗格就是每分钟少发 8 个请求。
	// 断线检测的最坏延迟从 60s（15s×4）变成 120s，对终端应用可以接受。
	KeepAliveInterval = 30 * time.Second
	// KeepAliveCountMax 是连续保活失败多少次后判定连接已死，对应 keepaliveCountMax: 4。
	KeepAliveCountMax = 4

	// DefaultTerm 与前端 xterm.js 的 TERM 一致。
	DefaultTerm = "xterm-256color"
	// DefaultPort 是没填端口时的默认值。
	DefaultPort = 22
	// DefaultCols / DefaultRows 是打开 shell 时的默认终端尺寸。
	DefaultCols = 100
	DefaultRows = 30

	// ClientVersion 是本端上报的 SSH 版本串。带上 MySSH 前缀便于在
	// 服务器 auth.log 里区分是桌面端还是别的 ssh 客户端连上来的。
	ClientVersion = "SSH-2.0-MySSH_1.0"
)

// AuthConfig 描述一种认证方式的配置，字段与 store.Auth / sessions.json 一一对应。
// 之所以不直接 import internal/store：SSH 核心应当能独立编译和复用
// （例如以后做 CLI 或者测试工具），只在 app 层做一次字段映射即可。
type AuthConfig struct {
	// Method 取值：password / publickey / keyboard-interactive / agent / auto。
	Method string
	// Password 是密码，也用于 keyboard-interactive 的所有提问。
	Password string
	// KeyPath 是私钥文件路径（publickey 方式）。
	KeyPath string
	// PrivateKey 是直接粘贴的私钥内容，优先于 KeyPath。
	PrivateKey string
	// Passphrase 是私钥口令，仅在私钥被加密时需要。
	Passphrase string
}

// HostKeyEvent 描述一次主机密钥校验的结果，字段与前端 handleHostKey 对应。
type HostKeyEvent struct {
	// Action 取值：added（首次记录）/ changed（用户确认后更新）/ mismatch（密钥变了）。
	Action string `json:"action"`
	// ID 是 "host:port"。
	ID string `json:"id"`
	// Fingerprint 是 SHA256:base64 形式的指纹。
	Fingerprint string `json:"fingerprint"`
	// KeyType 是密钥算法名，例如 ssh-ed25519。
	KeyType string `json:"keyType"`
	// Known 是记录里的旧指纹，仅在 mismatch 时有值。
	Known string `json:"known,omitempty"`
}

// KnownHost 是 known_hosts.json 里一条记录的形态。
// AddedAt 用毫秒时间戳，和 Electron 的 Date.now() 保持一致，方便两版共用文件。
type KnownHost struct {
	Fingerprint string `json:"fingerprint"`
	KeyType     string `json:"keyType"`
	AddedAt     int64  `json:"addedAt"`
}

// HostKeyStore 是主机密钥的持久化接口。
// 抽象出来是为了让 SSH 核心不依赖 internal/store，也方便以后换成系统 known_hosts。
type HostKeyStore interface {
	// Lookup 按 "host:port" 查记录，第二个返回值表示是否存在。
	Lookup(id string) (KnownHost, bool)
	// Save 写入/覆盖一条记录。
	Save(id string, host KnownHost) error
}

// FileKnownHosts 是 HostKeyStore 的 JSON 文件实现。
// 文件格式与 Electron 的 store.js 完全一致：
//
//	{ "version": 1, "hosts": { "host:port": { "fingerprint": "...", "keyType": "...", "addedAt": 0 } } }
//
// 这样 Wails 版和 Electron 版可以共用一个 known_hosts.json，用户不用重新信任一遍主机。
type FileKnownHosts struct {
	path string
	mu   sync.Mutex
}

// knownHostsFile 是磁盘上的 JSON 结构。
type knownHostsFile struct {
	Version int                  `json:"version"`
	Hosts   map[string]KnownHost `json:"hosts"`
}

// NewFileKnownHosts 创建一个基于 JSON 文件的主机密钥存储。
func NewFileKnownHosts(path string) *FileKnownHosts {
	return &FileKnownHosts{path: path}
}

// DefaultDataDir 返回默认数据目录，规则与 Electron 版 store.js 一致：
// 优先 MYSSH_DATA_DIR，否则 Windows 上是 %APPDATA%\MySSH\data。
// 正式代码应优先传入 store.DataDir() 解析出的目录，这里只是保底。
func DefaultDataDir() string {
	if dir := strings.TrimSpace(os.Getenv("MYSSH_DATA_DIR")); dir != "" {
		if abs, err := filepath.Abs(dir); err == nil {
			return abs
		}
		return filepath.Clean(dir)
	}
	if runtime.GOOS == "windows" {
		if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
			return filepath.Join(appData, "MySSH", "data")
		}
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, "AppData", "Roaming", "MySSH", "data")
		}
	}
	if home, err := os.UserHomeDir(); err == nil {
		return filepath.Join(home, ".config", "myssh", "data")
	}
	return "data"
}

// DefaultKnownHostsPath 返回 known_hosts.json 的默认路径。
func DefaultKnownHostsPath() string {
	return filepath.Join(DefaultDataDir(), "known_hosts.json")
}

// load 读取文件；文件不存在或 JSON 坏了都返回空表，绝不因为读失败就拒绝连接。
func (f *FileKnownHosts) load() knownHostsFile {
	data := knownHostsFile{Version: 1, Hosts: map[string]KnownHost{}}
	raw, err := os.ReadFile(f.path)
	if err != nil {
		return data
	}
	var parsed knownHostsFile
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return data
	}
	if parsed.Hosts != nil {
		data.Hosts = parsed.Hosts
	}
	if parsed.Version != 0 {
		data.Version = parsed.Version
	}
	return data
}

// Lookup 实现 HostKeyStore。
func (f *FileKnownHosts) Lookup(id string) (KnownHost, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	host, ok := f.load().Hosts[id]
	return host, ok
}

// Save 实现 HostKeyStore：先写临时文件再 rename，
// 和 Electron 版一样保证 known_hosts.json 不会出现半截内容。
func (f *FileKnownHosts) Save(id string, host KnownHost) error {
	f.mu.Lock()
	defer f.mu.Unlock()

	data := f.load()
	data.Hosts[id] = host
	return f.write(data)
}

// List 返回全部记录（"host:port" → 记录），供主机密钥管理器展示。
func (f *FileKnownHosts) List() map[string]KnownHost {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.load().Hosts
}

// Delete 删掉一条记录；记录不存在也算成功（幂等），方便重复点击。
func (f *FileKnownHosts) Delete(id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()

	data := f.load()
	if _, ok := data.Hosts[id]; !ok {
		return nil
	}
	delete(data.Hosts, id)
	return f.write(data)
}

// write 把整张表原子写回磁盘（调用方需已持锁）。
func (f *FileKnownHosts) write(data knownHostsFile) error {
	payload, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		return err
	}
	if dir := filepath.Dir(f.path); dir != "" {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}
	tmp := fmt.Sprintf("%s.%d.tmp", f.path, os.Getpid())
	if err := os.WriteFile(tmp, payload, 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, f.path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// HostKeyMismatchError 表示主机密钥和记录不一致。
// 单独定义成类型，是为了让上层（窗格、错误映射）能原样把这段中文提示交给用户，
// 而不是被 MapError 吞成一句"连接失败"。
type HostKeyMismatchError struct {
	ID          string
	Known       string
	Fingerprint string
	KeyType     string
}

// Error 实现 error，文案与 Electron 版 verifyHostKey 完全一致。
func (e *HostKeyMismatchError) Error() string {
	return fmt.Sprintf(
		"主机密钥已变更（%s），新指纹 %s。若确认服务器已更换密钥，请勾选 \"接受新的主机密钥\" 后重试。",
		e.ID, e.Fingerprint,
	)
}

// ConnectError 把"给用户看的消息"和"给日志看的原始错误"分开。
// 前端只需要 Message（已经是中文），排查问题时仍然能 Unwrap 到原始错误。
type ConnectError struct {
	// Message 是面向用户的中文提示。
	Message string
	// Err 是底层原始错误，可能为 nil。
	Err error
}

// Error 实现 error。
func (e *ConnectError) Error() string { return e.Message }

// Unwrap 让 errors.Is / errors.As 能拿到原始错误。
func (e *ConnectError) Unwrap() error { return e.Err }

// Config 是一次 SSH 连接需要的全部参数。
type Config struct {
	Host     string
	Port     int
	Username string
	Auth     AuthConfig

	// AcceptNewHostKey 为 true 时，即使记录里的指纹对不上也接受新密钥并覆盖记录。
	AcceptNewHostKey bool

	// Term / Cols / Rows 是 PTY 参数，会被 clamp 到安全范围。
	Term string
	Cols int
	Rows int

	// StartCommand 是连接成功后自动执行的命令（例如 tmux attach），
	// 对应 Electron 版会话配置里的 startCommand。
	StartCommand string

	// Timeout 为 0 时使用 ReadyTimeout。
	Timeout time.Duration

	// KeepAlive 控制是否启动保活探测；窗格默认开启，和 Electron 版一致。
	KeepAlive bool
}

// normalized 把空值/越界值收敛到默认值，避免每个调用点重复判断。
func (c Config) normalized() Config {
	c.Host = strings.TrimSpace(c.Host)
	c.Username = strings.TrimSpace(c.Username)
	c.Port = clampInt(c.Port, 1, 65535, DefaultPort)
	if strings.TrimSpace(c.Term) == "" {
		c.Term = DefaultTerm
	}
	c.Cols = clampInt(c.Cols, 20, 500, DefaultCols)
	c.Rows = clampInt(c.Rows, 5, 300, DefaultRows)
	if c.Timeout <= 0 {
		c.Timeout = ReadyTimeout
	}
	return c
}

// ReconnectPolicy 描述断线自动重连策略。
// 数值与 Electron 前端 scheduleReconnect 一致：最多 5 次，
// 间隔 1s、2s、4s、8s、15s（指数退避，封顶 15s）。
// 放在这里而不是 pane.go，是因为它属于"连接策略"，和具体的窗格生命周期无关。
type ReconnectPolicy struct {
	// MaxAttempts 是最大重连次数，<=0 时取 5。
	MaxAttempts int
	// BaseDelay 是第一次重连的等待时间，<=0 时取 1s。
	BaseDelay time.Duration
	// MaxDelay 是等待时间上限，<=0 时取 15s。
	MaxDelay time.Duration
}

// DefaultReconnectPolicy 是默认策略（5 次 / 1s 起 / 15s 封顶）。
var DefaultReconnectPolicy = ReconnectPolicy{
	MaxAttempts: 5,
	BaseDelay:   time.Second,
	MaxDelay:    15 * time.Second,
}

// maxAttempts 返回生效的最大重连次数。
func (p ReconnectPolicy) maxAttempts() int {
	if p.MaxAttempts <= 0 {
		return 5
	}
	return p.MaxAttempts
}

// Delay 返回第 attempt 次（从 0 开始）重连前要等待的时间。
// 用左移实现 2^n，并对位移量设上限，避免 attempt 很大时溢出成负数。
func (p ReconnectPolicy) Delay(attempt int) time.Duration {
	base := p.BaseDelay
	if base <= 0 {
		base = time.Second
	}
	limit := p.MaxDelay
	if limit <= 0 {
		limit = 15 * time.Second
	}
	if attempt < 0 {
		attempt = 0
	}
	if attempt > 30 {
		return limit
	}
	d := base << uint(attempt)
	if d <= 0 || d > limit {
		d = limit
	}
	return d
}

// SessionInfo 是连接建立后回报给前端的元信息，对应 Electron 的 status.info。
type SessionInfo struct {
	Host          string `json:"host"`
	Port          int    `json:"port"`
	Username      string `json:"username"`
	Auth          string `json:"auth"`
	ServerVersion string `json:"serverVersion"`
}

// DialOptions 是建立连接时的外部依赖。
type DialOptions struct {
	// KnownHosts 为空时使用 DefaultKnownHostsPath() 对应的文件存储。
	KnownHosts HostKeyStore
	// OnHostKey 在主机密钥首次记录/更新/不匹配时被调用，用来给前端弹提示。
	OnHostKey func(HostKeyEvent)
}

// Client 是一条 SSH 连接。
// 所有可变字段都由 mu 保护：保活 goroutine、读取 goroutine 和 UI 线程会同时访问它。
type Client struct {
	cfg Config

	mu     sync.Mutex
	conn   *xssh.Client
	closed bool
	plan   *AuthPlan

	known     HostKeyStore
	onHostKey func(HostKeyEvent)
	// hostKeyErr 记录主机密钥校验失败的具体原因。
	// 握手失败时 x/crypto 只会给出笼统的 "handshake failed"，
	// 这里把真正的原因（指纹变更）留到上层去展示。
	hostKeyErr string

	stopKA chan struct{}
	kaOnce sync.Once
}

// Dial 建立一条 SSH 连接。
//
// 超时语义与 ssh2 的 readyTimeout 对齐：TCP 建连和 SSH 握手共用 cfg.Timeout（默认 25s）。
// x/crypto 的 ClientConfig.Timeout 只覆盖 TCP 建连，不覆盖版本交换和密钥协商，
// 所以这里额外给底层连接设了 deadline，否则"服务器接受 TCP 但不说 SSH 版本"会一直挂着。
func Dial(ctx context.Context, cfg Config, opts DialOptions) (*Client, error) {
	cfg = cfg.normalized()
	if cfg.Host == "" {
		return nil, errors.New("主机名不能为空")
	}
	if cfg.Username == "" {
		return nil, errors.New("用户名不能为空")
	}

	plan, err := BuildAuth(cfg.Auth)
	if err != nil {
		return nil, err
	}

	c := &Client{
		cfg:       cfg,
		known:     opts.KnownHosts,
		onHostKey: opts.OnHostKey,
		plan:      plan,
		stopKA:    make(chan struct{}),
	}
	if c.known == nil {
		c.known = NewFileKnownHosts(DefaultKnownHostsPath())
	}

	clientCfg := &xssh.ClientConfig{
		User:            cfg.Username,
		Auth:            plan.Methods,
		HostKeyCallback: c.checkHostKey,
		Timeout:         cfg.Timeout,
		ClientVersion:   ClientVersion,
		/*
		 * 主机密钥算法顺序，必须和 Electron 版（Node ssh2 库）一致。
		 *
		 * 服务器通常同时提供 rsa / ecdsa / ed25519 三种密钥。
		 * 两个客户端如果协商到不同的密钥类型，算出的指纹就不一样，
		 * known_hosts 里存的指纹对不上，会误报"主机密钥已变更"。
		 *
		 * ssh2 的默认顺序是 ed25519 优先，Go 的 x/crypto/ssh 默认
		 * 用 ECDSA。这里显式指定，保证两个版本算出同一个指纹。
		 */
		HostKeyAlgorithms: []string{
			xssh.KeyAlgoED25519,
			xssh.KeyAlgoRSASHA256,
			xssh.KeyAlgoRSASHA512,
			xssh.KeyAlgoECDSA256,
			xssh.KeyAlgoECDSA384,
			xssh.KeyAlgoECDSA521,
			xssh.KeyAlgoRSA,
		},
	}
	addr := net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port))
	dialer := &net.Dialer{Timeout: cfg.Timeout}
	rawConn, err := dialer.DialContext(ctx, "tcp", addr)
	if err != nil {
		_ = plan.Close()
		return nil, &ConnectError{Message: MapError(err), Err: err}
	}
	// 握手阶段同样受 readyTimeout 约束（见函数注释）。
	_ = rawConn.SetDeadline(time.Now().Add(cfg.Timeout))
	sshConn, chans, reqs, err := xssh.NewClientConn(rawConn, addr, clientCfg)
	if err != nil {
		_ = plan.Close()
		_ = rawConn.Close()
		if msg := c.hostKeyMessage(); msg != "" {
			return nil, &ConnectError{Message: msg, Err: err}
		}
		return nil, &ConnectError{Message: MapError(err), Err: err}
	}
	// 握手完成，清掉 deadline，否则长连接会在 25 秒后被读超时打断。
	_ = rawConn.SetDeadline(time.Time{})

	c.mu.Lock()
	c.conn = xssh.NewClient(sshConn, chans, reqs)
	c.mu.Unlock()

	if cfg.KeepAlive {
		c.startKeepAlive()
	}
	return c, nil
}

// checkHostKey 是 x/crypto 的主机密钥回调，内部走 TOFU 校验。
func (c *Client) checkHostKey(_ string, _ net.Addr, key xssh.PublicKey) error {
	err := VerifyHostKey(c.known, c.cfg.Host, c.cfg.Port, key, c.cfg.AcceptNewHostKey, c.onHostKey)
	if err != nil {
		c.mu.Lock()
		c.hostKeyErr = err.Error()
		c.mu.Unlock()
	}
	return err
}

// hostKeyMessage 返回主机密钥校验失败的原因，没有则为空串。
func (c *Client) hostKeyMessage() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.hostKeyErr
}

// startKeepAlive 启动保活探测。
//
// 语义与 ssh2 的 keepalive 一致：每 15 秒发一次 keepalive@openssh.com，
// 收到回复就把失败计数清零；连续失败超过 4 次就认为连接已死并主动关闭，
// 让上层（窗格）能及时感知并触发重连，而不是等用户敲命令时才发现掉线。
func (c *Client) startKeepAlive() {
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn == nil {
		return
	}
	go func() {
		ticker := time.NewTicker(KeepAliveInterval)
		defer ticker.Stop()
		fails := 0
		/*
		 * 上一个 SendRequest 是否还没返回。
		 *
		 * x/crypto 的 SendRequest(wantReply=true) 会一直阻塞到对端回话，
		 * 网络卡住时这个 goroutine 会挂很久。原实现每次 tick 都起一个新的，
		 * 连续几个 tick 超时后就攒出一堆僵尸 goroutine 一起挂在 SendRequest 上。
		 *
		 * 这里改成：上一个还没返回就直接算这次失败，不再开新的。
		 * 等它返回时 channel 缓冲为 1，结果自然被丢弃，不阻塞发送方。
		 */
		inFlight := false
		reply := make(chan error, 1)
		for {
			select {
			case <-c.stopKA:
				return
			case <-ticker.C:
				if inFlight {
					fails++
					if fails > KeepAliveCountMax {
						_ = c.Close()
						return
					}
					continue
				}
				inFlight = true
				go func() {
					_, _, err := conn.SendRequest("keepalive@openssh.com", true, nil)
					reply <- err
				}()
				select {
				case err := <-reply:
					inFlight = false
					if err == nil {
						fails = 0
						continue
					}
					fails++
				case <-c.stopKA:
					return
				}
				if fails > KeepAliveCountMax {
					_ = c.Close()
					return
				}
			}
		}
	}()
}

// OpenShell 在已建立的连接上开一个 PTY 会话，返回可以读写的 Shell。
//
// stdout 和 stderr 被合并到同一个 io.Pipe：远程终端里两者本来就是混在一起显示的，
// 分开反而会让输出顺序错乱。io.Pipe 内部有互斥锁，两个 copy goroutine 并发写是安全的。
func (c *Client) OpenShell() (*Shell, error) {
	c.mu.Lock()
	conn := c.conn
	cfg := c.cfg
	c.mu.Unlock()
	if conn == nil {
		return nil, errors.New("尚未建立 SSH 连接")
	}

	session, err := conn.NewSession()
	if err != nil {
		return nil, &ConnectError{Message: "创建 SSH 会话失败：" + MapError(err), Err: err}
	}
	modes := xssh.TerminalModes{
		xssh.ECHO:          1,
		xssh.TTY_OP_ISPEED: 14400,
		xssh.TTY_OP_OSPEED: 14400,
	}
	if err := session.RequestPty(cfg.Term, cfg.Rows, cfg.Cols, modes); err != nil {
		_ = session.Close()
		return nil, &ConnectError{Message: "无法打开 shell：" + MapError(err), Err: err}
	}
	stdin, err := session.StdinPipe()
	if err != nil {
		_ = session.Close()
		return nil, &ConnectError{Message: "无法打开 shell：" + MapError(err), Err: err}
	}
	pr, pw := io.Pipe()
	session.Stdout = pw
	session.Stderr = pw
	if err := session.Shell(); err != nil {
		_ = session.Close()
		_ = pw.Close()
		return nil, &ConnectError{Message: "无法打开 shell：" + MapError(err), Err: err}
	}
	sh := &Shell{session: session, stdin: stdin, reader: pr, writer: pw}
	// Wait 会等 stdout/stderr 的 copy goroutine 都结束后返回；
	// 之后再关掉 pipe 写端，读取方才能收到 EOF（否则 Shell.Read 会永远阻塞）。
	go func() {
		_ = session.Wait()
		_ = pw.Close()
	}()
	return sh, nil
}

// ExecResult 是一次非交互命令的执行结果。
type ExecResult struct {
	// Stdout 是命令的标准输出。
	Stdout []byte
	// Stderr 是命令的标准错误。
	Stderr []byte
	// ExitCode 是远端命令的退出码。
	ExitCode int
}

/*
 * Exec 在独立 session 里执行一条命令，不分配 PTY。
 *
 * 为什么要单独提供这个方法，而不是往窗格的 PTY 里写命令：
 *   往 PTY 写任何东西，远端 shell 都会把输入回显到屏幕上。
 *   上传文件时要把几十行 base64 喂进 heredoc，用 PTY 的话
 *   用户会看到满屏乱码（stty -echo 也不可靠，数据发太快时
 *   终端驱动可能已经在回显了）。
 *
 *   不分配 PTY 的 exec session 没有行规程，stdin 直接进进程，
 *   屏幕上干干净净。这也是 scp/sftp 的实现思路。
 *
 * stdin 为 nil 时表示不提供输入；stdout/stderr 分别收集，方便
 * 调用方区分"命令成功但没输出"和"命令报错"。
 */
func (c *Client) Exec(ctx context.Context, cmd string, stdin io.Reader) (*ExecResult, error) {
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn == nil {
		return nil, errors.New("尚未建立 SSH 连接")
	}

	session, err := conn.NewSession()
	if err != nil {
		return nil, &ConnectError{Message: "创建 SSH 会话失败：" + MapError(err), Err: err}
	}
	defer session.Close()

	if stdin != nil {
		session.Stdin = stdin
	}
	var out, errBuf bytes.Buffer
	session.Stdout = &out
	session.Stderr = &errBuf

	done := make(chan error, 1)
	go func() { done <- session.Run(cmd) }()

	select {
	case <-ctx.Done():
		// 调用方取消：关掉 session 让远端进程收到 HUP
		_ = session.Signal(xssh.SIGTERM)
		_ = session.Close()
		<-done
		return nil, ctx.Err()
	case err := <-done:
		res := &ExecResult{Stdout: out.Bytes(), Stderr: errBuf.Bytes()}
		if err == nil {
			return res, nil
		}
		// 远端命令非零退出时 x/crypto 返回 *ExitError，这不算连接错误
		var ee *xssh.ExitError
		if errors.As(err, &ee) {
			res.ExitCode = ee.ExitStatus()
			return res, nil
		}
		return res, &ConnectError{Message: MapError(err), Err: err}
	}
}

// Close 关闭连接。重复调用是安全的。
func (c *Client) Close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	conn := c.conn
	plan := c.plan
	c.mu.Unlock()

	// 只关一次 stopKA，靠 closed 标志保证。
	c.kaOnce.Do(func() { close(c.stopKA) })

	var err error
	if conn != nil {
		err = conn.Close()
	}
	if plan != nil {
		_ = plan.Close()
	}
	return err
}

// Wait 阻塞到连接断开，返回断开原因。
func (c *Client) Wait() error {
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn == nil {
		return errors.New("尚未建立 SSH 连接")
	}
	return conn.Wait()
}

// Connected 报告连接是否仍然可用。
func (c *Client) Connected() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.conn != nil && !c.closed
}

// ServerVersion 返回服务器版本串（例如 "SSH-2.0-OpenSSH_9.6"）。
func (c *Client) ServerVersion() string {
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn == nil {
		return ""
	}
	return string(conn.ServerVersion())
}

// Conn 暴露底层 *ssh.Client，供 SFTP 等扩展使用。
// 正常情况下不需要用它；存在的意义是让 sftp 包可以复用同一条连接，
// 而不是每个功能各自拨号。
func (c *Client) Conn() *xssh.Client {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.conn
}

// Config 返回规范化之后的连接参数。
func (c *Client) Config() Config { return c.cfg }

// Shell 是一个带 PTY 的远程 shell 会话。
type Shell struct {
	session *xssh.Session
	stdin   io.WriteCloser
	reader  *io.PipeReader
	writer  *io.PipeWriter

	once     sync.Once
	closeErr error
}

// Read 读取终端输出（stdout 和 stderr 已合并）。
func (s *Shell) Read(p []byte) (int, error) { return s.reader.Read(p) }

// Write 把用户输入写进远程终端。
func (s *Shell) Write(p []byte) (int, error) { return s.stdin.Write(p) }

// Resize 调整远程 PTY 大小。参数顺序是 cols, rows，内部按 SSH 协议要求
// 转换成 WindowChange(rows, cols)。
func (s *Shell) Resize(cols, rows int) error {
	return s.session.WindowChange(rows, cols)
}

// Signal 向远程会话发信号，例如 "INT"、"TERM"、"KILL"。
func (s *Shell) Signal(sig string) error {
	return s.session.Signal(xssh.Signal(sig))
}

// Close 结束会话。可重复调用。
func (s *Shell) Close() error {
	s.once.Do(func() {
		_ = s.stdin.Close()
		s.closeErr = s.session.Close()
	})
	return s.closeErr
}

// VerifyHostKey 执行 TOFU（Trust On First Use）主机密钥校验。
//
// 逻辑与 Electron 版 verifyHostKey 逐条对应：
//   - 没有记录：写入并触发 added 事件；
//   - 指纹相同：直接通过；
//   - 指纹不同且 acceptNew 为 true：覆盖记录并触发 changed 事件；
//   - 否则触发 mismatch 事件并返回 HostKeyMismatchError。
//
// 返回 error 表示拒绝连接，error 文案可以直接展示给用户。
func VerifyHostKey(
	store HostKeyStore,
	host string,
	port int,
	key xssh.PublicKey,
	acceptNew bool,
	onEvent func(HostKeyEvent),
) error {
	if store == nil {
		store = NewFileKnownHosts(DefaultKnownHostsPath())
	}
	id := fmt.Sprintf("%s:%d", host, port)
	fingerprint := xssh.FingerprintSHA256(key)
	keyType := key.Type()
	now := time.Now().UnixMilli()

	if entry, ok := store.Lookup(id); !ok {
		if err := store.Save(id, KnownHost{Fingerprint: fingerprint, KeyType: keyType, AddedAt: now}); err != nil {
			return fmt.Errorf("保存主机密钥失败：%v", err)
		}
		if onEvent != nil {
			onEvent(HostKeyEvent{Action: "added", ID: id, Fingerprint: fingerprint, KeyType: keyType})
		}
		return nil
	} else if entry.Fingerprint == fingerprint {
		return nil
	} else if acceptNew {
		if err := store.Save(id, KnownHost{Fingerprint: fingerprint, KeyType: keyType, AddedAt: now}); err != nil {
			return fmt.Errorf("保存主机密钥失败：%v", err)
		}
		if onEvent != nil {
			onEvent(HostKeyEvent{Action: "changed", ID: id, Fingerprint: fingerprint, KeyType: keyType})
		}
		return nil
	}

	known := ""
	if entry, ok := store.Lookup(id); ok {
		known = entry.Fingerprint
	}
	if onEvent != nil {
		onEvent(HostKeyEvent{
			Action:      "mismatch",
			ID:          id,
			Fingerprint: fingerprint,
			KeyType:     keyType,
			Known:       known,
		})
	}
	return &HostKeyMismatchError{ID: id, Known: known, Fingerprint: fingerprint, KeyType: keyType}
}

// MapError 把底层错误翻译成用户能看懂的中文，逐条对应 Electron 版 ssh.js 的 mapError。
//
// 保持文案一致是有意的：前端、文档、用户反馈里的报错截图都能对得上，
// 迁移期间两版并存时也不会出现"同一故障两种说法"。
func MapError(err error) string {
	if err == nil {
		return ""
	}
	var ce *ConnectError
	if errors.As(err, &ce) {
		return ce.Message
	}
	var hke *HostKeyMismatchError
	if errors.As(err, &hke) {
		return hke.Error()
	}

	// Windows 上 syscall.ECONNREFUSED 是 WSA 编码（0x20002746），
	// 而 net.Dial 返回的错误链里带的是原始 Winsock errno（10061），
	// 两者 errors.Is 对不上。所以这里同时按"常量"和"裸 errno"两种形式匹配。
	if isErrno(err, syscall.ECONNREFUSED, 10061) {
		return "连接被拒绝：目标主机端口未开放或 SSH 服务未启动"
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return "无法解析主机名，请检查地址或 DNS"
	}
	if isErrno(err, syscall.ECONNRESET, 10054) || isErrno(err, syscall.ETIMEDOUT, 10060) ||
		errors.Is(err, os.ErrDeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
		return "连接超时或网络中断"
	}
	if isErrno(err, syscall.EHOSTUNREACH, 10065) || isErrno(err, syscall.ENETUNREACH, 10051) {
		return "目标主机不可达"
	}

	message := err.Error()
	switch {
	case strings.Contains(message, "unable to authenticate"):
		return "认证失败：用户名、密码或密钥不正确"
	case strings.Contains(message, "host key mismatch") || strings.Contains(message, "Host denied"):
		return "主机密钥验证失败"
	case strings.Contains(message, "cannot decode encrypted private keys"):
		return "私钥已加密，请提供口令"
	case strings.Contains(message, "no matching host key format") ||
		strings.Contains(message, "no common algorithm"):
		return "服务器不支持当前主机密钥算法"
	}
	// 握手阶段卡住（服务器接受了 TCP 但迟迟不完成协商）会表现为超时。
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		if strings.Contains(message, "handshake") {
			return "SSH 握手超时，请检查网络或服务器负载"
		}
		return "连接超时或网络中断"
	}
	if message == "" {
		return "SSH 连接失败"
	}
	// 没命中已知分类时，把 Go 的错误前缀剥掉，只留下能看懂的部分：
	// 否则 Windows 用户会看到 "dial tcp 1.2.3.4:22: connectex: ..." 这种噪音。
	return cleanTransportMessage(message)
}

// cleanTransportMessage 去掉 net 包加的 "dial tcp addr: " 前缀和
// Windows 的 "connectex: " 包装，保留真正的原因。
func cleanTransportMessage(message string) string {
	if idx := strings.Index(message, "connectex: "); idx >= 0 {
		return message[idx+len("connectex: "):]
	}
	// 形如 "dial tcp 127.0.0.1:22: 原因" / "read tcp ...: 原因"
	if strings.HasPrefix(message, "dial tcp ") || strings.HasPrefix(message, "read tcp ") ||
		strings.HasPrefix(message, "write tcp ") {
		if idx := strings.Index(message, ": "); idx >= 0 {
			rest := message[idx+2:]
			// 再剥一层地址里的端口冒号：只有剩余部分还带地址时才继续切。
			if strings.Contains(rest, ": ") && strings.Contains(rest, "tcp ") {
				rest = rest[strings.Index(rest, ": ")+2:]
			}
			if strings.TrimSpace(rest) != "" {
				return strings.TrimSpace(rest)
			}
		}
	}
	return message
}

// isErrno 判断错误链里是否包含某个系统错误码。
//
// 第二个参数是 Windows 的 Winsock 原始错误码：Go 的 syscall 常量在 Windows 上
// 被映射成了 WSA 应用错误（例如 ECONNREFUSED = 0x20002746），
// 但 net 包返回的 errno 是 10061 这类原始值，必须两种都比一次。
func isErrno(err error, target error, winsock syscall.Errno) bool {
	if errors.Is(err, target) {
		return true
	}
	var errno syscall.Errno
	if errors.As(err, &errno) && errno == winsock {
		return true
	}
	return false
}

// clampInt 按 JS 版 clamp() 的语义把数字收敛到 [lo, hi]，
// 非数字（Go 里不可能出现）和越界都落到默认值 dflt 或边界上。
func clampInt(value, lo, hi, dflt int) int {
	if value == 0 {
		return dflt
	}
	if value < lo {
		return lo
	}
	if value > hi {
		return hi
	}
	return value
}
