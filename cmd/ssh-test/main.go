package main

import (
	"context"
	"fmt"
	"os"
	"time"

	"myssh-wails/internal/ssh"
)

func main() {
	fmt.Println("=== SSH 端到端验证 ===")

	pass := os.Getenv("MYSSH_TEST_PASS")
	if pass == "" {
		fmt.Println("需要 MYSSH_TEST_PASS")
		os.Exit(1)
	}

	fmt.Println("连接 192.168.18.128:22 ...")
	client, err := ssh.Dial(context.Background(), ssh.Config{
		Host:     "192.168.18.128",
		Port:     22,
		Username: "y3138",
		Auth:     ssh.AuthConfig{Password: pass},
		Term:     "xterm-256color",
		Cols:     120,
		Rows:     40,
		Timeout:  15 * time.Second,
		AcceptNewHostKey: true,
	}, ssh.DialOptions{
		KnownHosts: ssh.NewFileKnownHosts(ssh.DefaultKnownHostsPath()),
	})
	if err != nil {
		fmt.Printf("连接失败: %v\n", err)
		os.Exit(1)
	}
	defer client.Close()
	fmt.Println("连接成功")

	shell, err := client.OpenShell()
	if err != nil {
		fmt.Printf("PTY 失败: %v\n", err)
		os.Exit(1)
	}
	defer shell.Close()

	var out []byte
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := shell.Read(buf)
			if n > 0 {
				out = append(out, buf[:n]...)
			}
			if err != nil {
				return
			}
		}
	}()

	time.Sleep(2 * time.Second)
	fmt.Printf("初始输出 %d 字节\n", len(out))

	out = nil
	if _, err := shell.Write([]byte("echo MYSSh_OK_123\r")); err != nil {
		fmt.Printf("写入失败: %v\n", err)
		os.Exit(1)
	}

	for i := 0; i < 20; i++ {
		time.Sleep(300 * time.Millisecond)
		if contains(out, "MYSSh_OK_123") {
			break
		}
	}

	if contains(out, "MYSSh_OK_123") {
		fmt.Println("✓ 命令执行成功")
	} else {
		fmt.Printf("✗ 未收到回显，输出: %q\n", string(out))
		os.Exit(1)
	}

	if err := shell.Resize(100, 30); err != nil {
		fmt.Printf("resize 失败: %v\n", err)
	} else {
		fmt.Println("✓ resize 成功")
	}

	fmt.Println("\n=== 全部通过 ===")
}

func contains(haystack []byte, needle string) bool {
	return len(haystack) > 0 && len(needle) > 0 &&
		indexOf(string(haystack), needle) >= 0
}

func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
