package main

/*
 * 模拟前端 WebSocket 协议的完整调用流程。
 *
 * 前端 wails-socket.js 会这样调：
 *   send({type:'create', config, cols, rows})
 *     → app.CreatePane({id, host, port, username, term, cols, rows, auth})
 *     → 订阅 terminal:<id> / terminal-closed:<id> / pane-status
 *
 * 这个测试直接调 CreatePane，验证：
 *   1. 不报错
 *   2. 能收到终端输出
 *   3. 能执行命令
 */

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"myssh-wails/internal/store"
)

/* 记录事件 */
type recorder struct {
	mu     sync.Mutex
	data   []byte
	events []string
}

func (r *recorder) addData(b []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.data = append(r.data, b...)
}

func (r *recorder) addEvent(e string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, e)
}

func (r *recorder) text() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return string(r.data)
}

func (r *recorder) evs() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]string, len(r.events))
	copy(out, r.events)
	return out
}

func (r *recorder) reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.data = nil
}

/*
 * TestCreatePaneLikeFrontend 完全模拟前端的调用方式。
 */
func TestCreatePaneLikeFrontend(t *testing.T) {
	pass := testPass()
	if pass == "" {
		t.Skip("无密码")
	}

	data := store.LoadSessions()
	if len(data.Sessions) == 0 {
		t.Skip("无会话配置")
	}
	s := data.Sessions[0]

	app := newTestApp()
	rec := &recorder{}

	/*
	 * 前端生成的 paneId 长这样（wails-socket.js 里）：
	 *   pane_ + 8 位十六进制
	 */
	paneID := fmt.Sprintf("pane_%08x", time.Now().UnixNano()&0xffffffff)

	// 这正是前端 CreatePane 传的参数
	res, err := app.CreatePane(map[string]interface{}{
		"id":       paneID,
		"host":     s.Host,
		"port":     float64(s.Port.Int()),
		"username": s.Username,
		"term":     "xterm-256color",
		"cols":     float64(120),
		"rows":     float64(40),
		"name":     s.Name,
		"auth": map[string]interface{}{
			"method":   "password",
			"password": pass,
		},
	})
	if err != nil {
		t.Fatalf("CreatePane 失败: %v", err)
	}
	t.Logf("CreatePane 返回: %v", res)

	/*
	 * 前端会订阅这些事件。测试里直接轮询 GetPaneStatus + ReadPaneHistory
	 * 来模拟事件推送的效果。
	 */
	defer app.ClosePane(paneID)

	// 等连接建立
	t.Log("等待连接…")
	connected := false
	for i := 0; i < 40; i++ {
		time.Sleep(500 * time.Millisecond)
		st, _ := app.GetPaneStatus(map[string]interface{}{"paneId": paneID})
		status := fmt.Sprintf("%v", st)
		if i%4 == 0 {
			t.Logf("  [%ds] %s", i/2, status)
		}
		if containsStr(status, "connected") {
			connected = true
			break
		}
		if containsStr(status, "error") || containsStr(status, "closed") {
			t.Fatalf("连接失败: %s", status)
		}
	}
	if !connected {
		t.Fatalf("20 秒内未连上")
	}
	t.Log("已连接 ✓")

	// 读历史（应该有提示符）
	hist, err := app.ReadPaneHistory(map[string]interface{}{
		"paneId": paneID,
		"lines":  float64(200),
	})
	if err != nil {
		t.Logf("ReadPaneHistory 失败: %v", err)
	} else {
		text := extractText(hist)
		t.Logf("历史内容 (%d 字节): %q", len(text), truncate(text, 200))
		if len(text) < 5 {
			t.Error("历史为空，终端没收到任何输出")
		}
	}

	// 执行命令
	if err := app.WritePane(map[string]interface{}{
		"id":   paneID,
		"data": "echo FRONTEND_SIM_OK\r",
	}); err != nil {
		t.Fatalf("WritePane 失败: %v", err)
	}

	// 等回显
	found := false
	for i := 0; i < 20; i++ {
		time.Sleep(300 * time.Millisecond)
		h, _ := app.ReadPaneHistory(map[string]interface{}{
			"paneId": paneID,
			"lines":  float64(200),
		})
		if containsStr(extractText(h), "FRONTEND_SIM_OK") {
			found = true
			break
		}
	}
	if found {
		t.Log("命令执行成功 ✓")
	} else {
		t.Error("没收到命令回显")
	}

	_ = rec
}

func containsStr(haystack, needle string) bool {
	if len(needle) == 0 {
		return true
	}
	for i := 0; i+len(needle) <= len(haystack); i++ {
		if haystack[i:i+len(needle)] == needle {
			return true
		}
	}
	return false
}

/* extractText 从 ReadPaneHistory 的返回值里取出 text 字段 */
func extractText(v interface{}) string {
	if m, ok := v.(map[string]interface{}); ok {
		if s, ok := m["text"].(string); ok {
			return s
		}
	}
	return fmt.Sprintf("%v", v)
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

var _ = context.Background
