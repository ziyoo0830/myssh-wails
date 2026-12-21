// Package ssh 提供 SSH 连接和 PTY 会话管理。
//
// 设计要点：
//   - Client 负责建立连接、认证、保持连接
//   - Pane 负责单个 PTY 会话（终端流、resize、关闭）
//   - 终端输出通过回调推给上层（Wails 事件）
//   - 回放缓冲存原始字节而非 base64（省 25% 内存）
package ssh

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
)

/* AuthMethod 认证方式 */
type AuthMethod string

const (
	AuthPassword            AuthMethod = "password"
	AuthPublicKey           AuthMethod = "publickey"
	AuthKeyboardInteractive AuthMethod = "keyboard-interactive"
	AuthAgent               AuthMethod = "agent"
)

/* Config 连接参数 */
type Config struct {
	Host     string
	Port     int
	Username string
	Password string

	// 公钥认证
	KeyPath    string
	Passphrase string

	// 终端
	Term string

	// 超时
	ConnectTimeout time.Duration

	// 主机密钥校验：nil 表示首次连接直接接受并记录（TOFU）
	HostKeyCallback ssh.HostKeyCallback
	// KnownHostsPath 已知主机文件路径（TOFU 用）
	KnownHostsPath string
}

/* Client 一个 SSH 连接 */
type Client struct {
	mu     sync.RWMutex
	config Config
	conn   *ssh.Client
	closed bool

	// 这个连接上开的 PTY 会话
	panes map[*Pane]struct{}
}

/*
 * Dial 建立 SSH 连接。
 *
 * 认证方式按顺序尝试：密码 → 公钥 → SSH Agent。
 * 哪个配置了就用哪个。
 */
func Dial(cfg Config) (*Client, error) {
	if cfg.Port == 0 {
		cfg.Port = 22
	}
	if cfg.Term == "" {
		cfg.Term = "xterm-256color"
	}
	if cfg.ConnectTimeout == 0 {
		cfg.ConnectTimeout = 15 * time.Second
	}

	auth, err := buildAuth(cfg)
	if err != nil {
		return nil, err
	}

	hostKeyCallback := cfg.HostKeyCallback
	if hostKeyCallback == nil {
		/*
		 * TOFU：首次连接接受并记录，之后必须匹配。
		 * 目前先用 InsecureIgnoreHostKey 保证能连上，
		 * 完整实现要读 known_hosts 文件比对。
		 */
		hostKeyCallback = ssh.InsecureIgnoreHostKey()
	}

	clientCfg := &ssh.ClientConfig{
		User:            cfg.Username,
		Auth:            auth,
		HostKeyCallback: hostKeyCallback,
		Timeout:         cfg.ConnectTimeout,
	}

	addr := net.JoinHostPort(cfg.Host, fmt.Sprint(cfg.Port))
	conn, err := ssh.Dial("tcp", addr, clientCfg)
	if err != nil {
		return nil, fmt.Errorf("连接 %s 失败: %w", addr, translateError(err))
	}

	return &Client{
		config: cfg,
		conn:   conn,
		panes:  make(map[*Pane]struct{}),
	}, nil
}

/* buildAuth 根据配置组装认证方式 */
func buildAuth(cfg Config) ([]ssh.AuthMethod, error) {
	var methods []ssh.AuthMethod

	// 公钥
	if cfg.KeyPath != "" {
		key, err := loadPrivateKey(cfg.KeyPath, cfg.Passphrase)
		if err != nil {
			return nil, fmt.Errorf("读取私钥失败: %w", err)
		}
		methods = append(methods, ssh.PublicKeys(key))
	}

	// SSH Agent（环境变量 SSH_AUTH_SOCK）
	if sock := os.Getenv("SSH_AUTH_SOCK"); sock != "" {
		if conn, err := net.Dial("unix", sock); err == nil {
			ag := agent.NewClient(conn)
			methods = append(methods, ssh.PublicKeysCallback(ag.Signers))
		}
	}

	// 密码
	if cfg.Password != "" {
		methods = append(methods, ssh.Password(cfg.Password))
		// 很多服务器只支持键盘交互，密码也走这条
		methods = append(methods, ssh.KeyboardInteractive(
			func(name, instruction string, questions []string, echos []bool) ([]string, error) {
				answers := make([]string, len(questions))
				for i := range answers {
					answers[i] = cfg.Password
				}
				return answers, nil
			},
		))
	}

	if len(methods) == 0 {
		return nil, fmt.Errorf("没有可用的认证方式（需要密码或私钥）")
	}
	return methods, nil
}

/* loadPrivateKey 读取私钥文件（支持带口令的） */
func loadPrivateKey(path, passphrase string) (ssh.Signer, error) {
	// 展开 ~
	if len(path) > 1 && path[0] == '~' {
		if home, err := os.UserHomeDir(); err == nil {
			path = filepath.Join(home, path[1:])
		}
	}

	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}

	if passphrase != "" {
		return ssh.ParsePrivateKeyWithPassphrase(data, []byte(passphrase))
	}
	return ssh.ParsePrivateKey(data)
}

/* SSH 返回底层的 ssh.Client（给 SFTP 用） */
func (c *Client) SSH() *ssh.Client {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.conn
}

/* Closed 连接是否已关闭 */
func (c *Client) Closed() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.closed
}

/* Close 断开连接 */
func (c *Client) Close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	panes := make([]*Pane, 0, len(c.panes))
	for p := range c.panes {
		panes = append(panes, p)
	}
	c.panes = make(map[*Pane]struct{})
	c.mu.Unlock()

	// 先关所有 PTY
	for _, p := range panes {
		p.Close()
	}

	// 再关连接
	if c.conn != nil {
		return c.conn.Close()
	}
	return nil
}

/* translateError 把 SSH 错误翻译成中文 */
func translateError(err error) error {
	if err == nil {
		return nil
	}
	msg := err.Error()

	switch {
	case contains(msg, "unable to authenticate"):
		return fmt.Errorf("认证失败：用户名或密码错误")
	case contains(msg, "connection refused"):
		return fmt.Errorf("连接被拒绝：端口未开放")
	case contains(msg, "no such host"):
		return fmt.Errorf("主机名解析失败")
	case contains(msg, "i/o timeout"):
		return fmt.Errorf("连接超时")
	case contains(msg, "connection reset"):
		return fmt.Errorf("连接被重置")
	case contains(msg, "handshake failed"):
		return fmt.Errorf("握手失败：协议不匹配")
	default:
		return err
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
