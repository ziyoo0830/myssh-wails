package main

/*
 * 文件上传逻辑测试。
 *
 * 分两部分：
 *   1. 纯逻辑（不需要网络）：命令拼装、shellQuote、错误处理
 *   2. 真实上传（需要服务器）：验证 exec session 写盘正确
 *
 * 运行：go test -run TestUpload -count=1 -v -timeout 120s .
 */

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"myssh-wails/internal/ssh"
	"myssh-wails/internal/store"
)

/* fakeRunner 记录收到的命令和 stdin，模拟远端执行 */
type fakeRunner struct {
	mu     sync.Mutex
	cmd    string
	stdin  []byte
	result *ssh.ExecResult
	err    error
	calls  int
}

func (f *fakeRunner) Exec(_ context.Context, cmd string, stdin io.Reader) (*ssh.ExecResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	f.cmd = cmd
	if stdin != nil {
		f.stdin, _ = io.ReadAll(stdin)
	}
	if f.err != nil {
		return nil, f.err
	}
	if f.result != nil {
		return f.result, nil
	}
	return &ssh.ExecResult{ExitCode: 0}, nil
}

/* ---------- 1. 命令拼装 ---------- */

func TestUploadCommandShape(t *testing.T) {
	dir := t.TempDir()
	local := filepath.Join(dir, "hello.txt")
	content := []byte("hello world\nsecond line\n")
	if err := os.WriteFile(local, content, 0644); err != nil {
		t.Fatal(err)
	}

	f := &fakeRunner{}
	n, err := uploadOneFile(f, local, "/tmp/hello.txt")
	if err != nil {
		t.Fatalf("uploadOneFile 失败: %v", err)
	}

	if n != int64(len(content)) {
		t.Errorf("返回字节数 = %d，期望 %d", n, len(content))
	}
	if !bytes.Equal(f.stdin, content) {
		t.Errorf("stdin 内容不一致：%q", string(f.stdin))
	}
	// 命令必须包含 mkdir -p 和 cat >
	if !strings.Contains(f.cmd, "mkdir -p") {
		t.Errorf("命令缺少 mkdir -p：%s", f.cmd)
	}
	if !strings.Contains(f.cmd, "cat >") {
		t.Errorf("命令缺少 cat >：%s", f.cmd)
	}
	// 路径必须被引号包住
	if !strings.Contains(f.cmd, "'/tmp/hello.txt'") {
		t.Errorf("路径没加引号：%s", f.cmd)
	}
	// 绝对不能出现 stty（那是 PTY 时代的方案）
	if strings.Contains(f.cmd, "stty") {
		t.Errorf("命令里不该有 stty：%s", f.cmd)
	}
	// 绝对不能出现 base64（新方案直接灌原始字节）
	if strings.Contains(f.cmd, "base64") {
		t.Errorf("命令里不该有 base64：%s", f.cmd)
	}
	t.Logf("命令：%s", f.cmd)
}

/* 路径里有单引号和空格时，必须正确转义 */
func TestUploadQuotesPath(t *testing.T) {
	dir := t.TempDir()
	local := filepath.Join(dir, "a.txt")
	os.WriteFile(local, []byte("x"), 0644)

	f := &fakeRunner{}
	_, err := uploadOneFile(f, local, "/tmp/it's a file.txt")
	if err != nil {
		t.Fatal(err)
	}
	// shellQuote 会把 ' 变成 '\''
	if !strings.Contains(f.cmd, `'\''`) {
		t.Errorf("单引号没转义：%s", f.cmd)
	}
	t.Logf("命令：%s", f.cmd)
}

/* 远端非零退出码要变成错误，并带上 stderr */
func TestUploadRemoteFailure(t *testing.T) {
	dir := t.TempDir()
	local := filepath.Join(dir, "a.txt")
	os.WriteFile(local, []byte("x"), 0644)

	f := &fakeRunner{
		result: &ssh.ExecResult{
			ExitCode: 1,
			Stderr:   []byte("Permission denied"),
		},
	}
	_, err := uploadOneFile(f, local, "/root/a.txt")
	if err == nil {
		t.Fatal("远端失败时应该报错")
	}
	if !strings.Contains(err.Error(), "Permission denied") {
		t.Errorf("错误信息没带 stderr：%v", err)
	}
}

/* 连接层错误要原样透出 */
func TestUploadConnError(t *testing.T) {
	dir := t.TempDir()
	local := filepath.Join(dir, "a.txt")
	os.WriteFile(local, []byte("x"), 0644)

	f := &fakeRunner{err: errors.New("连接已断开")}
	_, err := uploadOneFile(f, local, "/tmp/a.txt")
	if err == nil || !strings.Contains(err.Error(), "连接已断开") {
		t.Errorf("连接错误没透出：%v", err)
	}
}

/* 本地文件不存在 */
func TestUploadMissingLocal(t *testing.T) {
	f := &fakeRunner{}
	_, err := uploadOneFile(f, "/nonexistent/file.txt", "/tmp/x.txt")
	if err == nil {
		t.Fatal("本地文件不存在时应该报错")
	}
	if f.calls != 0 {
		t.Error("本地文件打不开时不该发起远端命令")
	}
}

