package main

/*
 * sz/rz 降级功能的真实测试。
 *
 * 验证三件事：
 *   1. DetectLrzsz 能正确检测服务器是否装了 lrzsz
 *   2. DownloadFileFromPane 能通过 SSH 通道把文件读到本地
 *   3. 读到的内容和远端一致（字节级）
 *
 * 运行：go test -run TestSzRzFallback -count=1 -v .
 */

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"myssh-wails/internal/store"
)

func TestSzRzFallback(t *testing.T) {
	pass := testPass()
	if pass == "" {
		t.Skip("无密码")
	}
	sessions := store.LoadSessions().Sessions
	if len(sessions) == 0 {
		t.Skip("无会话配置")
	}
	sess := sessions[0]

	app := newTestApp()
	paneID := fmt.Sprintf("szrz_%d", time.Now().UnixNano())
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
	fmt.Println("✓ 已连接")

	/* ---------- 1. DetectLrzsz ---------- */
	fmt.Println("\n=== 1. 检测 lrzsz ===")
	res, err := app.DetectLrzsz(map[string]interface{}{"paneId": paneID})
	if err != nil {
		t.Fatalf("DetectLrzsz 失败: %v", err)
	}
	m := res.(map[string]interface{})
	fmt.Printf("  installed=%v hasSz=%v hasRz=%v\n", m["installed"], m["hasSz"], m["hasRz"])
	fmt.Printf("  szPath=%v rzPath=%v\n", m["szPath"], m["rzPath"])

	if m["installed"] != true {
		t.Error("这台服务器装了 lrzsz，installed 应该是 true")
	}
	if m["hasSz"] != true {
		t.Error("sz 应该存在")
	}

	/* ---------- 2. ListRemoteFiles ---------- */
	fmt.Println("\n=== 2. 列远端目录 ===")
	lsRes, err := app.ListRemoteFiles(map[string]interface{}{"paneId": paneID, "path": "/tmp"})
	if err != nil {
		t.Fatalf("ListRemoteFiles 失败: %v", err)
	}
	ls := lsRes.(map[string]interface{})
	fmt.Printf("  pwd=%v\n", ls["pwd"])
	entries := ls["entries"].([]map[string]interface{})
	fmt.Printf("  条目数: %d\n", len(entries))
	foundTest := false
	for _, e := range entries {
		if e["name"] == "sz-test.txt" {
			foundTest = true
			fmt.Printf("  ✓ 找到 sz-test.txt (isDir=%v)\n", e["isDir"])
		}
	}
	if !foundTest {
		t.Error("应该在 /tmp 里看到之前创建的 sz-test.txt")
	}

	/* ---------- 3. DownloadFileFromPane ---------- */
	fmt.Println("\n=== 3. 下载文件（降级通道）===")

	// 先造一个内容已知的文件，验证字节级一致
	app.WritePane(map[string]interface{}{
		"id":   paneID,
		"data": "printf 'LINE1: hello sz\\nLINE2: 中文测试\\nLINE3: binary\\n' > /tmp/myssh-dl-test.txt\r",
	})
	time.Sleep(1500 * time.Millisecond)

	dlRes, err := app.DownloadFileFromPane(map[string]interface{}{
		"paneId": paneID,
		"path":   "/tmp/myssh-dl-test.txt",
	})
	if err != nil {
		t.Fatalf("DownloadFileFromPane 失败: %v", err)
	}
	dl := dlRes.(map[string]interface{})
	fmt.Printf("  ok=%v path=%v bytes=%v\n", dl["ok"], dl["path"], dl["bytes"])

	if dl["ok"] != true {
		t.Fatal("下载应该成功")
	}

	// 校验本地文件
	localPath := dl["path"].(string)
	data, err := os.ReadFile(localPath)
	if err != nil {
		t.Fatalf("读本地文件失败: %v", err)
	}
	fmt.Printf("  本地内容: %q\n", string(data))

	// 远端实际内容（用 PowerShell ssh 拿一份做对比）
	expected := "LINE1: hello sz\nLINE2: 中文测试\nLINE3: binary\n"
	if string(data) != expected {
		t.Errorf("内容不一致\n  期望: %q\n  实际: %q", expected, string(data))
	} else {
		fmt.Println("  ✓ 内容与预期一致")
	}

	// 清理
	os.Remove(localPath)
	app.WritePane(map[string]interface{}{
		"id":   paneID,
		"data": "rm -f /tmp/myssh-dl-test.txt /tmp/sz-test.txt\r",
	})
	time.Sleep(500 * time.Millisecond)

	/* ---------- 4. 错误处理 ---------- */
	fmt.Println("\n=== 4. 错误处理 ===")
	_, err = app.DownloadFileFromPane(map[string]interface{}{
		"paneId": paneID,
		"path":   "/tmp/definitely-not-exist-12345.txt",
	})
	if err == nil {
		t.Error("不存在的文件应该报错")
	} else {
		fmt.Printf("  ✓ 不存在的文件报错: %v\n", err)
	}

	_, err = app.DownloadFileFromPane(map[string]interface{}{
		"paneId": paneID,
		"path":   "/tmp",
	})
	if err == nil {
		t.Error("目录应该报错")
	} else {
		fmt.Printf("  ✓ 目录报错: %v\n", err)
	}

	fmt.Println("\n=== 测试完成 ===")
	_ = filepath.Join
}
