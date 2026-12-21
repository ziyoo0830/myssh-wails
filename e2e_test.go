package main

/*
 * 真实 SSH 端到端测试。
 *
 * 用 Manager 直接测完整链路，避开 Wails 依赖。
 */

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"myssh-wails/internal/ssh"
	"myssh-wails/internal/store"
)

/* 收集终端输出 */
type collector struct {
	mu   sync.Mutex
	data []byte
}

func (c *collector) add(b []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.data = append(c.data, b...)
}

func (c *collector) text() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return string(c.data)
}

func (c *collector) reset() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.data = nil
}

func TestRealSSHFullFlow(t *testing.T) {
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
	defer m.CloseAll()

	col := &collector{}

	pane, err := m.OpenPane(ssh.PaneOptions{
		ID:    "e2e-pane",
		Title: "E2E Test",
		Config: ssh.Config{
			Host:             s.Host,
			Port:             s.Port.Int(),
			Username:         s.Username,
			Auth:             ssh.AuthConfig{Password: pass},
			Term:             "xterm-256color",
			Cols:             120,
			Rows:             40,
			AcceptNewHostKey: true,
			Timeout:          15 * time.Second,
		},
		Reconnect: false,
		OnData: func(d ssh.PaneData) {
			col.add(d.Data)
		},
	})
	if err != nil {
		t.Fatalf("OpenPane 失败: %v", err)
	}
	if pane == nil {
		t.Fatal("pane 为 nil")
	}

	// 等连接建立并收到提示符
	t.Log("等待连接建立…")
	connected := false
	for i := 0; i < 30; i++ {
		time.Sleep(500 * time.Millisecond)
		if len(col.text()) > 0 {
			connected = true
			break
		}
	}
	if !connected {
		t.Fatalf("30 秒内没收到任何输出，状态: %v", pane.Status())
	}
	t.Logf("连接成功，初始输出 %d 字节", len(col.text()))

	// 检查状态
	status := pane.Status()
	t.Logf("窗格状态: %+v", status)

	// 执行命令
	col.reset()
	if err := pane.Write([]byte("echo E2E_MARKER_12345\r")); err != nil {
		t.Fatalf("Write 失败: %v", err)
	}

	// 等回显
	found := false
	for i := 0; i < 20; i++ {
		time.Sleep(300 * time.Millisecond)
		if strings.Contains(col.text(), "E2E_MARKER_12345") {
			found = true
			break
		}
	}
	if !found {
		t.Errorf("没收到命令回显，输出: %q", col.text())
	} else {
		t.Log("命令执行成功")
	}

	// 测试多命令
	col.reset()
	pane.Write([]byte("pwd; whoami; uname -s\r"))
	time.Sleep(2 * time.Second)
	out := col.text()
	if !strings.Contains(out, "/home") && !strings.Contains(out, "Linux") {
		t.Logf("多命令输出: %q", out)
	}
	t.Logf("多命令结果: %d 字节", len(out))

	// 测试 resize
	if err := pane.Resize(100, 30); err != nil {
		t.Errorf("Resize 失败: %v", err)
	} else {
		t.Log("Resize 成功")
	}

	// 测试回放缓冲
	info := pane.Info()
	t.Logf("缓冲大小: %d 字节", info.BufferBytes)
	if info.BufferBytes == 0 {
		t.Error("回放缓冲为空")
	}

	// 读历史
	hist, err := m.ReadPane("e2e-pane", 100)
	if err != nil {
		t.Errorf("ReadPane 失败: %v", err)
	} else {
		t.Logf("历史记录: %d 字节", len(hist))
	}

	// SFTP 复用同一连接（在 sftp 模块测试里验证过）
	t.Log("SSH 连接保持中")

	// 关闭
	if err := pane.Close(); err != nil {
		t.Logf("Close 返回: %v", err)
	}
	t.Log("窗格已关闭")
}

/* 测试多窗格并发 */
func TestMultiPaneConcurrent(t *testing.T) {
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
	defer m.CloseAll()

	const paneCount = 3
	cols := make([]*collector, paneCount)

	// 创建 3 个窗格
	for i := 0; i < paneCount; i++ {
		cols[i] = &collector{}
		id := fmt.Sprintf("multi-%d", i)
		idx := i

		_, err := m.OpenPane(ssh.PaneOptions{
			ID: id,
			Config: ssh.Config{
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
			Reconnect: false,
			OnData: func(d ssh.PaneData) {
				cols[idx].add(d.Data)
			},
		})
		if err != nil {
			t.Fatalf("创建窗格 %d 失败: %v", i, err)
		}
	}

	t.Logf("已创建 %d 个窗格", m.Count())

	// 等所有窗格都收到输出（说明 shell 就绪）
	t.Log("等待所有窗格连接…")
	for i := 0; i < paneCount; i++ {
		ready := false
		for attempt := 0; attempt < 40; attempt++ {
			time.Sleep(500 * time.Millisecond)
			if len(cols[i].text()) > 0 {
				ready = true
				break
			}
		}
		if ready {
			t.Logf("窗格 %d 已连接（%d 字节）", i, len(cols[i].text()))
		} else {
			t.Errorf("窗格 %d 20 秒内未连接", i)
		}
	}

	// 再多等 1 秒，让 shell 完全就绪（提示符渲染完）
	time.Sleep(1 * time.Second)

	// 每个窗格执行不同命令
	for i := 0; i < paneCount; i++ {
		id := fmt.Sprintf("multi-%d", i)
		p := m.Get(id)
		if p == nil {
			t.Errorf("窗格 %s 不存在", id)
			continue
		}
		cmd := fmt.Sprintf("echo PANE_%d_OK\r", i)
		if err := p.Write([]byte(cmd)); err != nil {
			t.Errorf("窗格 %d 写入失败: %v", i, err)
		}
	}

	time.Sleep(3 * time.Second)

	// 验证每个窗格都有输出
	for i := 0; i < paneCount; i++ {
		out := cols[i].text()
		marker := fmt.Sprintf("PANE_%d_OK", i)
		if strings.Contains(out, marker) {
			t.Logf("窗格 %d ✓ 收到 %s", i, marker)
		} else {
			t.Errorf("窗格 %d 未收到 %s（输出 %d 字节）", i, marker, len(out))
		}
	}

	// 缓冲总量
	total := m.TotalBufferBytes()
	t.Logf("缓冲总量: %d 字节", total)
	if total > 24*1024*1024 {
		t.Errorf("缓冲超限: %d", total)
	}
}

/* 测试断线行为 */
func TestDisconnectBehavior(t *testing.T) {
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
	defer m.CloseAll()

	col := &collector{}
	pane, err := m.OpenPane(ssh.PaneOptions{
		ID: "disconnect-test",
		Config: ssh.Config{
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
		Reconnect: false,
		OnData: func(d ssh.PaneData) {
			col.add(d.Data)
		},
	})
	if err != nil {
		t.Fatalf("OpenPane 失败: %v", err)
	}

	// 等连接
	for i := 0; i < 30; i++ {
		time.Sleep(500 * time.Millisecond)
		if len(col.text()) > 0 {
			break
		}
	}

	// 主动关闭 shell（exit）
	pane.Write([]byte("exit\r"))
	time.Sleep(2 * time.Second)

	// 检查状态变为断开
	status := pane.Status()
	t.Logf("退出后状态: %+v", status)

	// 关闭
	pane.Close()
}
