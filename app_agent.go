package main

import (
	"fmt"

	"github.com/wailsapp/wails/v2/pkg/runtime"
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
	// TODO: 接入 internal/agent 的扫描逻辑
	return map[string]interface{}{"agents": []interface{}{}}, nil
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
	runtime.EventsEmit(a.ctx, "agent-state", map[string]interface{}{
		"paneId":  paneID,
		"state":   state,
		"message": message,
	})
}
