package main

import (
	"context"
	"fmt"

	"myssh-wails/internal/ssh"
)

/*
 * SSH 接线。
 *
 * internal/ssh 提供了完整的窗格管理：
 *   - Manager：多窗格注册、总量控制、回放缓冲
 *   - Pane：单个 PTY 会话，自带重连、日志、缓冲
 *   - Shell：底层读写接口
 *
 * 所以这里不用自己实现缓冲逻辑，直接委托给 Manager。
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
	StartCmd   string
}

/*
 * initPaneManager 初始化窗格管理器。
 *
 * 在 startup 时调用一次。日志目录用 store.LogsPath()，
 * 和存储模块保持一致（不要两套路径解析逻辑）。
 */
func (a *App) initPaneManager() {
	if a.manager != nil {
		return
	}
	a.manager = ssh.NewManager(ssh.ManagerOptions{
		KnownHosts: ssh.NewFileKnownHosts(ssh.DefaultKnownHostsPath()),
	})
}

/* createPaneInternal 创建窗格（建立连接） */
func (a *App) createPaneInternal(p map[string]interface{}) (interface{}, error) {
	id, _ := p["id"].(string)
	if id == "" {
		return nil, fmt.Errorf("缺少窗格 id")
	}

	a.initPaneManager()

	// 从参数里提取连接配置
	cfg := sshConfig{
		Host:     str(p, "host"),
		Port:     num(p, "port"),
		Username: str(p, "username"),
		Term:     str(p, "term"),
		StartCmd: str(p, "startCommand"),
	}
	if cfg.Port == 0 {
		cfg.Port = 22
	}
	if cfg.Term == "" {
		cfg.Term = "xterm-256color"
	}

	// 认证
	if auth, ok := p["auth"].(map[string]interface{}); ok {
		cfg.Password = str(auth, "password")
		cfg.KeyPath = str(auth, "keyPath")
		cfg.Passphrase = str(auth, "passphrase")
	}

	// 开窗格（Manager 会启动连接、重连、缓冲）
	_, err := a.manager.OpenPane(ssh.PaneOptions{
		ID:    id,
		Title: str(p, "name"),
		Config: ssh.Config{
			Host:       cfg.Host,
			Port:       cfg.Port,
			Username:   cfg.Username,
			Auth:       ssh.AuthConfig{Password: cfg.Password, KeyPath: cfg.KeyPath, Passphrase: cfg.Passphrase},
			Term:       cfg.Term,
			Cols:       num(p, "cols"),
			Rows:       num(p, "rows"),
			StartCommand: cfg.StartCmd,
			/*
			 * 前端的 configPayload() 会传 acceptNewHostKey，
			 * 但用户第一次连接时它通常是 false —— 那样连接会
			 * 卡在"主机密钥未知"。这里默认接受（TOFU 语义），
			 * 用户明确传 false 时才走提示流程。
			 */
			AcceptNewHostKey: acceptNewHostKey(p),
		},
		Logging:   boolVal(p, "logging"),
		/*
		 * 重连由前端控制（和 Electron 版一致）。
		 *
		 * 服务端自动重连会让 ClosePane 等待重连循环退出，
		 * 在连接不通时会一直卡住。前端自己判断断线后重建窗格
		 * 更可控，也方便用户看到"已断开"状态。
		 */
		Reconnect: false,
		OnData: func(d ssh.PaneData) {
			/*
			 * 推给前端。必须带上 replay 标记 —— 前端收到 replay:true
			 * 会先 term.reset() 再写，否则重放的内容会追加到已有画面上，
			 * 表现为"新建/关闭窗格时整屏刷一遍"。
			 */
			a.pushTerminalDataSeq(id, d.Data, d.Seq, d.Replay)
			/*
			 * 这里原来会把终端输出喂给 agent 监控器（OSC 7501 解析 + 状态机），
			 * 用于向前端推送 agent-state 事件。
			 * agent 监控功能已整体移除，终端数据现在只走上面那条推送，
			 * 不再做任何解析，少一次加锁和一次字节流复制。
			 */
		},
		OnEvent: func(ev ssh.PaneEvent) {
			// 连接状态变化
			a.pushEvent("pane-status", map[string]interface{}{
				"paneId": id,
				"status": string(ev.State),
				"reason": ev.Reason,
				"type":   ev.Type,
				"message": ev.Message,
			})
		},
	})
	if err != nil {
		return nil, err
	}

	// 记录到 App 的窗格表（列窗格、调整大小、回放缓冲都要用它）
	/*
	 * 注意：createPaneInternal 由 CreatePane 在持锁状态下调用，
	 * 这里绝不能再 a.mu.Lock() —— Go 的 Mutex 不可重入，会死锁。
	 * 用 paneState 先建好，再由调用方写入 map。
	 */
	st := &paneState{
		ID:       id,
		Host:     cfg.Host,
		Port:     cfg.Port,
		Username: cfg.Username,
		/*
		 * 记下初始尺寸。列窗格时前端会显示 cols×rows，
		 * 不写这里就会一直是 0×0（之前就有这个问题）。
		 * 连接后 resize 会再更新一次。
		 */
		Cols: num(p, "cols"),
		Rows: num(p, "rows"),
	}
	a.panes[id] = st

	return map[string]interface{}{"id": id, "ok": true}, nil
}

