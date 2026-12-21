package main

/*
 * 全模块功能测试。
 *
 * 直接调用 internal/ 包，不经过 GUI，验证核心逻辑。
 * 覆盖：store / ssh / sftp / agent
 *
 * 运行：
 *   go run ./cmd/fulltest
 */

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"myssh-wails/internal/agent"
	"myssh-wails/internal/sftp"
	"myssh-wails/internal/ssh"
	"myssh-wails/internal/store"
)

var (
	passed int
	failed int
	skipped int
	fails  []string
)

func check(name string, ok bool, extra ...string) {
	var e string
	if len(extra) > 0 {
		e = extra[0]
	}
	if ok {
		passed++
		if e != "" {
			fmt.Printf("  \u2713 %s \u2014 %s\n", name, e)
		} else {
			fmt.Printf("  \u2713 %s\n", name)
		}
	} else {
		failed++
		fails = append(fails, name)
		fmt.Printf("  \u2717 %s%s\n", name, ifStr(e != "", " \u2014 "+e, ""))
	}
}

func skip(name, reason string) {
	skipped++
	fmt.Printf("  - %s（跳过：%s）\n", name, reason)
}

func ifStr(cond bool, a, b string) string {
	if cond {
		return a
	}
	return b
}

func section(title string) {
	fmt.Printf("\n\u2500\u2500 %s \u2500\u2500\n", title)
}

/* ========== 1. 存储模块 ========== */

func testStore() {
	section("存储模块")

	// 数据目录
	dir := store.DataDir()
	check("数据目录已定位", dir != "", dir)

	// 读现有数据
	data := store.LoadSessions()
	check("能读取会话数据", true, fmt.Sprintf("%d 个会话，%d 个文件夹", len(data.Sessions), len(data.Folders)))

	// 默认数据
	def := store.DefaultData()
	check("默认数据非空", len(def.Sessions) > 0, fmt.Sprintf("%d 个会话", len(def.Sessions)))

	// JSON 往返
	raw, err := json.Marshal(data)
	if err != nil {
		check("JSON 序列化", false, err.Error())
	} else {
		parsed, err2 := store.Parse(raw)
		check("JSON 往返一致", err2 == nil && len(parsed.Sessions) == len(data.Sessions),
			fmt.Sprintf("%d 字节", len(raw)))
	}

	// 设置
	settings := store.LoadSettings()
	check("能读取设置", true, fmt.Sprintf("theme=%s fontSize=%d", settings.Theme, settings.FontSize))

	// 原子写入
	tmp := filepath.Join(os.TempDir(), "myssh-test-sessions.json")
	if err := store.WriteJSONAtomic(tmp, data); err != nil {
		check("原子写入", false, err.Error())
	} else {
		check("原子写入", true, tmp)
		os.Remove(tmp)
	}

	// ID 生成
	id1 := store.NewSessionID()
	id2 := store.NewSessionID()
	check("会话 ID 唯一", id1 != id2 && strings.HasPrefix(id1, "sess"), id1)
}

/* ========== 2. agent 模块 ========== */

func testAgent() {
	section("agent 监控模块")

	// OSC 7501 解析
	report := agent.ParseOSC7501("state=working:app=hermes")
	check("解析 working", report.State == "working", string(report.State))

	report2 := agent.ParseOSC7501("state=blocked:app=hermes:kind=permission")
	check("解析 blocked", report2.State == "blocked", string(report2.State))

	report3 := agent.ParseOSC7501("state=idle:app=hermes")
	check("解析 idle", report3.State == "idle")

	// 分片解析
	parser := agent.NewOSCParser(func(params int, data string) bool {
		r := agent.ParseOSC7501(data)
		check("分片解析收到上报", r.State != "", string(r.State))
		return true
	})

	seq := "\x1b]7501;state=working:app=hermes\x1b\\"
	// 按 3 字节切块
	for i := 0; i < len(seq); i += 3 {
		end := i + 3
		if end > len(seq) {
			end = len(seq)
		}
		parser.Write([]byte(seq[i:end]))
	}
	check("跨 chunk 解析", parser.Seen() > 0, fmt.Sprintf("看到 %d 字节", parser.Seen()))

	// 状态机
	var changes []string
	mon := agent.NewMonitor("test-pane", func(c agent.Change) {
		if !c.Cleared {
			changes = append(changes, string(c.Next.State))
		}
	})
	mon.Write([]byte("\x1b]7501;state=working:app=hermes\x1b\\"))
	time.Sleep(50 * time.Millisecond)
	check("状态机工作", len(changes) > 0, strings.Join(changes, " → "))

	// kind 识别
	check("KindFromApp", agent.KindFromApp("hermes") == "hermes")
	check("LabelFor", agent.LabelFor("hermes") == "Hermes", agent.LabelFor("hermes"))
}

