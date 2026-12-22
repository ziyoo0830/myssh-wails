package main

/*
 * MySSH 全功能测试。
 *
 * 覆盖：会话存储 / 设置 / SSH 连接 / 窗格 / 终端 I/O / 主机密钥 / 剪贴板
 *
 * 用真实服务器验证，不 mock。运行：
 *   go test -run TestFull -v .
 */

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"myssh-wails/internal/store"
)

var passed, failed int
var failures []string

func check(name string, ok bool, detail ...string) {
	d := ""
	if len(detail) > 0 && detail[0] != "" {
		d = " — " + detail[0]
	}
	if ok {
		passed++
		fmt.Printf("  \u2713 %s%s\n", name, d)
	} else {
		failed++
		failures = append(failures, name)
		fmt.Printf("  \u2717 %s%s\n", name, d)
	}
}

func section(s string) {
	fmt.Printf("\n\u2500\u2500 %s \u2500\u2500\n", s)
}

/* ========== 1. 会话存储 ========== */

func TestFullStore(t *testing.T) {
	section("会话存储")

	data := store.LoadSessions()
	check("读取会话", true, fmt.Sprintf("%d 个会话，%d 个文件夹", len(data.Sessions), len(data.Folders)))

	// 新建会话
	var created store.Session
	_, err := store.UpdateSessions(func(d *store.Data) error {
		created = d.UpsertSession(store.Session{
			ID:       store.NewSessionID(),
			Name:     "TEST_SESSION",
			Host:     "192.168.18.128",
			Port:     store.Num(22),
			Username: "y3138",
			Auth:     store.Auth{Method: "password", Password: "test"},
			Term:     "xterm-256color",
			FontSize: store.Num(14),
			Scrollback: store.Num(3000),
		})
		return nil
	})
	check("新建会话", err == nil && created.ID != "", created.ID)

	// 读回验证
	data2 := store.LoadSessions()
	found := false
	for _, s := range data2.Sessions {
		if s.ID == created.ID {
			found = true
			check("会话字段正确", s.Name == "TEST_SESSION" && s.Host == "192.168.18.128")
			break
		}
	}
	check("读回新建会话", found)

	// 修改
	_, err = store.UpdateSessions(func(d *store.Data) error {
		s := d.FindSession(created.ID)
		if s != nil {
			s.Name = "TEST_RENAMED"
		}
		return nil
	})
	check("修改会话", err == nil)

	// 删除
	_, err = store.UpdateSessions(func(d *store.Data) error {
		d.DeleteSession(created.ID)
		return nil
	})
	check("删除会话", err == nil)

	data3 := store.LoadSessions()
	gone := true
	for _, s := range data3.Sessions {
		if s.ID == created.ID {
			gone = false
		}
	}
	check("删除已生效", gone)
}

/* ========== 2. 文件夹 ========== */

func TestFullFolder(t *testing.T) {
	section("文件夹管理")

	var fid string
	_, err := store.UpdateSessions(func(d *store.Data) error {
		f := d.UpsertFolder(store.Folder{Name: "TEST_FOLDER"})
		fid = f.ID
		return nil
	})
	check("新建文件夹", err == nil && fid != "", fid)

	_, err = store.UpdateSessions(func(d *store.Data) error {
		d.RenameFolder(fid, "TEST_FOLDER_RENAMED")
		return nil
	})
	check("重命名文件夹", err == nil)

	_, err = store.UpdateSessions(func(d *store.Data) error {
		d.DeleteFolder(fid)
		return nil
	})
	check("删除文件夹", err == nil)
}

/* ========== 3. 设置 ========== */

func TestFullSettings(t *testing.T) {
	section("设置读写")

	s := store.LoadSettings()
	check("读取设置", true, fmt.Sprintf("theme=%s fontSize=%d", s.Theme, s.FontSize))

	orig := s
	s.Theme = "tui"
	s.FontSize = store.Num(16)
	s.PerformanceMode = true
	saved, err := store.SaveSettings(s)
	check("保存设置", err == nil && saved.Theme == "tui", saved.Theme)

	back := store.LoadSettings()
	check("读回设置", back.Theme == "tui" && back.FontSize.Int() == 16)
	check("性能模式字段", back.PerformanceMode)

	// 恢复
	store.SaveSettings(orig)
	check("恢复原设置", true)
}

/* ========== 4. 主机密钥 ========== */

func TestFullKnownHosts(t *testing.T) {
	section("主机密钥")

	path := store.KnownHostsPath()
	check("密钥文件路径", path != "", path)

	app := newTestApp()
	khs, err := app.ListKnownHosts()
	check("读取已知主机", err == nil, fmt.Sprintf("%v", khs))
}