/* 大文件：内容必须逐字节一致 */
func TestUploadLargeFile(t *testing.T) {
	dir := t.TempDir()
	local := filepath.Join(dir, "big.bin")
	// 1 MB 随机-ish 数据（含 0x00 和 0xFF，验证不是文本专用）
	content := make([]byte, 1024*1024)
	for i := range content {
		content[i] = byte(i * 31 % 256)
	}
	os.WriteFile(local, content, 0644)

	f := &fakeRunner{}
	n, err := uploadOneFile(f, local, "/tmp/big.bin")
	if err != nil {
		t.Fatal(err)
	}
	if n != int64(len(content)) {
		t.Errorf("字节数 %d != %d", n, len(content))
	}
	if !bytes.Equal(f.stdin, content) {
		t.Error("大文件内容不一致")
	}
}

/* ---------- 2. 真实上传（需要服务器） ---------- */

func TestUploadReal(t *testing.T) {
	pass := testPass()
	if pass == "" {
		t.Skip("无密码，跳过真实上传")
	}
	sessions := store.LoadSessions().Sessions
	if len(sessions) == 0 {
		t.Skip("无会话配置")
	}
	sess := sessions[0]

	app := newTestApp()
	paneID := "uptest_" + strings.ReplaceAll(sess.Host, ".", "_")
	_, err := app.CreatePane(map[string]interface{}{
		"id": paneID, "host": sess.Host, "port": float64(sess.Port.Int()),
		"username": sess.Username, "term": "xterm-256color",
		"cols": float64(120), "rows": float64(40),
		"auth": map[string]interface{}{"method": "password", "password": pass},
	})
	if err != nil {
		t.Fatalf("CreatePane: %v", err)
	}
	defer app.ClosePane(paneID)

	// 等连接
	ok := false
	for i := 0; i < 60; i++ {
		time.Sleep(500 * time.Millisecond)
		st, _ := app.GetPaneStatus(map[string]interface{}{"paneId": paneID})
		if strings.Contains(fmt.Sprintf("%v", st), "connected") {
			ok = true
			break
		}
	}
	if !ok {
		t.Fatal("连接超时")
	}

	// 造一个含二进制字节的文件
	dir := t.TempDir()
	local := filepath.Join(dir, "myssh-upload-test.bin")
	content := make([]byte, 65536)
	for i := range content {
		content[i] = byte(i % 256)
	}
	os.WriteFile(local, content, 0644)

	// 先清理可能残留的文件，避免旧内容干扰
	app.WritePane(map[string]interface{}{
		"id": paneID, "data": "rm -f /tmp/myssh-upload-test.bin\r",
	})
	time.Sleep(1 * time.Second)

	res, err := app.UploadToPane(map[string]interface{}{
		"paneId": paneID, "localPaths": []interface{}{local}, "remoteDir": "/tmp",
	})
	if err != nil {
		t.Fatalf("UploadToPane: %v", err)
	}
	t.Logf("上传结果: %v", res)

	// 校验远端大小
	time.Sleep(1500 * time.Millisecond)
	app.WritePane(map[string]interface{}{
		"id": paneID, "data": "wc -c < /tmp/myssh-upload-test.bin\r",
	})
	time.Sleep(2 * time.Second)
	h, _ := app.ReadPaneHistory(map[string]interface{}{"paneId": paneID, "lines": float64(100)})
	got := fmt.Sprintf("%v", h)
	if !strings.Contains(got, "65536") {
		t.Errorf("远端大小不是 65536，历史里看到：%s", tailStr(got, 300))
	} else {
		t.Log("✓ 远端文件大小正确（65536 字节）")
	}

	// 关键：屏幕上不该出现文件内容
	// 这个文件是二进制，正常显示时不会出现长串 base64 或大量数字行
	if strings.Count(got, "0123456789") > 5 {
		t.Error("屏幕上疑似出现了文件内容（base64 或数字行）")
	}

	app.WritePane(map[string]interface{}{
		"id": paneID, "data": "rm -f /tmp/myssh-upload-test.bin\r",
	})
}

// tailStr 截取字符串末尾 n 个字符，用于错误信息。
func tailStr(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return "…" + s[len(s)-n:]
}

/*
 * SFTP 不展开 ~，必须在传之前自己拼成绝对路径。
 * 拼错的后果不是报错，是在远端当前目录下真建一个名叫 "~" 的目录 ——
 * 用户以为传到了家目录，实际多了一层，很难察觉。
 */
func TestJoinHomeExpandsTilde(t *testing.T) {
	cases := []struct{ home, remote, want string }{
		{"/home/omm", "~/a.txt", "/home/omm/a.txt"},
		{"/home/omm", "~", "/home/omm"},
		{"/home/omm", "~/sub/dir/a.txt", "/home/omm/sub/dir/a.txt"},
		{"/root", "~/.ssh/config", "/root/.ssh/config"},
	}
	for _, c := range cases {
		if got := joinHome(c.home, c.remote); got != c.want {
			t.Errorf("joinHome(%q, %q) = %q, 期望 %q", c.home, c.remote, got, c.want)
		}
	}
}