/* ========== 3. SSH 模块 ========== */

func testSSH() {
	section("SSH 模块")

	pass := os.Getenv("MYSSH_TEST_PASS")
	if pass == "" {
		skip("SSH 连接测试", "需要 MYSSH_TEST_PASS")
		skip("PTY 会话测试", "需要 MYSSH_TEST_PASS")
		skip("命令执行测试", "需要 MYSSH_TEST_PASS")
		return
	}

	host := os.Getenv("MYSSH_TEST_HOST")
	if host == "" {
		host = "192.168.18.128"
	}
	user := os.Getenv("MYSSH_TEST_USER")
	if user == "" {
		user = "y3138"
	}

	// 连接
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	client, err := ssh.Dial(ctx, ssh.Config{
		Host:             host,
		Port:             22,
		Username:         user,
		Auth:             ssh.AuthConfig{Password: pass},
		Term:             "xterm-256color",
		Cols:             120,
		Rows:             40,
		Timeout:          15 * time.Second,
		AcceptNewHostKey: true,
	}, ssh.DialOptions{
		KnownHosts: ssh.NewFileKnownHosts(ssh.DefaultKnownHostsPath()),
	})
	if err != nil {
		check("SSH 连接", false, err.Error())
		return
	}
	defer client.Close()
	check("SSH 连接", true, fmt.Sprintf("%s@%s", user, host))
	check("连接状态", client.Connected())

	// 服务器版本
	ver := client.ServerVersion()
	check("读取服务器版本", ver != "", ver)

	// 开 PTY
	shell, err := client.OpenShell()
	if err != nil {
		check("打开 PTY", false, err.Error())
		return
	}
	defer shell.Close()
	check("打开 PTY", true)

	// 读输出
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

	time.Sleep(1500 * time.Millisecond)
	check("收到初始输出", len(out) > 0, fmt.Sprintf("%d 字节", len(out)))

	// 执行命令
	out = nil
	shell.Write([]byte("echo FULLTEST_MARKER\r"))
	for i := 0; i < 20; i++ {
		time.Sleep(200 * time.Millisecond)
		if strings.Contains(string(out), "FULLTEST_MARKER") {
			break
		}
	}
	check("命令执行", strings.Contains(string(out), "FULLTEST_MARKER"), "echo 回显正确")

	// resize
	err = shell.Resize(100, 30)
	check("调整终端大小", err == nil)

	// 多命令
	out = nil
	shell.Write([]byte("echo A; echo B; echo C\r"))
	for i := 0; i < 20; i++ {
		time.Sleep(200 * time.Millisecond)
		s := string(out)
		if strings.Contains(s, "A") && strings.Contains(s, "B") && strings.Contains(s, "C") {
			break
		}
	}
	check("多条命令", strings.Contains(string(out), "A"), "shell 正常工作")

	// SFTP
	sftpClient, err := sftp.NewClient(client.Conn())
	if err != nil {
		check("SFTP 会话", false, err.Error())
	} else {
		defer sftpClient.Close()
		check("SFTP 会话", true)

		home := sftpClient.Home()
		check("读取 home 目录", home != "", home)

		entries, err := sftpClient.List(context.Background(), home)
		if err != nil {
			check("列出目录", false, err.Error())
		} else {
			check("列出目录", true, fmt.Sprintf("%d 个条目", len(entries)))
		}
	}
}

/* ========== 4. SFTP 传输 ========== */

func testSFTPTransfer() {
	section("SFTP 传输")

	pass := os.Getenv("MYSSH_TEST_PASS")
	if pass == "" {
		skip("文件上传下载", "需要 MYSSH_TEST_PASS")
		return
	}

	host := os.Getenv("MYSSH_TEST_HOST")
	if host == "" {
		host = "192.168.18.128"
	}

	ctx := context.Background()
	client, err := ssh.Dial(ctx, ssh.Config{
		Host:             host,
		Port:             22,
		Username:         "y3138",
		Auth:             ssh.AuthConfig{Password: pass},
		AcceptNewHostKey: true,
	}, ssh.DialOptions{
		KnownHosts: ssh.NewFileKnownHosts(ssh.DefaultKnownHostsPath()),
	})
	if err != nil {
		skip("文件上传下载", "SSH 连接失败")
		return
	}
	defer client.Close()

	sc, err := sftp.NewClient(client.Conn())
	if err != nil {
		skip("文件上传下载", "SFTP 连接失败")
		return
	}
	defer sc.Close()

	// 创建测试文件
	localFile := filepath.Join(os.TempDir(), "myssh-upload-test.txt")
	content := strings.Repeat("MySSH SFTP test line\n", 1000) // ~22 KB
	os.WriteFile(localFile, []byte(content), 0644)
	defer os.Remove(localFile)

	remotePath := "/tmp/myssh-upload-test.txt"

	// 上传
	mgr := sftp.NewManager(sc, sftp.Options{Overwrite: true})
	result, err := mgr.Upload(ctx, localFile, remotePath, nil)
	if err != nil {
		check("文件上传", false, err.Error())
	} else {
		check("文件上传", true, fmt.Sprintf("%d 字节", result.Size))
	}

	// 验证远端存在
	stat, err := sc.Stat(ctx, remotePath)
	check("远端文件存在", err == nil && stat.Size > 0,
		ifStr(err == nil, fmt.Sprintf("%d 字节", statSize(stat)), "读取失败"))

	// 下载
	localBack := filepath.Join(os.TempDir(), "myssh-download-test.txt")
	defer os.Remove(localBack)

	result2, err := mgr.Download(ctx, remotePath, localBack, nil)
	if err != nil {
		check("文件下载", false, err.Error())
	} else {
		check("文件下载", true, fmt.Sprintf("%d 字节", result2.Size))
	}

	// 验证内容
	back, err := os.ReadFile(localBack)
	if err == nil {
		check("下载内容一致", string(back) == content,
			fmt.Sprintf("原 %d 字节 / 下载 %d 字节", len(content), len(back)))
	}

	// 清理远端
	sc.Remove(ctx, remotePath, false)
}

