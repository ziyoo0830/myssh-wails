package main

import (
	"fmt"
)

/*
 * SSH 接线（等待 internal/ssh 模块就绪）。
 *
 * internal/ssh 由 ssh-core 子任务产出，包含：
 *   - Client：连接管理（认证、TOFU、重连）
 *   - Pane：单个 PTY 会话（终端流、resize、关闭）
 *
 * 现在先用占位实现让整个项目能编译，
 * 等模块落地后把这里换成真实调用。
 */

/* sshConfig 连接参数 */
type sshConfig struct {
	Host       string
	Port       int
	Username   string
	AuthMethod string // password / publickey / keyboard-interactive / agent
	Password   string
	KeyPath    string
	Passphrase string
	Term       string
}

/* dialPane 建立 SSH 连接并启动 PTY */
func (a *App) dialPane(p *paneState, cfg sshConfig) error {
	// TODO: 接入 internal/ssh
	return fmt.Errorf("SSH 模块尚未接入（internal/ssh 还在迁移中）")
}

/* createPaneInternal 创建窗格 */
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

/* closePaneInternal 断开连接并清理 */
func (a *App) closePaneInternal(id string) {
	p := a.panes[id]
	if p == nil {
		return
	}

	// 停 agent 监控
	if p.monitor != nil {
		p.monitor.Close()
		p.monitor = nil
	}

	// SFTP 会话
	if p.sftp != nil {
		p.sftp.Close()
		p.sftp = nil
	}

	// TODO: SSH 连接（等 internal/ssh 就绪）

	// 释放缓冲
	p.buffer = nil
	p.bufferBytes = 0

	delete(a.panes, id)
}

/* resizePaneInternal 调整 PTY 大小 */
func (a *App) resizePaneInternal(p *paneState, cols, rows int) error {
	p.Cols = cols
	p.Rows = rows
	// TODO: 等 internal/ssh 就绪后调 p.pane.Resize(cols, rows)
	return nil
}
