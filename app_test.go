package main

/*
 * App 层集成测试。
 *
 * 放在根包里，能直接调用 NewApp() 和所有未导出方法。
 * 用真实 SSH 服务器验证完整链路。
 *
 * 运行：
 *   go test -run TestApp -v .
 */

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"myssh-wails/internal/store"
)

/* testPass 从环境变量或 sessions.json 取密码 */
func testPass() string {
	if p := os.Getenv("MYSSH_TEST_PASS"); p != "" {
		return p
	}
	data := store.LoadSessions()
	if len(data.Sessions) > 0 {
		return data.Sessions[0].Auth.Password
	}
	return ""
}

func newTestApp() *App {
	// 关掉事件推送：Wails 的 EventsEmit 在测试环境会终止进程
	eventsDisabled = true
	app := NewApp()
	app.ctx = context.Background()
	app.initPaneManager()
	return app
}

/* ---------- 会话接口 ---------- */

func TestAppSessions(t *testing.T) {
	app := newTestApp()

	res, err := app.ListSessions()
	if err != nil {
		t.Fatalf("ListSessions 失败: %v", err)
	}
	m, ok := res.(map[string]interface{})
	if !ok {
		t.Fatalf("返回类型不对: %T", res)
	}
	if m["sessions"] == nil {
		t.Error("缺少 sessions 字段")
	}
	t.Logf("会话数据: %v", m)
}

func TestAppSettings(t *testing.T) {
	app := newTestApp()

	orig, err := app.GetSettings()
	if err != nil {
		t.Fatalf("GetSettings 失败: %v", err)
	}

	// 改成 dark
	if err := app.SetSettings(map[string]interface{}{"theme": "dark"}); err != nil {
		t.Fatalf("SetSettings 失败: %v", err)
	}

	back, err := app.GetSettings()
	if err != nil {
		t.Fatalf("再次 GetSettings 失败: %v", err)
	}
	if !strings.Contains(fmt.Sprintf("%v", back), "dark") {
		t.Errorf("设置没生效: %v", back)
	}

	// 恢复
	app.SetSettings(map[string]interface{}{"theme": "system"})
	t.Logf("原设置: %v", orig)
}

/* ---------- agent 接口 ---------- */

func TestAppAgents(t *testing.T) {
	app := newTestApp()

	res, err := app.ListAgents()
	if err != nil {
		t.Fatalf("ListAgents 失败: %v", err)
	}
	t.Logf("ListAgents: %v", res)
}

func TestAppFleet(t *testing.T) {
	app := newTestApp()

	if testPass() == "" {
		t.Skip("无密码，跳过")
	}

	res, err := app.ListFleetAgents()
	if err != nil {
		t.Fatalf("ListFleetAgents 失败: %v", err)
	}
	t.Logf("ListFleetAgents: %v", res)
}

/* ---------- 真实 SSH 窗格 ---------- */

func TestAppRealPane(t *testing.T) {
	pass := testPass()
	if pass == "" {
		t.Skip("无密码，跳过")
	}

	data := store.LoadSessions()
	if len(data.Sessions) == 0 {
		t.Skip("无会话配置，跳过")
	}
	s := data.Sessions[0]

	app := newTestApp()
	paneID := "test-pane-" + fmt.Sprint(time.Now().UnixNano())

	/*
	 * 创建窗格。OpenPane 是异步的（内部起 goroutine 连接），
	 * 所以这里立即返回，连接在后台进行。
	 */
	_, err := app.CreatePane(map[string]interface{}{
		"id":       paneID,
		"host":     s.Host,
		"port":     float64(s.Port.Int()),
		"username": s.Username,
		"term":     "xterm-256color",
		"cols":     float64(120),
		"rows":     float64(40),
		"auth": map[string]interface{}{
			"password": pass,
		},
	})
	if err != nil {
		t.Fatalf("CreatePane 失败: %v", err)
	}
	t.Logf("窗格已创建: %s", paneID)

	// 无论如何都要关闭窗格，避免测试挂住
	defer func() {
		app.ClosePane(paneID)
		t.Log("窗格已关闭")
	}()

	// 等连接建立（最多 15 秒）
	var status interface{}
	for i := 0; i < 15; i++ {
		time.Sleep(1 * time.Second)
		st, _ := app.GetPaneStatus(map[string]interface{}{"paneId": paneID})
		status = st
		if fmt.Sprintf("%v", st) != "" && !strings.Contains(fmt.Sprintf("%v", st), "offline") {
			break
		}
	}

	// 查状态
	st, err := app.GetPaneStatus(map[string]interface{}{"paneId": paneID})
	if err != nil {
		t.Fatalf("GetPaneStatus 失败: %v", err)
	}
	t.Logf("窗格状态: %v", st)

	// 写命令
	if err := app.WritePane(map[string]interface{}{
		"id":   paneID,
		"data": "echo APPTEST_MARKER\r",
	}); err != nil {
		t.Logf("WritePane 失败（可能未连上）: %v", err)
		return
	}

	time.Sleep(3 * time.Second)

	// 读历史
	hist, err := app.ReadPaneHistory(map[string]interface{}{
		"paneId": paneID,
		"lines":  float64(100),
	})
	if err != nil {
		t.Logf("ReadPaneHistory 失败: %v", err)
		return
	}
	text := fmt.Sprintf("%v", hist)
	t.Logf("历史长度: %d 字节", len(text))

	if len(text) < 10 {
		t.Error("历史内容太少")
	}
	_ = status
}

/* ---------- 远程扫描 ---------- */

func TestAppRemoteScan(t *testing.T) {
	pass := testPass()
	if pass == "" {
		t.Skip("无密码，跳过")
	}

	data := store.LoadSessions()
	if len(data.Sessions) == 0 {
		t.Skip("无会话配置，跳过")
	}

	app := newTestApp()
	host := data.Sessions[0].Host

	res, err := app.ListLiveAgents(host)
	if err != nil {
		t.Fatalf("ListLiveAgents 失败: %v", err)
	}
	t.Logf("扫描 %s: %v", host, res)
}

/* ---------- 主机密钥 ---------- */

func TestAppKnownHosts(t *testing.T) {
	app := newTestApp()

	res, err := app.ListKnownHosts()
	if err != nil {
		t.Fatalf("ListKnownHosts 失败: %v", err)
	}
	t.Logf("已知主机: %v", res)
}

/* ---------- Hermes 诊断 ---------- */

func TestAppProbeHermes(t *testing.T) {
	if testPass() == "" {
		t.Skip("无密码，跳过")
	}

	data := store.LoadSessions()
	if len(data.Sessions) == 0 {
		t.Skip("无会话配置，跳过")
	}

	app := newTestApp()
	host := data.Sessions[0].Host

	res, err := app.ProbeHermes(host)
	if err != nil {
		t.Fatalf("ProbeHermes 失败: %v", err)
	}
	t.Logf("Hermes 诊断: %v", res)
}
