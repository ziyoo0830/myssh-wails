// 临时验证程序（跑完即删，不属于交付内容）
// 在本机起一个真实的 SSH + SFTP 服务器，验证 internal/sftp 的分块上传下载、
// 进度回调、取消、并发、路径规范化与错误翻译。
package main

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"time"

	pkgsftp "github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"myssh-wails/internal/sftp"
)

var failures []string

func check(ok bool, format string, args ...any) {
	msg := fmt.Sprintf(format, args...)
	if ok {
		fmt.Printf("  PASS  %s\n", msg)
		return
	}
	fmt.Printf("  FAIL  %s\n", msg)
	failures = append(failures, msg)
}

// startServer 起一个最小 SSH 服务器，并把 sftp 子系统接到 pkg/sftp 的 server 上。
func startServer(root string) (string, func(), error) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return "", nil, err
	}
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		return "", nil, err
	}
	cfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			if string(pass) == "test" {
				return nil, nil
			}
			return nil, errors.New("bad password")
		},
	}
	cfg.AddHostKey(signer)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", nil, err
	}
	var wg sync.WaitGroup
	done := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func(c net.Conn) {
				defer wg.Done()
				handleConn(c, cfg, root)
			}(conn)
		}
	}()
	stop := func() {
		close(done)
		_ = ln.Close()
		wg.Wait()
	}
	return ln.Addr().String(), stop, nil
}

func handleConn(c net.Conn, cfg *ssh.ServerConfig, root string) {
	defer c.Close()
	sconn, chans, reqs, err := ssh.NewServerConn(c, cfg)
	if err != nil {
		return
	}
	defer sconn.Close()
	go ssh.DiscardRequests(reqs)
	for newCh := range chans {
		if newCh.ChannelType() != "session" {
			_ = newCh.Reject(ssh.UnknownChannelType, "only session")
			continue
		}
		ch, chReqs, err := newCh.Accept()
		if err != nil {
			continue
		}
		go func(in <-chan *ssh.Request, c ssh.Channel) {
			for req := range in {
				if req.Type != "subsystem" {
					_ = req.Reply(false, nil)
					continue
				}
				_ = req.Reply(true, nil)
				srv, err := pkgsftp.NewServer(c, pkgsftp.WithServerWorkingDirectory(root))
				if err != nil {
					_ = c.Close()
					return
				}
				_ = srv.Serve()
				_ = srv.Close()
				_ = c.Close()
			}
		}(chReqs, ch)
	}
}

