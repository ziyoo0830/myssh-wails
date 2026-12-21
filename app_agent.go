package main

import (
	"context"
	"fmt"
	"time"

	"myssh-wails/internal/agent"
	"myssh-wails/internal/ssh"
	"myssh-wails/internal/store"
)

/*
 * agent 监控的接线处。
 *
 * 状态来源有两个：
 *   1. OSC 7501（hermes 在终端输出里上报）—— 最准，实时
 *   2. 远程扫描（SSH 执行命令读 hermes 的状态文件）—— 兜底
 *
 * 前端调用 ListAgents / ListLiveAgents 拿数据，
 * 状态变化时通过 agent-state 事件推送。
 */

// ListAgents 返回所有已知的 agent（从各窗格的 OSC 上报汇总）
func (a *App) ListAgents() (interface{}, error) {
	a.mu.RLock()
	defer a.mu.RUnlock()

	out := make([]map[string]interface{}, 0)
	for id, pane := range a.panes {
		out = append(out, map[string]interface{}{
			"paneId":   id,
			"host":     pane.Host,
			"username": pane.Username,
			"profile":  pane.agentProfile(),
			"state":    pane.agentState(),
		})
	}
	return map[string]interface{}{"agents": out}, nil
}

// ListLiveAgents 远程扫描某台主机上的 agent
func (a *App) ListLiveAgents(host string) (interface{}, error) {
	result, err := a.scanHost(host)
	if err != nil {
		return nil, err
	}
	return map[string]interface{}{
		"agents": result.Agents,
		"method": result.Method,
		"host":   host,
	}, nil
}

/*
 * ListFleetAgents 汇总所有已保存主机的 agent 状态。
 *
 * 前端每 6 秒拉一次。为了不卡界面，并发扫描所有主机，
 * 单个主机失败不影响其它主机。
 */
func (a *App) ListFleetAgents() (interface{}, error) {
	data := store.LoadSessions()

	type hostResult struct {
		Host   string
		Label  string
		OK     bool
		Error  string
		Agents []agent.RemoteAgent
		Method string
	}

	// 去重：同一主机可能有多个会话配置
	seen := make(map[string]bool)
	var hosts []store.Session
	for _, s := range data.Sessions {
		if s.Host == "" || seen[s.Host] {
			continue
		}
		seen[s.Host] = true
		hosts = append(hosts, s)
	}

	results := make([]hostResult, len(hosts))
	done := make(chan int, len(hosts))

	for i, s := range hosts {
		go func(idx int, sess store.Session) {
			r := hostResult{Host: sess.Host, Label: sess.Name}
			res, err := a.scanSession(sess)
			if err != nil {
				r.OK = false
				r.Error = err.Error()
			} else {
				r.OK = true
				r.Agents = res.Agents
				r.Method = res.Method
			}
			results[idx] = r
			done <- idx
		}(i, s)
	}

	// 等所有扫描完成（最多 30 秒）
	timeout := time.After(30 * time.Second)
	for i := 0; i < len(hosts); i++ {
		select {
		case <-done:
		case <-timeout:
			// 超时了，返回已完成的部分
			i = len(hosts)
		}
	}

	// 组装输出
	out := make([]map[string]interface{}, 0, len(results))
	for _, r := range results {
		if r.Host == "" {
			continue // 没扫到（超时）
		}
		out = append(out, map[string]interface{}{
			"host":   r.Host,
			"label":  r.Label,
			"ok":     r.OK,
			"error":  r.Error,
			"agents": r.Agents,
			"method": r.Method,
		})
	}

	return map[string]interface{}{
		"hosts":     out,
		"hostCount": len(out),
	}, nil
}

/* scanHost 扫描单台主机（用第一个匹配的会话配置） */
func (a *App) scanHost(host string) (agent.ScanResult, error) {
	data := store.LoadSessions()
	for _, s := range data.Sessions {
		if s.Host == host {
			return a.scanSession(s)
		}
	}
	return agent.ScanResult{}, fmt.Errorf("找不到主机 %s 的会话配置", host)
}

/* scanSession 用某个会话的配置建立临时连接并扫描 */
func (a *App) scanSession(sess store.Session) (agent.ScanResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// 建立临时连接（不复用窗格的，因为可能没开窗格）
	client, err := ssh.Dial(ctx, ssh.Config{
		Host:     sess.Host,
		Port:     sess.Port.Int(),
		Username: sess.Username,
		Auth: ssh.AuthConfig{
			Method:     sess.Auth.Method,
			Password:   sess.Auth.Password,
			KeyPath:    sess.Auth.KeyPath,
			PrivateKey: sess.Auth.PrivateKey,
			Passphrase: sess.Auth.Passphrase,
		},
		AcceptNewHostKey: sess.AcceptNewHostKey,
		Timeout:          10 * time.Second,
	}, ssh.DialOptions{
		KnownHosts: ssh.NewFileKnownHosts(ssh.DefaultKnownHostsPath()),
	})
	if err != nil {
		return agent.ScanResult{}, fmt.Errorf("%s: %w", sess.Host, err)
	}
	defer client.Close()

	// 用 RunnerFunc 包装 SSH 执行
	runner := agent.RunnerFunc(func(ctx context.Context, script string, timeout time.Duration) (string, error) {
		shell, err := client.OpenShell()
		if err != nil {
			return "", err
		}
		defer shell.Close()

		var out []byte
		done := make(chan struct{})
		go func() {
			buf := make([]byte, 8192)
			for {
				n, err := shell.Read(buf)
				if n > 0 {
					out = append(out, buf[:n]...)
				}
				if err != nil {
					close(done)
					return
				}
			}
		}()

		shell.Write([]byte(script + "\r"))
		select {
		case <-done:
		case <-time.After(timeout):
		}
		return string(out), nil
	})

	return agent.Scan(ctx, runner)
}