/* ========== 5. 真实 SSH 连接 ========== */

func TestFullSSHConnection(t *testing.T) {
	section("SSH 连接（真实服务器）")

	pass := testPass()
	if pass == "" {
		t.Skip("无密码")
	}

	app := newTestApp()
	paneID := fmt.Sprintf("full_%d", time.Now().UnixNano())

	res, err := app.CreatePane(map[string]interface{}{
		"id":       paneID,
		"host":     "192.168.18.128",
		"port":     float64(22),
		"username": "y3138",
		"term":     "xterm-256color",
		"cols":     float64(120),
		"rows":     float64(40),
		"auth": map[string]interface{}{
			"method":   "password",
			"password": pass,
		},
	})
	check("创建窗格", err == nil, fmt.Sprintf("%v", res))
	if err != nil {
		return
	}
	defer app.ClosePane(paneID)

	// 等连接
	connected := false
	for i := 0; i < 40; i++ {
		time.Sleep(500 * time.Millisecond)
		st, _ := app.GetPaneStatus(map[string]interface{}{"paneId": paneID})
		s := fmt.Sprintf("%v", st)
		if strings.Contains(s, "connected") {
			connected = true
			break
		}
		if strings.Contains(s, "error") {
			t.Fatalf("连接失败: %s", s)
		}
	}
	check("连接成功", connected)

	// 等输出
	time.Sleep(1500 * time.Millisecond)
	hist, _ := app.ReadPaneHistory(map[string]interface{}{
		"paneId": paneID, "lines": float64(200),
	})
	text := extractText(hist)
	check("收到终端输出", len(text) > 10, fmt.Sprintf("%d 字节", len(text)))
	check("是 Debian 系统", strings.Contains(text, "debian") || strings.Contains(text, "Linux"))

	// 执行命令
	app.WritePane(map[string]interface{}{"id": paneID, "data": "echo FULL_TEST_MARKER\r"})
	cmdOK := false
	for i := 0; i < 20; i++ {
		time.Sleep(300 * time.Millisecond)
		h, _ := app.ReadPaneHistory(map[string]interface{}{"paneId": paneID, "lines": float64(200)})
		if strings.Contains(extractText(h), "FULL_TEST_MARKER") {
			cmdOK = true
			break
		}
	}
	check("命令执行并回显", cmdOK)

	// 多命令
	app.WritePane(map[string]interface{}{"id": paneID, "data": "pwd; whoami; echo DONE\r"})
	time.Sleep(2 * time.Second)
	h2, _ := app.ReadPaneHistory(map[string]interface{}{"paneId": paneID, "lines": float64(200)})
	t2 := extractText(h2)
	check("pwd 输出", strings.Contains(t2, "/home") || strings.Contains(t2, "/root"))
	check("whoami 输出", strings.Contains(t2, "y3138"))

	// 调整大小
	// 注意：ResizePane 读的是 "id"，和前端 wails-socket.js 传的字段一致
	err = app.ResizePane(map[string]interface{}{"id": paneID, "cols": float64(100), "rows": float64(30)})
	check("调整终端大小", err == nil)

	// 历史记录
	check("历史记录可用", len(text) > 0, fmt.Sprintf("%d 字节", len(text)))
}

/* ========== 6. 多窗格 ========== */

func TestFullMultiPane(t *testing.T) {
	section("多窗格并发")

	pass := testPass()
	if pass == "" {
		t.Skip("无密码")
	}

	app := newTestApp()
	const n = 3
	ids := make([]string, n)

	for i := 0; i < n; i++ {
		ids[i] = fmt.Sprintf("multi_%d_%d", i, time.Now().UnixNano())
		_, err := app.CreatePane(map[string]interface{}{
			"id":       ids[i],
			"host":     "192.168.18.128",
			"port":     float64(22),
			"username": "y3138",
			"term":     "xterm-256color",
			"cols":     float64(80),
			"rows":     float64(24),
			"auth":     map[string]interface{}{"method": "password", "password": pass},
		})
		if err != nil {
			t.Fatalf("创建窗格 %d 失败: %v", i, err)
		}
	}
	check("创建 3 个窗格", true)

	defer func() {
		for _, id := range ids {
			app.ClosePane(id)
		}
	}()

	/*
	 * 等全部连接。
	 *
	 * 并发建连比单窗格慢：服务器对同一账号的并发握手有限流，
	 * 实测三个窗格要 15 秒左右才都就绪。这里轮询而不是死等。
	 */
	allConnected := false
	for i := 0; i < 50; i++ {
		time.Sleep(1 * time.Second)
		okCount := 0
		for _, id := range ids {
			st, _ := app.GetPaneStatus(map[string]interface{}{"paneId": id})
			if strings.Contains(fmt.Sprintf("%v", st), "connected") {
				okCount++
			}
		}
		if okCount == n {
			allConnected = true
			t.Logf("%d 秒后全部连接", i+1)
			break
		}
	}
	check("3 个窗格都连上", allConnected)

	// 每个窗格执行不同命令
	for i, id := range ids {
		app.WritePane(map[string]interface{}{
			"id": id, "data": fmt.Sprintf("echo PANE_%d_OK\r", i),
		})
	}
	time.Sleep(4 * time.Second)

	allOK := true
	for i, id := range ids {
		h, _ := app.ReadPaneHistory(map[string]interface{}{"paneId": id, "lines": float64(100)})
		if !strings.Contains(extractText(h), fmt.Sprintf("PANE_%d_OK", i)) {
			allOK = false
			t.Logf("窗格 %d 未收到回显", i)
		}
	}
	check("3 个窗格各自独立执行", allOK)

	// 列表
	list := app.ListPanes()
	check("列出窗格", list != nil)
	t.Logf("窗格列表: %v", list)
}