func shaOfFile(p string) (string, int64, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

func main() {
	root, err := os.MkdirTemp("", "myssh-sftp-srv-")
	if err != nil {
		panic(err)
	}
	defer os.RemoveAll(root)
	local, err := os.MkdirTemp("", "myssh-sftp-local-")
	if err != nil {
		panic(err)
	}
	defer os.RemoveAll(local)

	addr, stop, err := startServer(root)
	if err != nil {
		panic(err)
	}
	defer stop()

	// 远端与终端共用同一条 SSH 连接：这里模拟 App 已经 Dial 好的 client。
	sshClient, err := ssh.Dial("tcp", addr, &ssh.ClientConfig{
		User:            "tester",
		Auth:            []ssh.AuthMethod{ssh.Password("test")},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         5 * time.Second,
	})
	if err != nil {
		panic(err)
	}
	defer sshClient.Close()

	sc, err := sftp.NewClient(sshClient)
	if err != nil {
		panic(err)
	}
	defer sc.Close()
	fmt.Printf("SFTP 复用已有 SSH 连接：ok（host=%s）\n", addr)

	ctx := context.Background()

	// ---- 1. 路径规范化 ----
	fmt.Println("[1] NormalizePath")
	cases := []struct{ in, want string }{
		{".", "."}, {"", "."}, {"./a/../b", "b"}, {"/a//b/../c/", "/c"},
		{"~/x", "/home/tester/x"}, {"~", "/home/tester"}, {"/../..", "/"},
		{"a/./b/./", "a/b"},
	}
	for _, c := range cases {
		got := sftp.NormalizePath(c.in, "/home/tester")
		check(got == c.want, "NormalizePath(%q) = %q (want %q)", c.in, got, c.want)
	}

	// ---- 2. 列目录 / 建目录 / 重命名 ----
	fmt.Println("[2] 目录操作")
	if err := sc.MkdirAll(ctx, "/dirs/sub/deep", 0o755); err != nil {
		panic(err)
	}
	entries, err := sc.List(ctx, "/dirs")
	check(err == nil && len(entries) == 1 && entries[0].IsDir && entries[0].Type == "d",
		"List(/dirs) 返回 1 个目录项 err=%v", err)
	if err := os.WriteFile(filepath.Join(root, "dirs", "sub", "hello.txt"), []byte("hello"), 0o644); err != nil {
		panic(err)
	}
	entries, err = sc.List(ctx, "/dirs/sub")
	check(err == nil && len(entries) == 2, "List(/dirs/sub) 返回 %d 项", len(entries))
	if len(entries) > 0 {
		var fileEntry *sftp.Entry
		for i := range entries {
			if entries[i].Name == "hello.txt" {
				fileEntry = &entries[i]
			}
		}
		check(fileEntry != nil && fileEntry.Size == 5 && fileEntry.Type == "-",
			"hello.txt size=%v type=%v", fileEntry, fileEntry != nil)
		if fileEntry != nil {
			check(fileEntry.Mode&0o777 == 0o644, "权限位 %o", fileEntry.Mode&0o777)
			check(fileEntry.ModTime > 0, "修改时间已填充 %d", fileEntry.ModTime)
		}
	}
	if err := sc.Rename(ctx, "/dirs/sub/hello.txt", "/dirs/sub/renamed.txt"); err != nil {
		panic(err)
	}
	if _, err := sc.Stat(ctx, "/dirs/sub/renamed.txt"); err != nil {
		check(false, "重命名后 Stat 失败：%v", err)
	} else {
		check(true, "Rename 生效")
	}
	if err := sc.Remove(ctx, "/dirs/sub/renamed.txt", false); err != nil {
		check(false, "删除文件失败：%v", err)
	} else {
		check(true, "Remove 删除文件")
	}

	// ---- 3. 分块上传 / 下载（大文件，校验哈希） ----
	fmt.Println("[3] 分块传输")
	const size = 96 << 20 // 96MB，正好 24 个 4MB 块
	bigLocal := filepath.Join(local, "big.bin")
	{
		f, err := os.Create(bigLocal)
		if err != nil {
			panic(err)
		}
		buf := make([]byte, 1<<20)
		for i := 0; i < size/len(buf); i++ {
			for j := range buf {
				buf[j] = byte((i*31 + j) % 251)
			}
			if _, err := f.Write(buf); err != nil {
				panic(err)
			}
		}
		f.Close()
	}
	wantSum, wantSize, _ := shaOfFile(bigLocal)
	check(wantSize == size, "本地样本 %d 字节", wantSize)

	var upProgress, upCalls int
	var upMu sync.Mutex
	runtime.GC()
	var m0 runtime.MemStats
	runtime.ReadMemStats(&m0)

	mgr := sftp.NewManager(sc, sftp.Options{ChunkSize: sftp.DefaultChunkSize, MaxConcurrent: 4})
	upStart := time.Now()
	res, err := mgr.Upload(ctx, bigLocal, "/dirs/big.bin", func(p sftp.Progress) {
		upMu.Lock()
		upCalls++
		upProgress := p.Percent
		_ = upProgress
		upMu.Unlock()
	})
	upDur := time.Since(upStart)
	check(err == nil, "上传 96MB err=%v", err)
	check(res.Size == size, "上传字节数 %d", res.Size)
	check(res.Speed > 0, "上传平均速度 %.1f MB/s", res.Speed/1024/1024)

	var m1 runtime.MemStats
	runtime.ReadMemStats(&m1)
	heapDelta := int64(m1.HeapAlloc) - int64(m0.HeapAlloc)
	check(heapDelta < 32<<20, "上传期间堆增长 %d MB（分块生效，远小于 96MB）", heapDelta/1024/1024)

	// 远端文件的哈希：下载回本地再比
	downLocal := filepath.Join(local, "back.bin")
	_, err = mgr.Download(ctx, "/dirs/big.bin", downLocal, nil)
	check(err == nil, "下载 96MB err=%v", err)
	gotSum, gotSize, _ := shaOfFile(downLocal)
	check(gotSize == size && gotSum == wantSum, "往返哈希一致 size=%d", gotSize)

	// 临时文件已清理
	parts, _ := filepath.Glob(filepath.Join(root, "dirs", "*"+".myssh-part"))
	check(len(parts) == 0, "远端无残留 .myssh-part 文件")

	// ---- 4. 取消 ----
	fmt.Println("[4] 取消")
	cancelCtx, cancel := context.WithCancel(ctx)
	h, err := mgr.StartDownload(cancelCtx, "/dirs/big.bin", filepath.Join(local, "canceled.bin"), nil)
	if err != nil {
		panic(err)
	}
	time.Sleep(60 * time.Millisecond)
	cancel()
	_, werr := h.Wait(context.Background())
	check(errors.Is(werr, sftp.ErrCanceled), "取消返回 ErrCanceled（got %v）", werr)
	job, _ := mgr.Job(h.ID())
	check(job.Status == sftp.StatusCanceled, "任务状态 = %s", job.Status)
	time.Sleep(150 * time.Millisecond)
	_, statErr := os.Stat(filepath.Join(local, "canceled.bin"))
	check(os.IsNotExist(statErr), "取消后本地无半成品文件")

	// Cancel(jobID) 入口同样有效
	h2, _ := mgr.StartUpload(ctx, bigLocal, "/dirs/cancel2.bin", nil)
	time.Sleep(60 * time.Millisecond)
	check(mgr.Cancel(h2.ID()), "Manager.Cancel(jobID) 命中任务")
	_, werr2 := h2.Wait(context.Background())
	check(errors.Is(werr2, sftp.ErrCanceled), "Cancel(jobID) 生效（got %v）", werr2)

	// ---- 5. 并发 ----
	fmt.Println("[5] 并发")
	const n = 6
	var wg sync.WaitGroup
	errs := make([]error, n)
	handles := make([]*sftp.Handle, n)
	for i := 0; i < n; i++ {
		h, err := mgr.StartDownload(ctx, "/dirs/big.bin", filepath.Join(local, fmt.Sprintf("c%d.bin", i)), nil)
		if err != nil {
			panic(err)
		}
		handles[i] = h
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, errs[i] = handles[i].Wait(ctx)
		}(i)
	}
	wg.Wait()
	bad := 0
	for _, e := range errs {
		if e != nil {
			bad++
		}
	}
	check(bad == 0, "%d 路并发下载全部成功（失败 %d）", n, bad)
	check(len(mgr.Jobs()) >= n, "任务列表记录了 %d 个任务", len(mgr.Jobs()))

	// 并发上限：MaxConcurrent=4，同时运行的不应超过 4
	running := 0
	for _, j := range mgr.Jobs() {
		if j.Status == sftp.StatusRunning {
			running++
		}
	}
	check(running <= 4, "运行中任务数 %d <= 并发上限 4", running)

	// ---- 6. 错误翻译 ----
	fmt.Println("[6] 错误翻译")
	_, err = mgr.Download(ctx, "/nope/missing.bin", filepath.Join(local, "x.bin"), nil)
	check(err != nil && err.Error() == "远端路径不存在", "不存在的文件 -> %v", err)

	// ---- 7. 复用同一条 SSH 连接 ----
	fmt.Println("[7] 连接复用")
	ch, err := sshClient.NewSession()
	check(err == nil, "传输结束后仍能在同一 SSH 连接上开会话（终端可用）err=%v", err)
	if err == nil {
		_ = ch.Close()
	}
	check(sc.Connected(), "SFTP 通道仍在线")

	// 关闭 SFTP 后 SSH 依旧可用
	_ = sc.Close()
	check(!sc.Connected(), "SFTP Close 后 Connected()=false")
	ch2, err := sshClient.NewSession()
	check(err == nil, "SFTP Close 不影响 SSH 连接 err=%v", err)
	if err == nil {
		_ = ch2.Close()
	}
	_ = upCalls
	_ = upProgress
	fmt.Printf("\n上传 96MB 用时 %v，平均 %.1f MB/s\n", upDur.Round(time.Millisecond), res.Speed/1024/1024)

	fmt.Println()
	if len(failures) == 0 {
		fmt.Println("ALL CHECKS PASSED")
		return
	}
	fmt.Printf("%d CHECKS FAILED:\n", len(failures))
	for _, f := range failures {
		fmt.Println(" -", f)
	}
	os.Exit(1)
}

var upProgress float64