/*
 * ProbeHermes 诊断某台主机上的 hermes 环境。
 *
 * 返回版本、profile 列表、运行中的任务等信息。
 */
func (a *App) ProbeHermes(host string) (interface{}, error) {
	data := store.LoadSessions()
	var sess *store.Session
	for i := range data.Sessions {
		if data.Sessions[i].Host == host {
			sess = &data.Sessions[i]
			break
		}
	}
	if sess == nil {
		return nil, fmt.Errorf("找不到主机 %s", host)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	client, err := ssh.Dial(ctx, ssh.Config{
		Host:     sess.Host,
		Port:     sess.Port.Int(),
		Username: sess.Username,
		Auth: ssh.AuthConfig{
			Password: sess.Auth.Password,
			KeyPath:  sess.Auth.KeyPath,
		},
		AcceptNewHostKey: sess.AcceptNewHostKey,
		Timeout:          10 * time.Second,
	}, ssh.DialOptions{
		KnownHosts: ssh.NewFileKnownHosts(ssh.DefaultKnownHostsPath()),
	})
	if err != nil {
		return nil, err
	}
	defer client.Close()

	// 执行诊断命令
	script := `echo "@@VERSION"; ~/.local/bin/hermes --version 2>&1 | head -1; echo "@@PROFILES"; ls -1 ~/.hermes/profiles 2>/dev/null; echo "@@END"`

	shell, err := client.OpenShell()
	if err != nil {
		return nil, err
	}
	defer shell.Close()

	var out []byte
	done := make(chan struct{})
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := shell.Read(buf)
			if n > 0 {
				out = append(out, buf[:n]...)
			}
			if err != nil {
				close(done)
				return
			}
		}
	}()

	shell.Write([]byte(script + "\r"))
	select {
	case <-done:
	case <-time.After(10 * time.Second):
	}

	return map[string]interface{}{
		"host":   host,
		"output": string(out),
		"raw":    true,
	}, nil
}

// ScanAgents 强制重新扫描
func (a *App) ScanAgents(host string) (interface{}, error) {
	return a.ListLiveAgents(host)
}

// SendToAgent 给 agent 发消息（写进它的终端）
func (a *App) SendToAgent(p map[string]interface{}) error {
	paneID, _ := p["paneId"].(string)
	text, _ := p["text"].(string)
	if paneID == "" {
		return fmt.Errorf("缺少 paneId")
	}

	a.mu.RLock()
	pane := a.panes[paneID]
	a.mu.RUnlock()
	if pane == nil || pane.writer == nil {
		return fmt.Errorf("窗格 %s 不存在", paneID)
	}

	// 终端里回车是 \r
	return pane.writer([]byte(text + "\r"))
}

// StopAgent 停止 agent（发 Ctrl+C）
func (a *App) StopAgent(p map[string]interface{}) error {
	paneID, _ := p["paneId"].(string)
	a.mu.RLock()
	pane := a.panes[paneID]
	a.mu.RUnlock()
	if pane == nil || pane.writer == nil {
		return fmt.Errorf("窗格 %s 不存在", paneID)
	}
	return pane.writer([]byte{0x03}) // Ctrl+C
}

/*
 * ReportAgentStatus 接收前端上报的 agent 状态。
 *
 * 前端在终端里解析 OSC 7501（或从画面推断），把结果报回来。
 * 后端记下来，供 Ctrl+K 面板和状态推送使用。
 */
func (a *App) ReportAgentStatus(p map[string]interface{}) error {
	paneID, _ := p["paneId"].(string)
	state, _ := p["state"].(string)
	kind, _ := p["kind"].(string)

	a.mu.Lock()
	pane := a.panes[paneID]
	if pane != nil {
		pane.state = state
		if kind != "" {
			pane.profile = kind
		}
	}
	a.mu.Unlock()

	return nil
}

/* ---------------- paneState 的辅助方法 ---------------- */

/* agentProfile 返回这个窗格跑的是哪个 agent（从命令行识别） */
func (p *paneState) agentProfile() string {
	if p.profile != "" {
		return p.profile
	}
	return "hermes"
}

/* agentState 返回当前状态 */
func (p *paneState) agentState() string {
	if p.state != "" {
		return p.state
	}
	return "unknown"
}

/* ---------------- OSC 7501 解析 ---------------- */

/*
 * parseOSC7501 解析 hermes 的状态上报。
 *
 * 格式（来自 hermes_cli/terminal_notify.py）：
 *   ESC ] 7501 ; state=<状态> : app=<app> [ : kind=<类型> ] [ : msg=<base64> ] ESC \
 *
 * 状态：idle / working / done / blocked / error / clear
 * kind 只在 blocked 时出现：permission / question / auth
 */
func parseOSC7501(payload string) map[string]string {
	info := make(map[string]string)

	// 按 ":" 分段，每段是 "key=value"
	start := 0
	for i := 0; i <= len(payload); i++ {
		if i == len(payload) || payload[i] == ':' {
			part := payload[start:i]
			if eq := indexByte(part, '='); eq > 0 {
				info[part[:eq]] = part[eq+1:]
			}
			start = i + 1
		}
	}

	return info
}

func indexByte(s string, b byte) int {
	for i := 0; i < len(s); i++ {
		if s[i] == b {
			return i
		}
	}
	return -1
}

/* emitAgentState 把状态推给前端 */
func (a *App) emitAgentState(paneID, state, message string) {
	if a.ctx == nil {
		return
	}
	a.emitEvent("agent-state", map[string]interface{}{
		"paneId":  paneID,
		"state":   state,
		"message": message,
	})
}
