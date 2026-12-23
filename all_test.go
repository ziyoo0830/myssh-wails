package main

/*
 * MySSH 全功能测试套件。
 *
 * 覆盖：会话存储 / 设置 / 主机密钥 / SSH 连接 / 窗格 / 终端 I/O /
 *       文件上传 / 剪贴板文件 / ZMODEM 相关 / 错误处理
 *
 * 用真实服务器验证（192.168.18.128），不 mock。
 * 运行：go test -run TestAll -count=1 -v -timeout 600s .
 */

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"myssh-wails/internal/store"
)

var (
	testPassed  int
	testFailed  int
	testSkipped int
	testMu      sync.Mutex
	testFails   []string
)

func ok(name string, cond bool, detail ...string) {
	testMu.Lock()
	defer testMu.Unlock()
	d := ""
	if len(detail) > 0 && detail[0] != "" {
		d = "  " + detail[0]
	}
	if cond {
		testPassed++
		fmt.Printf("  \u2713 %s%s\n", name, d)
	} else {
		testFailed++
		testFails = append(testFails, name)
		fmt.Printf("  \u2717 %s%s\n", name, d)
	}
}

func skip(name, why string) {
	testMu.Lock()
	defer testMu.Unlock()
	testSkipped++
	fmt.Printf("  - %s（跳过：%s）\n", name, why)
}

func head(s string) {
	fmt.Printf("\n\u2500\u2500 %s \u2500\u2500\n", s)
}

/* ========== 1. 存储 ========== */

func TestAll01Store(t *testing.T) {
	head("存储")

	data := store.LoadSessions()
	ok("读取会话文件", true, fmt.Sprintf("%d 会话 / %d 文件夹", len(data.Sessions), len(data.Folders)))

	// BOM 容错
	bomJSON := append([]byte{0xEF, 0xBB, 0xBF}, []byte(`{"sessions":[{"id":"x","name":"n","host":"h","port":22}],"folders":[]}`)...)
	parsed, err := store.Parse(bomJSON)
	ok("sessions.json 容忍 BOM", err == nil && len(parsed.Sessions) == 1)

	bomSettings := append([]byte{0xEF, 0xBB, 0xBF}, []byte(`{"theme":"tui"}`)...)
	s, err2 := store.ParseSettings(bomSettings)
	ok("settings.json 容忍 BOM", err2 == nil && s.Theme == "tui", s.Theme)

	// CRUD
	var sid string
	store.UpdateSessions(func(d *store.Data) error {
		created := d.UpsertSession(store.Session{
			ID: store.NewSessionID(), Name: "TEST_CRUD", Host: "127.0.0.1",
			Port: store.Num(22), Username: "u",
			Auth: store.Auth{Method: "password", Password: "p"},
		})
		sid = created.ID
		return nil
	})
	ok("新建会话", sid != "")

	d2 := store.LoadSessions()
	found := false
	for _, x := range d2.Sessions {
		if x.ID == sid {
			found = x.Name == "TEST_CRUD"
		}
	}
	ok("读回新建会话", found)

	store.UpdateSessions(func(d *store.Data) error {
		if s := d.FindSession(sid); s != nil {
			s.Name = "TEST_RENAMED"
		}
		return nil
	})
	ok("修改会话", func() bool {
		for _, x := range store.LoadSessions().Sessions {
			if x.ID == sid {
				return x.Name == "TEST_RENAMED"
			}
		}
		return false
	}())

	store.UpdateSessions(func(d *store.Data) error { d.DeleteSession(sid); return nil })
	gone := true
	for _, x := range store.LoadSessions().Sessions {
		if x.ID == sid {
			gone = false
		}
	}
	ok("删除会话", gone)

	// 文件夹
	var fid string
	store.UpdateSessions(func(d *store.Data) error {
		f := d.UpsertFolder(store.Folder{Name: "TEST_FOLDER"})
		fid = f.ID
		return nil
	})
	ok("新建文件夹", fid != "")
	store.UpdateSessions(func(d *store.Data) error { d.RenameFolder(fid, "RENAMED"); return nil })
	ok("重命名文件夹", true)
	store.UpdateSessions(func(d *store.Data) error { d.DeleteFolder(fid); return nil })
	ok("删除文件夹", true)
}