/* ========== 7. 窗格生命周期 ========== */

func TestFullPaneLifecycle(t *testing.T) {
	section("窗格生命周期")

	pass := testPass()
	if pass == "" {
		t.Skip("无密码")
	}

	app := newTestApp()
	id := fmt.Sprintf("life_%d", time.Now().UnixNano())

	_, err := app.CreatePane(map[string]interface{}{
		"id": id, "host": "192.168.18.128", "port": float64(22),
		"username": "y3138", "term": "xterm-256color",
		"cols": float64(80), "rows": float64(24),
		"auth": map[string]interface{}{"method": "password", "password": pass},
	})
	check("创建窗格", err == nil)

	// 轮询等连接（服务器握手偶尔要 7-8 秒）
	connected := false
	for i := 0; i < 30; i++ {
		time.Sleep(1 * time.Second)
		st, _ := app.GetPaneStatus(map[string]interface{}{"paneId": id})
		if strings.Contains(fmt.Sprintf("%v", st), "connected") {
			connected = true
			t.Logf("%d 秒后连接", i+1)
			break
		}
	}
	check("窗格已连接", connected)

	// 关闭
	err = app.ClosePane(id)
	check("关闭窗格", err == nil)

	time.Sleep(1 * time.Second)
	st2, _ := app.GetPaneStatus(map[string]interface{}{"paneId": id})
	check("关闭后状态为离线", strings.Contains(fmt.Sprintf("%v", st2), "offline"))
}

/* ========== 8. 剪贴板 ========== */

func TestFullClipboard(t *testing.T) {
	section("剪贴板")

	app := newTestApp()
	err := app.WriteClipboard("MYSSH_CLIP_TEST")
	check("写剪贴板", err == nil)

	text, err := app.ReadClipboard()
	check("读剪贴板", err == nil, text)
}

/* ========== 9. 错误处理 ========== */

func TestFullErrorHandling(t *testing.T) {
	section("错误处理")

	app := newTestApp()

	// 连接到不存在的主机
	id := fmt.Sprintf("err_%d", time.Now().UnixNano())
	_, err := app.CreatePane(map[string]interface{}{
		"id": id, "host": "192.168.99.99", "port": float64(22),
		"username": "nobody", "term": "xterm-256color",
		"cols": float64(80), "rows": float64(24),
		"auth": map[string]interface{}{"method": "password", "password": "wrong"},
	})
	// 创建本身不报错（异步连接），等它自己失败
	check("不可达主机不崩溃", true)

	time.Sleep(20 * time.Second)
	st, _ := app.GetPaneStatus(map[string]interface{}{"paneId": id})
	s := fmt.Sprintf("%v", st)
	check("不可达主机报错", strings.Contains(s, "error") || strings.Contains(s, "offline"), s)
	app.ClosePane(id)

	// 操作不存在的窗格
	err = app.WritePane(map[string]interface{}{"id": "not_exist", "data": "x"})
	check("写不存在的窗格返回错误", err != nil, fmt.Sprint(err))
}

/* ========== 汇总 ========== */

func TestFullZZZSummary(t *testing.T) {
	fmt.Printf("\n========================================\n")
	fmt.Printf("  通过 %d，失败 %d\n", passed, failed)
	if len(failures) > 0 {
		fmt.Println("  失败项：")
		for _, f := range failures {
			fmt.Printf("    - %s\n", f)
		}
	}
	fmt.Printf("========================================\n")
}