/* closePaneInternal 关闭窗格 */
func (a *App) closePaneInternal(id string) {
	// Manager 负责断开连接、释放缓冲
	if a.manager != nil {
		a.manager.ClosePane(id)
	}

	/*
	 * 由 ClosePane 在持锁状态下调用，这里不能再 Lock（会死锁）。
	 * 连接与缓冲的回收已经在上面交给 Manager 了，这里只需要把窗格从表里摘掉。
	 *
	 * agent 监控移除后，窗格关闭时不再需要停掉监控器（原 st.monitor.Close()），
	 * 少一个后台解析器要关，也就少了一处资源泄漏点。
	 */
	delete(a.panes, id)
}

/* resizePaneInternal 调整 PTY 大小 */
func (a *App) resizePaneInternal(p *paneState, cols, rows int) error {
	p.Cols = cols
	p.Rows = rows
	if a.manager == nil {
		return nil
	}
	if pane := a.manager.Get(p.ID); pane != nil {
		return pane.Resize(cols, rows)
	}
	return nil
}

/* writePaneInternal 写终端 */
func (a *App) writePaneInternal(paneID string, data []byte) error {
	if a.manager == nil {
		return fmt.Errorf("窗格管理器未初始化")
	}
	pane := a.manager.Get(paneID)
	if pane == nil {
		return fmt.Errorf("窗格 %s 不存在", paneID)
	}
	return pane.Write(data)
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

	// 合并 session 到 pane 参数
	merged := map[string]interface{}{
		"id":           paneID,
		"host":         str(sess, "host"),
		"port":         num(sess, "port"),
		"username":     str(sess, "username"),
		"term":         str(sess, "term"),
		"startCommand": str(sess, "startCommand"),
		"name":         str(sess, "name"),
		"cols":         num(sess, "cols"),
		"rows":         num(sess, "rows"),
		"logging":      boolVal(sess, "logging"),
	}
	if auth, ok := sess["auth"].(map[string]interface{}); ok {
		merged["auth"] = auth
	}

	return a.createPaneInternal(merged)
}

/* readPaneHistory 读取窗格历史（回放缓冲） */
func (a *App) ReadPaneHistory(p map[string]interface{}) (interface{}, error) {
	paneID, _ := p["paneId"].(string)
	lines := num(p, "lines")
	if lines <= 0 {
		lines = 1000
	}
	if a.manager == nil {
		return map[string]interface{}{"text": ""}, nil
	}
	text, err := a.manager.ReadPane(paneID, lines)
	if err != nil {
		return nil, err
	}
	return map[string]interface{}{"text": text}, nil
}

/* getPaneStatus 窗格连接状态 */
func (a *App) GetPaneStatus(p map[string]interface{}) (interface{}, error) {
	paneID, _ := p["paneId"].(string)
	if a.manager == nil {
		return map[string]interface{}{"status": "offline"}, nil
	}
	pane := a.manager.Get(paneID)
	if pane == nil {
		return map[string]interface{}{"status": "offline"}, nil
	}
	info := pane.Info()
	return map[string]interface{}{
		"status":      string(info.Status),
		"bufferBytes": info.BufferBytes,
		"title":       info.Title,
	}, nil
}

/* 确保 ctx 被使用（避免 import 警告） */
/*
 * AttachPane 把一个窗格的历史缓冲重放给前端。
 *
 * 对应 Electron 版 pane-manager.js 的 attach()：
 *   for (const chunk of this.buffer) {
 *     ws.send(JSON.stringify({type:'data', b64, seq, replay:true}))
 *   }
 *
 * 关键点是 replay:true —— 前端收到它会先 term.reset() 清屏，
 * 再写入历史。没有这个标记，重放内容会追加到已有画面上，
 * 用户看到的就是"新建/关闭窗格时整屏刷一遍"。
 *
 * 前端在 send({type:'attach'}) 之后调用这个方法。
 */
func (a *App) AttachPane(p map[string]interface{}) (interface{}, error) {
	paneID, _ := p["paneId"].(string)
	if paneID == "" {
		return nil, fmt.Errorf("缺少 paneId")
	}
	if a.manager == nil {
		return map[string]interface{}{"ok": false}, nil
	}

	pane := a.manager.Get(paneID)
	if pane == nil {
		// 窗格不存在：告诉前端可以重新 create，不算错误
		return map[string]interface{}{"ok": false, "reason": "not-found"}, nil
	}

	// 重放历史（全部带 Replay=true）
	pane.Replay(func(d ssh.PaneData) {
		a.pushTerminalDataSeq(paneID, d.Data, d.Seq, true)
	})

	info := pane.Info()
	return map[string]interface{}{
		"ok":          true,
		"status":      string(info.Status),
		"bufferBytes": info.BufferBytes,
		"title":       info.Title,
	}, nil
}

/*
 * SetPaneLogging 开始/停止某个窗格的会话日志。
 *
 * 前端 wails-socket.js 处理 {type:'log'} 消息时会调这个方法。
 * 之前后端没有这个导出，前端一调就抛 "app.SetPaneLogging is not a function"，
 * 整个消息处理中断 —— 表现就是连接/操作时报初始化失败。
 */
func (a *App) SetPaneLogging(p map[string]interface{}) (interface{}, error) {
	paneID, _ := p["id"].(string)
	if paneID == "" {
		return nil, fmt.Errorf("缺少窗格 id")
	}
	enabled, _ := p["enabled"].(bool)

	if a.manager == nil {
		return map[string]interface{}{"enabled": false}, nil
	}
	pane := a.manager.Get(paneID)
	if pane == nil {
		return nil, fmt.Errorf("窗格 %s 不存在", paneID)
	}
	if err := pane.SetLogging(enabled); err != nil {
		return nil, err
	}
	info := pane.Info()
	return map[string]interface{}{
		"enabled": enabled,
		"path":    info.LogPath,
	}, nil
}

var _ = context.Background