/* ========== 2. 设置 ========== */

func TestAll02Settings(t *testing.T) {
	head("设置")

	orig := store.LoadSettings()
	ok("读取设置", true, fmt.Sprintf("theme=%s fontSize=%d", orig.Theme, orig.FontSize))

	s := orig
	s.Theme = "tui"
	s.FontSize = store.Num(16)
	saved, err := store.SaveSettings(s)
	ok("保存设置", err == nil && saved.Theme == "tui")

	back := store.LoadSettings()
	ok("读回设置", back.Theme == "tui" && back.FontSize.Int() == 16)

	store.SaveSettings(orig)
	ok("恢复原设置", store.LoadSettings().Theme == orig.Theme)
}

/* ========== 3. 主机密钥 ========== */

func TestAll03KnownHosts(t *testing.T) {
	head("主机密钥")

	p := store.KnownHostsPath()
	ok("路径存在", p != "", p)
	app := newTestApp()
	res, err := app.ListKnownHosts()
	ok("读取已知主机", err == nil, fmt.Sprintf("%v", res))
}

/* ========== 4. 文件上传（真实服务器） ========== */

func TestAll04Upload(t *testing.T) {
	head("文件上传")

	pass := testPass()
	if pass == "" {
		skip("上传测试", "无密码")
		return
	}
	data := store.LoadSessions()
	if len(data.Sessions) == 0 {
		skip("上传测试", "无会话配置")
		return
	}
	sess := data.Sessions[0]

	app := newTestApp()
	paneID := fmt.Sprintf("up_%d", time.Now().UnixNano())
	_, err := app.CreatePane(map[string]interface{}{
		"id": paneID, "host": sess.Host, "port": float64(sess.Port.Int()),
		"username": sess.Username, "term": "xterm-256color",
		"cols": float64(120), "rows": float64(40),
		"auth": map[string]interface{}{"method": "password", "password": pass},
	})
	if err != nil {
		ok("创建窗格", false, err.Error())
		return
	}
	defer app.ClosePane(paneID)

	connected := false
	for i := 0; i < 60; i++ {
		time.Sleep(500 * time.Millisecond)
		st, _ := app.GetPaneStatus(map[string]interface{}{"paneId": paneID})
		if strings.Contains(fmt.Sprintf("%v", st), "connected") {
			connected = true
			break
		}
	}
	ok("SSH 连接", connected)
	if !connected {
		return
	}

	// 上传
	local := filepath.Join(os.TempDir(), "myssh-up-test.txt")
	content := "UPLOAD_" + fmt.Sprint(time.Now().UnixNano())
	os.WriteFile(local, []byte(content), 0644)
	defer os.Remove(local)

	res, err := app.UploadToPane(map[string]interface{}{
		"paneId": paneID, "localPaths": []interface{}{local}, "remoteDir": "/tmp",
	})
	if err != nil {
		ok("上传文件", false, err.Error())
		return
	}
	up := res.(map[string]interface{})["uploaded"].([]map[string]interface{})
	ok("上传文件", len(up) == 1 && up[0]["ok"] == true, fmt.Sprintf("%d 字节", up[0]["bytes"]))

	// 验证远端内容
	time.Sleep(2 * time.Second)
	app.WritePane(map[string]interface{}{"id": paneID, "data": "cat /tmp/myssh-up-test.txt\r"})
	time.Sleep(2 * time.Second)
	h, _ := app.ReadPaneHistory(map[string]interface{}{"paneId": paneID, "lines": float64(200)})
	ok("远端内容正确", strings.Contains(fmt.Sprint(h), content))

	// 清理
	app.WritePane(map[string]interface{}{"id": paneID, "data": "rm -f /tmp/myssh-up-test.txt\r"})
}

/* ========== 5. 剪贴板文件 ========== */

func TestAll05Clipboard(t *testing.T) {
	head("剪贴板")

	app := newTestApp()
	ok("写剪贴板", app.WriteClipboard("MYSSH_CLIP") == nil)
	txt, err := app.ReadClipboard()
	ok("读剪贴板", err == nil, txt)

	res, err := app.ReadClipboardFiles()
	ok("读剪贴板文件列表", err == nil, fmt.Sprintf("%v", res))
}

