package main

/*
 * 命令片段的前端接口。
 *
 * 对应 store/snippets.go 里的存储层。
 * 前端通过 window.go.main.App.ListSnippets / SaveSnippet / DeleteSnippet 调用。
 */

import (
	"fmt"
	"strings"

	"myssh-wails/internal/store"
)

// ListSnippets 返回所有命令片段。
func (a *App) ListSnippets() (interface{}, error) {
	data := store.LoadSnippets()
	return map[string]interface{}{
		"snippets": data.Snippets,
		"version":  data.Version,
	}, nil
}

/*
 * SaveSnippet 新增或更新一条片段。
 *
 * 参数：
 *   id        为空表示新增
 *   name      片段名（必填）
 *   command   命令内容（必填）
 *   folder    分组，可空
 *   sendEnter 是否自动回车执行，默认 true
 */
func (a *App) SaveSnippet(p map[string]interface{}) (interface{}, error) {
	s := store.Snippet{}

	s.ID, _ = p["id"].(string)
	s.Name, _ = p["name"].(string)
	s.Command, _ = p["command"].(string)
	s.Folder, _ = p["folder"].(string)

	// 默认自动回车：绝大多数场景是"点一下就执行"
	s.SendEnter = true
	if v, ok := p["sendEnter"].(bool); ok {
		s.SendEnter = v
	}

	saved, err := store.SaveSnippet(s)
	if err != nil {
		return nil, err
	}
	return map[string]interface{}{"snippet": saved}, nil
}

// DeleteSnippet 删除一条片段。
func (a *App) DeleteSnippet(p map[string]interface{}) (interface{}, error) {
	id, _ := p["id"].(string)
	if strings.TrimSpace(id) == "" {
		return nil, fmt.Errorf("缺少片段 id")
	}
	if err := store.DeleteSnippet(id); err != nil {
		return nil, err
	}
	return map[string]interface{}{"ok": true}, nil
}

/*
 * RunSnippet 把片段内容发到指定窗格。
 *
 * 为什么放在后端而不是前端直接 send：
 *   前端已经有 sendInput，但片段需要在"没连上的窗格"上给出
 *   明确错误，而不是静默丢弃。后端能查到窗格状态，
 *   可以回一个准确的错误给用户。
 *
 * 参数：
 *   paneId  目标窗格
 *   id      片段 id（二选一）
 *   command 直接给命令（二选一，方便"临时执行"）
 */
func (a *App) RunSnippet(p map[string]interface{}) (interface{}, error) {
	paneID, _ := p["paneId"].(string)
	if paneID == "" {
		return nil, fmt.Errorf("缺少 paneId")
	}

	command, _ := p["command"].(string)
	sendEnter := true
	if v, ok := p["sendEnter"].(bool); ok {
		sendEnter = v
	}

	// 如果给的是片段 id，就从存储里取
	if command == "" {
		id, _ := p["id"].(string)
		if id == "" {
			return nil, fmt.Errorf("缺少片段 id 或命令内容")
		}
		data := store.LoadSnippets()
		found := false
		for _, s := range data.Snippets {
			if s.ID == id {
				command = s.Command
				sendEnter = s.SendEnter
				found = true
				break
			}
		}
		if !found {
			return nil, fmt.Errorf("片段 %s 不存在", id)
		}
	}

	if a.manager == nil {
		return nil, fmt.Errorf("窗格管理器未初始化")
	}
	pane := a.manager.Get(paneID)
	if pane == nil {
		return nil, fmt.Errorf("窗格 %s 不存在", paneID)
	}
	if pane.Status() != "connected" {
		return nil, fmt.Errorf("窗格未连接，无法执行片段")
	}

	payload := command
	if sendEnter {
		payload += "\r"
	}
	if err := pane.Write([]byte(payload)); err != nil {
		return nil, fmt.Errorf("发送失败: %w", err)
	}

	return map[string]interface{}{"ok": true}, nil
}
