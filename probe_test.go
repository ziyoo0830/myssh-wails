package main

/*
 * 最小化复现：直接测 Manager.OpenPane 是否阻塞。
 */

import (
	"fmt"
	"os"
	"testing"
	"time"

	"myssh-wails/internal/ssh"
	"myssh-wails/internal/store"
)

func TestManagerOpenPaneDoesNotBlock(t *testing.T) {
	pass := testPass()
	if pass == "" {
		t.Skip("无密码")
	}
	data := store.LoadSessions()
	if len(data.Sessions) == 0 {
		t.Skip("无会话")
	}
	s := data.Sessions[0]

	m := ssh.NewManager(ssh.ManagerOptions{
		KnownHosts: ssh.NewFileKnownHosts(ssh.DefaultKnownHostsPath()),
	})

	start := time.Now()
	_, err := m.OpenPane(ssh.PaneOptions{
		ID: "probe-1",
		Config: ssh.Config{
			Host:             s.Host,
			Port:             s.Port.Int(),
			Username:         s.Username,
			Auth:             ssh.AuthConfig{Password: pass},
			Term:             "xterm-256color",
			Cols:             120,
			Rows:             40,
			AcceptNewHostKey: true,
			Timeout:          10 * time.Second,
		},
		Reconnect: false, // 关掉重连，避免无限循环
		OnData: func(d ssh.PaneData) {
			fmt.Fprintf(os.Stderr, "[data] %d 字节\n", len(d.Data))
		},
	})
	elapsed := time.Since(start)

	t.Logf("OpenPane 耗时: %v, err=%v", elapsed, err)

	if elapsed > 5*time.Second {
		t.Errorf("OpenPane 阻塞了 %v，应该是异步的", elapsed)
	}

	m.CloseAll()
}