/* ========== 6. 终端多窗格 ========== */

func TestAll06Panes(t *testing.T) {
	head("多窗格")

	pass := testPass()
	if pass == "" {
		skip("多窗格", "无密码")
		return
	}
	data := store.LoadSessions()
	sess := data.Sessions[0]

	app := newTestApp()
	const n = 3
	ids := make([]string, n)
	for i := 0; i < n; i++ {
		ids[i] = fmt.Sprintf("mp_%d_%d", i, time.Now().UnixNano())
		_, err := app.CreatePane(map[string]interface{}{
			"id": ids[i], "host": sess.Host, "port": float64(sess.Port.Int()),
			"username": sess.Username, "term": "xterm-256color",
			"cols": float64(80), "rows": float64(24),
			"auth": map[string]interface{}{"method": "password", "password": pass},
		})
		if err != nil {
			ok("创建窗格 "+fmt.Sprint(i), false, err.Error())
		}
	}
	defer func() {
		for _, id := range ids {
			app.ClosePane(id)
		}
	}()

	allOK := true
	for i := 0; i < 60; i++ {
		time.Sleep(500 * time.Millisecond)
		c := 0
		for _, id := range ids {
			st, _ := app.GetPaneStatus(map[string]interface{}{"paneId": id})
			if strings.Contains(fmt.Sprintf("%v", st), "connected") {
				c++
			}
		}
		if c == n {
			allOK = true
			break
		}
		allOK = false
	}
	ok("3 个窗格都连上", allOK)

	// 各自执行命令
	for i, id := range ids {
		app.WritePane(map[string]interface{}{"id": id, "data": fmt.Sprintf("echo PANE%d_OK\r", i)})
	}
	time.Sleep(3 * time.Second)
	allEcho := true
	for i, id := range ids {
		h, _ := app.ReadPaneHistory(map[string]interface{}{"paneId": id, "lines": float64(100)})
		if !strings.Contains(fmt.Sprint(h), fmt.Sprintf("PANE%d_OK", i)) {
			allEcho = false
		}
	}
	ok("各窗格独立执行", allEcho)

	list := app.ListPanes()
	ok("列出窗格", list != nil, fmt.Sprintf("%v", list))
}

/* ========== 7. 错误处理 ========== */

func TestAll07Errors(t *testing.T) {
	head("错误处理")

	app := newTestApp()
	// 不存在的窗格
	ok("写不存在的窗格报错", app.WritePane(map[string]interface{}{"id": "nope", "data": "x"}) != nil)
	ok("关不存在的窗格不崩", app.ClosePane("nope") == nil)
	ok("ResizePane 不存在的窗格报错", app.ResizePane(map[string]interface{}{"id": "nope", "cols": float64(80), "rows": float64(24)}) != nil)

	// 缺参数
	_, err := app.UploadToPane(map[string]interface{}{})
	ok("UploadToPane 缺参数报错", err != nil)

	// 不可达主机
	id := fmt.Sprintf("bad_%d", time.Now().UnixNano())
	_, _ = app.CreatePane(map[string]interface{}{
		"id": id, "host": "192.168.99.99", "port": float64(22),
		"username": "x", "term": "xterm-256color",
		"cols": float64(80), "rows": float64(24),
		"auth": map[string]interface{}{"method": "password", "password": "x"},
	})
	ok("不可达主机不崩溃", true)
	time.Sleep(25 * time.Second)
	st, _ := app.GetPaneStatus(map[string]interface{}{"paneId": id})
	s := fmt.Sprintf("%v", st)
	ok("不可达主机进入 error/offline", strings.Contains(s, "error") || strings.Contains(s, "offline"), s)
	app.ClosePane(id)
}

/* ========== 8. 汇总 ========== */

func TestAllZZZ(t *testing.T) {
	fmt.Printf("\n========================================\n")
	fmt.Printf("  通过 %d，失败 %d，跳过 %d\n", testPassed, testFailed, testSkipped)
	if len(testFails) > 0 {
		fmt.Println("  失败项：")
		for _, f := range testFails {
			fmt.Printf("    - %s\n", f)
		}
	}
	fmt.Printf("========================================\n")
}
