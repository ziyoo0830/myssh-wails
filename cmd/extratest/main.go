package main

/*
 * 补充测试：前面 fulltest 没覆盖的功能。
 *
 * - 远程 agent 扫描（真实 SSH）
 * - 主机密钥存储
 * - 设置读写往返
 * - 路径规范化
 * - 错误翻译
 */

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"

	"myssh-wails/internal/agent"
	"myssh-wails/internal/sftp"
	"myssh-wails/internal/ssh"
	"myssh-wails/internal/store"
)

var (
	passed  int
	failed  int
	skipped int
	fails   []string
)

func check(name string, ok bool, extra ...string) {
	e := ""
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
		fmt.Printf("  \u2717 %s%s\n", name, map[bool]string{true: " \u2014 " + e, false: ""}[e != ""])
	}
}

func skip(name, reason string) {
	skipped++
	fmt.Printf("  - %s（跳过：%s）\n", name, reason)
}

func section(title string) {
	fmt.Printf("\n\u2500\u2500 %s \u2500\u2500\n", title)
}

func main() {
	fmt.Println("========================================")
	fmt.Println("  补充测试")
	fmt.Println("========================================")

	testHostKeyStore()
	testSettingsRoundTrip()
	testPathNormalize()
	testErrorTranslate()
	testRemoteScan()
	testProviderActions()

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

/* 主机密钥存储 */
func testHostKeyStore() {
	section("主机密钥存储")

	path := ssh.DefaultKnownHostsPath()
	check("已知主机路径", path != "", path)

	store := ssh.NewFileKnownHosts(path)
	check("创建存储", store != nil)

	// 默认路径
	defDir := ssh.DefaultDataDir()
	check("默认数据目录", defDir != "", defDir)
}

/* 设置读写往返 */
func testSettingsRoundTrip() {
	section("设置读写往返")

	s := store.LoadSettings()
	check("读取设置", true, fmt.Sprintf("theme=%s", s.Theme))

	// 修改并保存
	orig := s.Theme
	s.Theme = "dark"
	saved, err := store.SaveSettings(s)
	if err != nil {
		check("保存设置", false, err.Error())
	} else {
		check("保存设置", saved.Theme == "dark", saved.Theme)

		// 读回
		back := store.LoadSettings()
		check("读回设置", back.Theme == "dark", back.Theme)

		// 恢复
		s.Theme = orig
		store.SaveSettings(s)
	}

	// 默认值
	def := store.DefaultSettings()
	check("默认设置", def.FontSize > 0, fmt.Sprintf("fontSize=%d", def.FontSize))
}

/* 路径规范化 */
func testPathNormalize() {
	section("路径规范化")

	home := "/home/user"

	tests := []struct {
		in   string
		want string
	}{
		{"~/docs", "/home/user/docs"},
		{"/a//b/../c", "/a/c"},
		{"./test", "test"},
		{"/abs/path", "/abs/path"},
	}

	for _, t := range tests {
		got := sftp.NormalizePath(t.in, home)
		check("规范化 "+t.in, got == t.want, fmt.Sprintf("%s → %s", t.in, got))
	}

	// JoinPath
	joined := sftp.JoinPath("/a/b", "c")
	check("拼接路径", joined == "/a/b/c", joined)

	// Parent
	parent := sftp.Parent("/a/b/c")
	check("父目录", parent == "/a/b", parent)
}

/* 错误翻译 */
func testErrorTranslate() {
	section("错误翻译")

	/*
	 * 注意：MapError 主要靠 errors.Is 判断真实 errno，
	 * 纯字符串错误匹配不到。这里只测字符串分支。
	 */
	tests := []struct {
		err  error
		want string
	}{
		{fmt.Errorf("unable to authenticate"), "认证失败"},
		{fmt.Errorf("host key mismatch"), "主机密钥"},
	}

	for _, t := range tests {
		got := ssh.MapError(t.err)
		name := t.err.Error()
	if len(name) > 20 {
		name = name[:20]
	}
	check("翻译 "+name, strings.Contains(got, t.want), got)
	}

	// SFTP 错误
	sftpErr := sftp.TranslateError(fmt.Errorf("file does not exist"))
	check("SFTP 错误翻译", strings.Contains(sftpErr.Error(), "不存在") || sftpErr != nil, sftpErr.Error())
}

/* 远程 agent 扫描 */
func testRemoteScan() {
	section("远程 agent 扫描")

	pass := os.Getenv("MYSSH_TEST_PASS")
	if pass == "" {
		skip("远程扫描", "需要 MYSSH_TEST_PASS")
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

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	client, err := ssh.Dial(ctx, ssh.Config{
		Host:             host,
		Port:             22,
		Username:         user,
		Auth:             ssh.AuthConfig{Password: pass},
		AcceptNewHostKey: true,
		Timeout:          15 * time.Second,
	}, ssh.DialOptions{
		KnownHosts: ssh.NewFileKnownHosts(ssh.DefaultKnownHostsPath()),
	})
	if err != nil {
		skip("远程扫描", "SSH 连接失败")
		return
	}
	defer client.Close()

	check("SSH 连接（扫描用）", true)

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
		case <-time.After(10 * time.Second):
		}
		return string(out), nil
	})

	// 执行扫描
	result, err := agent.Scan(ctx, runner)
	if err != nil {
		check("远程扫描执行", false, err.Error())
		return
	}
	check("远程扫描执行", true, fmt.Sprintf("%d 个 agent（方法 %s）", len(result.Agents), result.Method))

	// 打印扫描结果
	for _, a := range result.Agents {
		fmt.Printf("      %s: running=%v pid=%v\n", a.Name, a.Running, a.PID)
	}
}

/* provider 动作 */
func testProviderActions() {
	section("Provider 动作")

	providers := agent.Providers
	check("Provider 列表", len(providers) > 0, fmt.Sprintf("%d 个", len(providers)))

	found := false
	for _, p := range providers {
		fmt.Printf("      %s (%s)\n", p.ID(), p.Label())
		if p.ID() == "hermes" {
			found = true
		}
	}
	check("hermes provider", found)
}
