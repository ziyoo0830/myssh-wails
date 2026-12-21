package main

/*
 * 验证 exit 后连接层是否检测到断开。
 */

import (
	"context"
	"testing"
	"time"

	"myssh-wails/internal/ssh"
	"myssh-wails/internal/store"
)

func TestExitDetection(t *testing.T) {
	pass := testPass()
	if pass == "" {
		t.Skip("无密码")
	}
	data := store.LoadSessions()
	if len(data.Sessions) == 0 {
		t.Skip("无会话")
	}
	s := data.Sessions[0]

	// 直接用 Client（不经 Manager）
	client, err := ssh.Dial(
		testCtx(15*time.Second),
		ssh.Config{
			Host:             s.Host,
			Port:             s.Port.Int(),
			Username:         s.Username,
			Auth:             ssh.AuthConfig{Password: pass},
			Term:             "xterm-256color",
			Cols:             80,
			Rows:             24,
			AcceptNewHostKey: true,
			Timeout:          15 * time.Second,
		},
		ssh.DialOptions{
			KnownHosts: ssh.NewFileKnownHosts(ssh.DefaultKnownHostsPath()),
		},
	)
	if err != nil {
		t.Fatalf("Dial 失败: %v", err)
	}
	defer client.Close()
	t.Log("连接成功")

	shell, err := client.OpenShell()
	if err != nil {
		t.Fatalf("OpenShell 失败: %v", err)
	}

	// 读初始输出
	buf := make([]byte, 4096)
	got := 0
	readDone := make(chan error, 1)
	go func() {
		for {
			n, err := shell.Read(buf)
			if n > 0 {
				got += n
			}
			if err != nil {
				readDone <- err
				return
			}
		}
	}()

	time.Sleep(2 * time.Second)
	t.Logf("初始输出: %d 字节", got)

	// 发 exit
	t.Log("发送 exit…")
	if _, err := shell.Write([]byte("exit\r")); err != nil {
		t.Logf("Write 失败: %v", err)
	}

	// 等 read 返回错误（shell 退出会 EOF）
	select {
	case err := <-readDone:
		t.Logf("readLoop 返回错误: %v ✓", err)
	case <-time.After(10 * time.Second):
		t.Error("10 秒内 readLoop 没返回，shell 退出未检测到")
	}

	// 等 client.Wait() 返回
	waitDone := make(chan struct{})
	go func() {
		client.Wait()
		close(waitDone)
	}()

	select {
	case <-waitDone:
		t.Log("client.Wait() 返回 ✓")
	case <-time.After(10 * time.Second):
		t.Error("10 秒内 client.Wait() 没返回")
	}
}

func testCtx(d time.Duration) context.Context {
	ctx, _ := context.WithTimeout(context.Background(), d)
	return ctx
}
