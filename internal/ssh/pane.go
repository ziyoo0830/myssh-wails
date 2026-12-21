package ssh

import (
	"fmt"
	"io"
	"sync"

	"golang.org/x/crypto/ssh"
)

/* PaneOptions 开 PTY 的参数 */
type PaneOptions struct {
	Term string
	Cols int
	Rows int

	// OnData 收到终端输出时回调（可能被并发调用）
	OnData func([]byte)
	// OnClose 会话结束时回调
	OnClose func(reason string)
}

/* Pane 一个 PTY 会话 */
type Pane struct {
	mu      sync.Mutex
	client  *Client
	session *ssh.Session
	stdin   io.WriteCloser
	opts    PaneOptions
	closed  bool
	once    sync.Once
}

/*
 * OpenPane 在已有连接上开一个 PTY 会话。
 *
 * 会启动两个 goroutine：
 *   - 读 stdout → OnData 回调
 *   - 读 stderr → OnData 回调
 */
func (c *Client) OpenPane(opts PaneOptions) (*Pane, error) {
	if opts.Cols == 0 {
		opts.Cols = 120
	}
	if opts.Rows == 0 {
		opts.Rows = 40
	}
	if opts.Term == "" {
		opts.Term = "xterm-256color"
	}

	c.mu.RLock()
	conn := c.conn
	closed := c.closed
	c.mu.RUnlock()

	if closed || conn == nil {
		return nil, fmt.Errorf("连接已关闭")
	}

	session, err := conn.NewSession()
	if err != nil {
		return nil, fmt.Errorf("创建会话失败: %w", err)
	}

	// 请求 PTY
	modes := ssh.TerminalModes{
		ssh.ECHO:          1,
		ssh.TTY_OP_ISPEED: 14400,
		ssh.TTY_OP_OSPEED: 14400,
	}
	if err := session.RequestPty(opts.Term, opts.Rows, opts.Cols, modes); err != nil {
		session.Close()
		return nil, fmt.Errorf("PTY 请求失败: %w", err)
	}

	stdin, err := session.StdinPipe()
	if err != nil {
		session.Close()
		return nil, fmt.Errorf("stdin 管道失败: %w", err)
	}

	stdout, err := session.StdoutPipe()
	if err != nil {
		session.Close()
		return nil, fmt.Errorf("stdout 管道失败: %w", err)
	}

	// stderr 合并到同一个流里（终端就是这样工作的）
	session.Stderr = session.Stdout

	if err := session.Shell(); err != nil {
		session.Close()
		return nil, fmt.Errorf("启动 shell 失败: %w", err)
	}

	p := &Pane{
		client:  c,
		session: session,
		stdin:   stdin,
		opts:    opts,
	}

	// 注册到连接
	c.mu.Lock()
	c.panes[p] = struct{}{}
	c.mu.Unlock()

	// 后台读输出
	go p.readLoop(stdout)

	return p, nil
}

/* readLoop 读终端输出 */
func (p *Pane) readLoop(r io.Reader) {
	buf := make([]byte, 32*1024)
	for {
		n, err := r.Read(buf)
		if n > 0 && p.opts.OnData != nil {
			// 复制一份：上层可能异步处理，不能复用 buf
			chunk := make([]byte, n)
			copy(chunk, buf[:n])
			p.opts.OnData(chunk)
		}
		if err != nil {
			p.notifyClose("连接已断开")
			return
		}
	}
}

/* notifyClose 只触发一次 OnClose */
func (p *Pane) notifyClose(reason string) {
	p.once.Do(func() {
		if p.opts.OnClose != nil {
			p.opts.OnClose(reason)
		}
	})
}

/* Write 把用户输入写进终端 */
func (p *Pane) Write(data []byte) error {
	p.mu.Lock()
	defer p.mu.Unlock()

	if p.closed || p.stdin == nil {
		return fmt.Errorf("会话已关闭")
	}
	_, err := p.stdin.Write(data)
	return err
}

/* Resize 调整终端大小 */
func (p *Pane) Resize(cols, rows int) error {
	p.mu.Lock()
	defer p.mu.Unlock()

	if p.closed || p.session == nil {
		return fmt.Errorf("会话已关闭")
	}
	if cols <= 0 || rows <= 0 {
		return nil
	}
	return p.session.WindowChange(rows, cols)
}

/* Close 关闭会话 */
func (p *Pane) Close() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	session := p.session
	p.session = nil
	p.stdin = nil
	p.mu.Unlock()

	// 从连接里注销
	if p.client != nil {
		p.client.mu.Lock()
		delete(p.client.panes, p)
		p.client.mu.Unlock()
	}

	p.notifyClose("主动关闭")

	if session != nil {
		return session.Close()
	}
	return nil
}

/* Closed 会话是否已关闭 */
func (p *Pane) Closed() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.closed
}
