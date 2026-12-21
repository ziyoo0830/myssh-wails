package main

import (
	"myssh-wails/internal/agent"
)

/*
 * agent 监控接线。
 *
 * internal/agent 提供：
 *   - OSCParser：从终端字节流里解析 OSC 7501 上报（能处理跨 chunk 的序列）
 *   - Machine：状态机（含 working→done 的 1.2 秒防抖）
 *   - Monitor：把两者串起来，状态变化时回调
 *
 * 每个窗格一个 Monitor，终端数据到达时喂给它。
 */

/* newMonitor 给窗格创建 agent 监控器 */
func (a *App) newMonitor(paneID string) *agent.Monitor {
	return agent.NewMonitor(paneID, func(c agent.Change) {
		// 被清除（agent 退出）：状态归为 unknown
		if c.Cleared {
			a.mu.Lock()
			if p := a.panes[paneID]; p != nil {
				p.state = ""
				p.message = ""
			}
			a.mu.Unlock()
			a.emitAgentState(paneID, "unknown", "")
			return
		}

		snap := c.Next

		a.mu.Lock()
		if p := a.panes[paneID]; p != nil {
			p.state = string(snap.State)
			p.message = snap.Message
			// Kind 是 agent 类型（hermes / claude …），Label 是显示名
			if snap.Label != "" {
				p.profile = snap.Label
			} else if snap.Kind != "" {
				p.profile = snap.Kind
			}
		}
		a.mu.Unlock()

		a.emitAgentState(paneID, string(snap.State), snap.Message)
	})
}

/* feedMonitor 把终端输出喂给监控器 */
func (p *paneState) feedMonitor(mon *agent.Monitor, data []byte) {
	if mon != nil {
		mon.Write(data)
	}
}
