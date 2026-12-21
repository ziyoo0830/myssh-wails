package main

import (
	"fmt"

	"myssh-wails/internal/ssh"
)

/*
 * SSH 接线。
 *
 * internal/ssh 提供：
 *   - Client：连接管理（认证、TOFU、重连）
 *   - Pane：单个 PTY 会话（终端流、resize、关闭）
 *
 * 每个窗格一个 Pane，终端输出通过 pushTerminalData 推给前端。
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

/* createPaneInternal 创建窗格（不立即连接，等 bindSession） */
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
 *
 * 前端调用 BindPaneSession 时走这里。
 */
func (a *App) connectPane(paneID string, cfg sshConfig) error {
	a.mu.Lock()
	p := a.panes[paneID]
	a.mu.Unlock()
	if p == nil {
		return fmt.Errorf("窗格 %s 不存在", paneID)
	}

	// 建立连接
	client, err := ssh.Dial(ssh.Config{
		Host:     cfg.Host,
		Port:     cfg.Port,
		Username: cfg.Username,
		Password: cfg.Password,
		KeyPath:  cfg.KeyPath,
		Term:     cfg.Term,
	})
	if err != nil {
		return err
	}

	// 开 PTY
	pane, err := client.OpenPane(ssh.PaneOptions{
		Term: cfg.Term,
		Cols: p.Cols,
		Rows: p.Rows,
		OnData: func(chunk []byte) {
			// 推给前端
			a.pushTerminalData(paneID, chunk)
			// 喂给 agent 监控（解析 OSC 7501）
			a.mu.RLock()
			mon := p.monitor
			a.mu.RUnlock()
			if mon != nil {
				mon.Write(chunk)
			}
		},
		OnClose: func(reason string) {
			a.pushTerminalClosed(paneID, reason)
		},
	})
	if err != nil {
		client.Close()
		return fmt.Errorf("创建终端失败: %w", err)
	}

	a.mu.Lock()
	p.client = client
	p.pane = pane
	p.writer = pane.Write
	p.Host = cfg.Host
	p.Port = cfg.Port
	p.Username = cfg.Username
	a.mu.Unlock()

	return nil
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
	pane := p.pane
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
	if pane != nil {
		if pc, ok := pane.(*ssh.Pane); ok {
			pc.Close()
		}
	}

	// SSH 连接
	if client != nil {
		if cc, ok := client.(*ssh.Client); ok {
			cc.Close()
		}
	}

	a.mu.Lock()
	if p := a.panes[id]; p != nil {
		p.buffer = nil
		p.bufferBytes = 0
		p.monitor = nil
		p.sftp = nil
		p.pane = nil
		p.client = nil
	}
	delete(a.panes, id)
	a.mu.Unlock()
}

/* resizePaneInternal 调整 PTY 大小 */
func (a *App) resizePaneInternal(p *paneState, cols, rows int) error {
	p.Cols = cols
	p.Rows = rows
	if p.pane == nil {
		return nil // 还没连上，记下来等连接时用
	}
	if pc, ok := p.pane.(*ssh.Pane); ok {
		return pc.Resize(cols, rows)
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
	}

	if err := a.connectPane(paneID, cfg); err != nil {
		return nil, err
	}
	return map[string]interface{}{"ok": true}, nil
}