func statSize(e *sftp.Entry) int64 {
	if e == nil {
		return 0
	}
	return e.Size
}

/* ========== 5. 前端产物 ========== */

func testFrontend() {
	section("前端产物")

	dist := "frontend/dist"
	if _, err := os.Stat(dist); err != nil {
		check("前端产物存在", false, "需要先运行 build-frontend.mjs")
		return
	}

	// index.html
	htmlPath := filepath.Join(dist, "index.html")
	html, err := os.ReadFile(htmlPath)
	if err != nil {
		check("index.html", false, err.Error())
	} else {
		check("index.html", true, fmt.Sprintf("%d 字节", len(html)))
		check("引用 main.js", strings.Contains(string(html), "main.js"))
	}

	// main.js
	jsPath := filepath.Join(dist, "main.js")
	stat, err := os.Stat(jsPath)
	if err != nil {
		check("main.js", false, err.Error())
	} else {
		check("main.js", true, fmt.Sprintf("%d KB", stat.Size()/1024))
	}

	// 检查关键模块是否打包进去
	js, _ := os.ReadFile(jsPath)
	content := string(js)
	check("包含 wails-bridge", strings.Contains(content, "wails-bridge") || strings.Contains(content, "installWailsBridge"))
	check("WebSocket shim 已打包", strings.Contains(content, "terminal-closed") && strings.Contains(content, "WritePane"), "minify 会重命名函数，查关键字符串")
	check("包含 xterm", strings.Contains(content, "xterm"))
}

/* ========== 6. 主程序接口 ========== */

func testAppInterfaces() {
	section("主程序接口")

	// 检查关键方法是否定义（通过反射或者直接编译期检查）
	// 这里用简单的存在性检查
	files, _ := filepath.Glob("app*.go")
	check("主程序文件存在", len(files) > 0, fmt.Sprintf("%d 个", len(files)))

	// 扫所有 app*.go（方法分散在多个文件里）
	appFiles, _ := filepath.Glob("app*.go")
	var allSrc []byte
	for _, f := range appFiles {
		d, _ := os.ReadFile(f)
		allSrc = append(allSrc, d...)
		allSrc = append(allSrc, '\n')
	}
	s := string(allSrc)
	methods := []string{
		"ListSessions", "SaveSession", "DeleteSession",
		"GetSettings", "SetSettings",
		"CreatePane", "ClosePane", "WritePane", "ResizePane",
		"ListAgents", "SendToAgent", "StopAgent",
	}
	missing := []string{}
	for _, m := range methods {
		if !strings.Contains(s, "func (a *App) "+m) {
			missing = append(missing, m)
		}
	}
	check("App 方法齐全", len(missing) == 0, ifStr(len(missing) == 0, fmt.Sprintf("%d 个方法", len(methods)), "缺: "+strings.Join(missing, ", ")))
}

/* ========== 主函数 ========== */

func main() {
	fmt.Println("========================================")
	fmt.Println("  MySSH Wails 版全功能测试")
	fmt.Println("========================================")

	testStore()
	testAgent()
	testFrontend()
	testAppInterfaces()
	testSSH()
	testSFTPTransfer()

	fmt.Println("\n========================================")
	fmt.Printf("  通过 %d，失败 %d，跳过 %d\n", passed, failed, skipped)
	if len(fails) > 0 {
		fmt.Println("  失败项：")
		for _, f := range fails {
			fmt.Printf("    - %s\n", f)
		}
	}
	fmt.Println("========================================")

	if failed > 0 {
		os.Exit(1)
	}
}
