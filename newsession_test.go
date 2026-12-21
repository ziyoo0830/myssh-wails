package main

/*
 * 模拟前端"新建会话"的完整流程。
 *
 * 前端 configPayload() 发出的结构：
 *   {host, port, username, auth:{method,password,keyPath,passphrase},
 *    term, cols, rows, logging:{enabled}, acceptNewHostKey}
 *
 * 注意 logging 是对象 {enabled:bool}，不是布尔值。
 */

import (
	"fmt"
	"testing"
	"time"

	"myssh-wails/internal/store"
)

func TestNewSessionLikeFrontend(t *testing.T) {
	pass := testPass()
	if pass == "" {
		t.Skip("无密码")
	}

	data := store.LoadSessions()
	if len(data.Sessions) == 0 {
		t.Skip("无会话配置")
	}
	// 用已保存会话的参数，模拟"新建一个连同一台机器"的场景
	s := data.Sessions[0]

	app := newTestApp()
	paneID := fmt.Sprintf("pane_%08x", time.Now().UnixNano()&0xffffffff)

	/*
	 * 这里完全照抄前端 configPayload() 的结构，
	 * 包括 logging 是对象而不是布尔值这个坑。
	 */
	res, err := app.CreatePane(map[string]interface{}{
		"id":       paneID,
		"host":     s.Host,
		"port":     float64(s.Port.Int()),
		"username": s.Username,
		"term":     s.Term,
		"cols":     float64(120),
		"rows":     float64(40),
		"logging": map[string]interface{}{
			"enabled": false,
		},
		"acceptNewHostKey": false, // 前端新会话通常是 false
		"auth": map[string]interface{}{
			"method":     "password",
			"password":   pass,
			"keyPath":    "",
			"passphrase": "",
		},
	})
	if err != nil {
		t.Fatalf("CreatePane 失败: %v", err)
	}
	t.Logf("CreatePane: %v", res)

	defer app.ClosePane(paneID)

	// 等连接
	t.Log("等待连接…")
	var lastStatus string
	ok := false
	for i := 0; i < 40; i++ {
		time.Sleep(500 * time.Millisecond)
		st, _ := app.GetPaneStatus(map[string]interface{}{"paneId": paneID})
		lastStatus = fmt.Sprintf("%v", st)
		if i%6 == 0 {
			t.Logf("  [%ds] %s", i/2, lastStatus)
		}
		if containsStr(lastStatus, "connected") {
			ok = true
			break
		}
		if containsStr(lastStatus, "error") || containsStr(lastStatus, "closed") {
			t.Fatalf("连接失败: %s", lastStatus)
		}
	}
	if !ok {
		t.Fatalf("20 秒未连上，最后状态: %s", lastStatus)
	}
	t.Log("连接成功 ✓")

	// 等输出
	time.Sleep(1500 * time.Millisecond)
	hist, _ := app.ReadPaneHistory(map[string]interface{}{
		"paneId": paneID,
		"lines":  float64(200),
	})
	text := extractText(hist)
	t.Logf("初始输出 %d 字节", len(text))
	if len(text) < 10 {
		t.Error("没有收到终端输出")
	}

	// 执行命令（模拟前端 input 消息）
	if err := app.WritePane(map[string]interface{}{
		"id":   paneID,
		"data": "echo NEW_SESSION_OK\r",
	}); err != nil {
		t.Fatalf("WritePane 失败: %v", err)
	}

	found := false
	for i := 0; i < 20; i++ {
		time.Sleep(300 * time.Millisecond)
		h, _ := app.ReadPaneHistory(map[string]interface{}{
			"paneId": paneID,
			"lines":  float64(200),
		})
		if containsStr(extractText(h), "NEW_SESSION_OK") {
			found = true
			break
		}
	}
	if !found {
		t.Error("命令没有回显")
	} else {
		t.Log("命令执行成功 ✓")
	}
}

/*
 * TestLoggingObjectShape 验证 logging 是对象时不会 panic。
 *
 * 前端发的是 {enabled:bool}，如果后端当成 bool 读，
 * boolVal 会返回 false（不 panic），但语义可能不对。
 */
func TestLoggingObjectShape(t *testing.T) {
	// 对象形式
	m1 := map[string]interface{}{"logging": map[string]interface{}{"enabled": true}}
	if v := boolVal(m1, "logging"); v {
		t.Error("logging 是对象时 boolVal 应返回 false（类型不匹配）")
	}

	// 布尔形式
	m2 := map[string]interface{}{"logging": true}
	if !boolVal(m2, "logging") {
		t.Error("logging 是布尔时 boolVal 应返回 true")
	}
	t.Log("logging 两种形态都能安全读取")
}

/* TestAcceptNewHostKeyDefault 验证主机密钥的 TOFU 缺省 */
func TestAcceptNewHostKeyDefault(t *testing.T) {
	cases := []struct {
		name string
		m    map[string]interface{}
		want bool
	}{
		{"缺省", map[string]interface{}{}, true},
		{"显式 true", map[string]interface{}{"acceptNewHostKey": true}, true},
		{"显式 false", map[string]interface{}{"acceptNewHostKey": false}, false},
		{"嵌在 config 里", map[string]interface{}{
			"config": map[string]interface{}{"acceptNewHostKey": false},
		}, false},
	}
	for _, c := range cases {
		got := acceptNewHostKey(c.m)
		if got != c.want {
			t.Errorf("%s: 期望 %v，实际 %v", c.name, c.want, got)
		} else {
			t.Logf("%s → %v ✓", c.name, got)
		}
	}
}
