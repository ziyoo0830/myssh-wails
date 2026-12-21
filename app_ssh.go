package main

import (
	"context"
	"fmt"
	"io"

	"myssh-wails/internal/ssh"
)

/*
 * SSH 接线。
 *
 * internal/ssh 提供：
 *   - Client：连接管理（认证、TOFU、keepalive）
 *   - Shell：单个 PTY 会话（Read/Write/Resize/Close）
 *
 * 每个窗格一个 Shell，终端输出通过 pushTerminalData 推给前端。
 */

/* sshConfig 连接参数（前端传来的精简形式） */
type sshConfig struct {
	Host       string
	Port       int
	Username   string
	Password   string
	KeyPath    string
	Passphrase string
	Term       string
}

/* createPaneInternal 创建窗格（不立即连接，等 BindPaneSession） */
func (a *App) createPaneInternal(p map[string]interface{}) (interface{}, error) {
	id, _ := p["id"].(string)
	if id == "" {
		return nil, fmt.Errorf("缺少窗格 id")
	}

	host, _ := p["host"].(string)
	port := 22
	if v, ok := p["port"].(float64); ok {
		port = int(v)
	}
	username, _ := p["username"].(string)

	state := &paneState{
		ID:       id,
		Host:     host,
		Port:     port,
		Username: username,
		Cols:     120,
		Rows:     40,
	}
	state.monitor = a.newMonitor(id)
	a.panes[id] = state

	return map[string]interface{}{"id": id, "ok": true}, nil
}

/*
 * connectPane 建立 SSH 连接并启动 PTY。
 */
func (a *App) connectPane(paneID string, cfg sshConfig) error {
	a.mu.RLock()
	p := a.panes[paneID]
	a.mu.RUnlock()
	if p == nil {
		return fmt.Errorf("窗格 %s 不存在", paneID)
	}

	if cfg.Term == "" {
		cfg.Term = "xterm-256color"
	}
	if cfg.Port == 0 {
		cfg.Port = 22
	}

	// 建立连接
	client, err := ssh.Dial(
		context.Background(),
		ssh.Config{
			Host:     cfg.Host,
			Port:     cfg.Port,
			Username: cfg.Username,
			Auth: ssh.AuthConfig{
				Password:   cfg.Password,
				KeyPath:    cfg.KeyPath,
				Passphrase: cfg.Passphrase,
			},
			Term: cfg.Term,
			Cols: p.Cols,
			Rows: p.Rows,
		},
		ssh.DialOptions{
			KnownHosts: ssh.NewFileKnownHosts(ssh.DefaultKnownHostsPath()),
		},
	)
	if err != nil {
		return fmt.Errorf("连接失败: %w", err)
	}

	// 开 PTY
	shell, err := client.OpenShell()
	if err != nil {
		client.Close()
		return fmt.Errorf("创建终端失败: %w", err)
	}

	a.mu.Lock()
	p.client = client
	p.shell = shell
	p.writer = func(data []byte) error {
		_, err := shell.Write(data)
		return err
	}
	p.Host = cfg.Host
	p.Port = cfg.Port
	p.Username = cfg.Username
	a.mu.Unlock()

	// 后台读输出
	go a.pumpShell(paneID, shell)

	return nil
}

/* pumpShell 把终端输出持续推给前端 */
func (a *App) pumpShell(paneID string, shell *ssh.Shell) {
	buf := make([]byte, 32*1024)
	for {
		n, err := shell.Read(buf)
		if n > 0 {
			chunk := make([]byte, n)
			copy(chunk, buf[:n])
			a.pushTerminalData(paneID, chunk)

			// 喂给 agent 监控（解析 OSC 7501）
			a.mu.RLock()
			mon := a.panes[paneID]
			a.mu.RUnlock()
			if mon != nil && mon.monitor != nil {
				mon.monitor.Write(chunk)
			}
		}
		if err != nil {
			if err != io.EOF {
				a.pushTerminalClosed(paneID, "连接已断开")
			} else {
				a.pushTerminalClosed(paneID, "会话已结束")
			}
			return
		}
	}
}

/* closePaneInternal 断开连接并清理 */
func (a *App) closePaneInternal(id string) {
	a.mu.Lock()
	p := a.panes[id]
	if p == nil {
		a.mu.Unlock()
		return
	}
	client := p.client
	shell := p.shell
	sftpClient := p.sftp
	monitor := p.monitor
	a.mu.Unlock()

	// 停 agent 监控
	if monitor != nil {
		monitor.Close()
	}

	// SFTP 会话
	if sftpClient != nil {
		sftpClient.Close()
	}

	// PTY
	if shell != nil {
		if s, ok := shell.(*ssh.Shell); ok {
			s.Close()
		}
	}

	// SSH 连接
	if client != nil {
		if c, ok := client.(*ssh.Client); ok {
			c.Close()
		}
	}

	a.mu.Lock()
	if p := a.panes[id]; p != nil {
		p.buffer = nil
		p.bufferBytes = 0
		p.monitor = nil
		p.sftp = nil
		p.shell = nil
		p.client = nil
	}
	delete(a.panes, id)
	a.mu.Unlock()
}

/* resizePaneInternal 调整 PTY 大小 */
func (a *App) resizePaneInternal(p *paneState, cols, rows int) error {
	p.Cols = cols
	p.Rows = rows
	if p.shell == nil {
		return nil // 还没连上，记下来等连接时用
	}
	if s, ok := p.shell.(*ssh.Shell); ok {
		return s.Resize(cols, rows)
	}
	return nil
}

/*
 * BindPaneSession 前端调用：把一个窗格绑到某个会话并连接。
 *
 * 参数就是 Electron 版的 session 对象。
 */
func (a *App) BindPaneSession(p map[string]interface{}) (interface{}, error) {
	paneID, _ := p["paneId"].(string)
	if paneID == "" {
		return nil, fmt.Errorf("缺少 paneId")
	}

	sess, _ := p["session"].(map[string]interface{})
	if sess == nil {
		return nil, fmt.Errorf("缺少 session")
	}

	cfg := sshConfig{
		Host:     str(sess, "host"),
		Port:     num(sess, "port"),
		Username: str(sess, "username"),
		Term:     str(sess, "term"),
	}
	if cfg.Term == "" {
		cfg.Term = "xterm-256color"
	}
	if cfg.Port == 0 {
		cfg.Port = 22
	}

	// 认证信息
	if auth, ok := sess["auth"].(map[string]interface{}); ok {
		cfg.Password = str(auth, "password")
		cfg.KeyPath = str(auth, "keyPath")
		cfg.Passphrase = str(auth, "passphrase")
	}

	if err := a.connectPane(paneID, cfg); err != nil {
		return nil, err
	}
	return map[string]interface{}{"ok": true}, nil
}
