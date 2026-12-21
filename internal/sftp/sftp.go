// Package sftp 实现 MySSH 的 SFTP 文件操作与分块传输。
//
// 与 Node.js 版（server/ssh.js 的 handleSftp）的对应关系：
//
//	realpath   -> Client.RealPath
//	list       -> Client.List
//	read-chunk -> Client.ReadChunk
//	write-*    -> Manager.Upload（一次调用完成整个分块上传）
//	download   -> Manager.Download（一次调用完成整个分块下载）
//	mkdir / rename / remove / chmod -> 同名方法
//
// 三个设计意图：
//
//  1. 复用 SSH 连接。pkg/sftp.NewClient 只是在已有的 *ssh.Client 上再开一条
//     session 通道跑 sftp 子系统，不会重新拨号、不会重新认证。因此 SFTP 与
//     终端共用同一条 TCP 连接：连接开销、端口占用、防火墙策略都和终端一致。
//     调用方只需把 App 里已有的 *ssh.Client 传进来。
//
//  2. 大文件分块。上传/下载都以 DefaultChunkSize（4MB）为单位循环调用
//     File.ReadAt / File.WriteAt，并且整个传输过程复用同一块缓冲区，
//     内存占用与文件大小无关（Node 版受 64MB 上限约束，这里没有上限）。
//
//  3. 取消立即生效。每个块边界都检查 context，取消后立刻停止，
//     并把已经写了一半的临时文件清掉（见 transfer.go 的 .part 约定）。
package sftp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"sort"
	"strings"
	"sync"
	"time"

	pkgsftp "github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

const (
	// DefaultChunkSize 是分块传输的默认块大小：4MB。
	// 取值权衡：太小会让往返次数（RTT）主导吞吐，太大则单次分配的内存过多。
	// 4MB 在常见的 100Mbps~1Gbps 链路上能把往返开销摊薄到可忽略。
	DefaultChunkSize = 4 << 20

	// MaxChunkSize 是单次分块的上限。前端或调用方传入更大的值时会被截断，
	// 避免一个误传的参数直接把进程内存打爆。
	MaxChunkSize = 32 << 20

	// MaxListEntries 与 Node 版保持一致：单个目录最多返回 5000 项。
	// 超大目录（如 /proc）全量返回会让 JSON 序列化和前端渲染都卡住。
	MaxListEntries = 5000
)

var (
	// ErrNoClient 表示 SFTP 子系统还没建立（SSH 未连接或已断开）。
	ErrNoClient = errors.New("SFTP 会话未就绪，请先连接服务器")

	// ErrCanceled 表示调用方主动取消了传输。
	ErrCanceled = errors.New("传输已取消")
)

// Entry 是一个目录项的展示模型。
// 字段命名刻意贴近 Node 版返回给前端的结构，方便 UI 直接复用。
type Entry struct {
	Name      string `json:"name"`
	Path      string `json:"path"`
	LongName  string `json:"longname,omitempty"`
	Type      string `json:"type"` // "d" 目录 / "l" 符号链接 / "-" 普通文件
	Size      int64  `json:"size"`
	ModTime   int64  `json:"mtime"` // 毫秒时间戳，与前端 Date 直接对接
	Mode      uint32 `json:"mode"`  // 原始 POSIX 模式位（含文件类型位）
	IsDir     bool   `json:"isDir"`
	IsSymlink bool   `json:"isSymlink"`
	UID       uint32 `json:"uid,omitempty"`
	GID       uint32 `json:"gid,omitempty"`
	// LinkTarget 只在符号链接上尽力填充；某些服务器不支持 readlink 时留空。
	LinkTarget string `json:"linkTarget,omitempty"`
}

// Client 是 SFTP 子系统的封装。
//
// 生命周期与 SSH 连接绑定：SSH 断开后 Client 里的通道随之失效，
// 此时调用方应重新 NewClient。Client 本身可被多个 goroutine 并发使用
// （pkg/sftp 在单条通道上做请求多路复用）。
type Client struct {
	mu sync.RWMutex

	// conn 是调用方已有的 SSH 连接。只读，用于判断连接是否还活着，
	// 本包永远不会关闭它 —— 终端会话还在用它。
	conn *ssh.Client

	sc   *pkgsftp.Client
	home string // 懒加载的家目录，用于展开 "~"
}

// NewClient 在已有 SSH 连接上打开 SFTP 子系统。
//
// 注意：这里不会 Dial，也不会做任何认证，只是复用 conn 开一条 session。
// conn 为空或 SSH 已断开时返回错误，调用方应提示用户先连接。
func NewClient(conn *ssh.Client) (*Client, error) {
	if conn == nil {
		return nil, errors.New("SFTP 需要一条已建立的 SSH 连接")
	}
	sc, err := pkgsftp.NewClient(conn)
	if err != nil {
		return nil, fmt.Errorf("打开 SFTP 子系统失败：%w", TranslateError(err))
	}
	return &Client{conn: conn, sc: sc}, nil
}

// Conn 返回底层 SSH 连接，便于调用方判断连接是否仍有效。
func (c *Client) Conn() *ssh.Client {
	return c.conn
}

// Raw 返回底层 pkg/sftp 客户端，供本包未覆盖的高级操作使用。
func (c *Client) Raw() *pkgsftp.Client {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.sc
}

// Close 只关闭 SFTP 通道，不影响 SSH 连接本身（终端会话继续可用）。
// 重复调用是安全的。
func (c *Client) Close() error {
	c.mu.Lock()
	sc := c.sc
	c.sc = nil
	c.mu.Unlock()
	if sc == nil {
		return nil
	}
	return sc.Close()
}

// Connected 报告 SFTP 通道是否仍可用。
func (c *Client) Connected() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.sc != nil
}

// raw 取出底层客户端；通道已关闭时统一返回 ErrNoClient。
func (c *Client) raw() (*pkgsftp.Client, error) {
	c.mu.RLock()
	sc := c.sc
	c.mu.RUnlock()
	if sc == nil {
		return nil, ErrNoClient
	}
	return sc, nil
}

// Home 返回远端家目录（首次调用会 realpath(".") 并缓存）。
// 拿不到时返回空串，此时 "~" 无法展开，路径按原样交给服务器。
func (c *Client) Home() string {
	c.mu.RLock()
	home := c.home
	c.mu.RUnlock()
	if home != "" {
		return home
	}
	sc, err := c.raw()
	if err != nil {
		return ""
	}
	real, err := sc.RealPath(".")
	if err != nil {
		return ""
	}
	c.mu.Lock()
	c.home = real
	c.mu.Unlock()
	return real
}

// RealPath 把路径交给服务器解析成绝对路径（会跟随符号链接）。
// 前端打开 SFTP 面板时会先 realpath(".") 把初始目录定下来。
func (c *Client) RealPath(ctx context.Context, p string) (string, error) {
	sc, err := c.raw()
	if err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	real, err := sc.RealPath(NormalizePath(p, c.Home()))
	if err != nil {
		return "", TranslateError(err)
	}
	return real, nil
}

// List 列出目录内容。目录在前、其余按名称不区分大小写排序，
// 与 Node 版 list 的排序规则一致；超过 MaxListEntries 时截断。
func (c *Client) List(ctx context.Context, dir string) ([]Entry, error) {
	sc, err := c.raw()
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	dir = NormalizePath(dir, c.Home())
	infos, err := sc.ReadDirContext(ctx, dir)
	if err != nil {
		return nil, TranslateError(err)
	}

	entries := make([]Entry, 0, len(infos))
	for _, info := range infos {
		entries = append(entries, c.entryFromInfo(dir, info))
	}
	sort.SliceStable(entries, func(i, j int) bool {
		if entries[i].IsDir != entries[j].IsDir {
			return entries[i].IsDir
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})
	if len(entries) > MaxListEntries {
		entries = entries[:MaxListEntries]
	}
	return entries, nil
}

// Stat 返回单个路径的信息（跟随符号链接，方便前端判断能否进入目录）。
func (c *Client) Stat(ctx context.Context, p string) (*Entry, error) {
	sc, err := c.raw()
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	target := NormalizePath(p, c.Home())
	info, err := sc.Stat(target)
	if err != nil {
		return nil, TranslateError(err)
	}
	e := c.entryFromInfo(path.Dir(target), info)
	e.Path = target
	return &e, nil
}

// entryFromInfo 把 os.FileInfo 转成前端模型，并尽力补全链接目标。
func (c *Client) entryFromInfo(dir string, info os.FileInfo) Entry {
	full := path.Join(dir, info.Name())
	e := Entry{
		Name:      info.Name(),
		Path:      full,
		Type:      "-",
		Size:      info.Size(),
		ModTime:   info.ModTime().UnixMilli(),
		Mode:      uint32(info.Mode().Perm()),
		IsDir:     info.IsDir(),
		IsSymlink: info.Mode()&os.ModeSymlink != 0,
	}
	// pkg/sftp 会把原始属性挂在 Sys() 上，里面的模式位含文件类型，比 Perm() 全。
	if stat, ok := info.Sys().(*pkgsftp.FileStat); ok {
		e.Mode = stat.Mode
		e.UID = stat.UID
		e.GID = stat.GID
		e.ModTime = int64(stat.Mtime) * 1000
	}
	switch {
	case e.IsDir:
		e.Type = "d"
	case e.IsSymlink:
		e.Type = "l"
	}
	e.LongName = formatLongName(e)
	if e.IsSymlink {
		// readlink 失败不影响列目录，只是少了目标路径。
		if sc, err := c.raw(); err == nil {
			if target, err := sc.ReadLink(full); err == nil {
				e.LinkTarget = target
			}
		}
	}
	return e
}

// Mkdir 创建单层目录。mode 为 0 时不额外 chmod，沿用服务器默认 umask。
func (c *Client) Mkdir(ctx context.Context, p string, mode os.FileMode) error {
	sc, err := c.raw()
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	target := NormalizePath(p, c.Home())
	if err := sc.Mkdir(target); err != nil {
		return TranslateError(err)
	}
	if mode != 0 {
		if err := sc.Chmod(target, mode); err != nil {
			return TranslateError(err)
		}
	}
	return nil
}

// MkdirAll 递归创建目录，用于「上传到不存在的子目录」这类场景。
func (c *Client) MkdirAll(ctx context.Context, p string, mode os.FileMode) error {
	sc, err := c.raw()
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	target := NormalizePath(p, c.Home())
	if err := sc.MkdirAll(target); err != nil {
		return TranslateError(err)
	}
	if mode != 0 {
		if err := sc.Chmod(target, mode); err != nil {
			return TranslateError(err)
		}
	}
	return nil
}

// Rename 重命名/移动。服务器端的 rename 语义与 Node 版一致。
func (c *Client) Rename(ctx context.Context, from, to string) error {
	sc, err := c.raw()
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	home := c.Home()
	if err := sc.Rename(NormalizePath(from, home), NormalizePath(to, home)); err != nil {
		return TranslateError(err)
	}
	return nil
}

// Remove 删除文件或目录。
// recursive 为 true 时递归删除整个目录（危险操作，由调用方二次确认）；
// 为 false 时只删空目录或普通文件，与 Node 版 remove 的行为一致。
func (c *Client) Remove(ctx context.Context, p string, recursive bool) error {
	sc, err := c.raw()
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	target := NormalizePath(p, c.Home())
	if recursive {
		return TranslateError(sc.RemoveAll(target))
	}
	info, err := sc.Stat(target)
	if err != nil {
		return TranslateError(err)
	}
	if info.IsDir() {
		return TranslateError(sc.RemoveDirectory(target))
	}
	return TranslateError(sc.Remove(target))
}

// Chmod 修改权限位。
func (c *Client) Chmod(ctx context.Context, p string, mode os.FileMode) error {
	sc, err := c.raw()
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := sc.Chmod(NormalizePath(p, c.Home()), mode); err != nil {
		return TranslateError(err)
	}
	return nil
}

// ReadChunk 读取文件的指定区间，对应 Node 版的 read-chunk。
// 保留这个能力是为了支持「分块下载/断点续传/在线预览」这类一次只取一段的场景，
// 普通整文件下载请走 Manager.Download（同样是分块，但只在内存里留一块）。
func (c *Client) ReadChunk(ctx context.Context, p string, offset, length int64) ([]byte, error) {
	sc, err := c.raw()
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if offset < 0 {
		offset = 0
	}
	switch {
	case length <= 0:
		length = DefaultChunkSize
	case length > MaxChunkSize:
		length = MaxChunkSize
	}

	f, err := sc.Open(NormalizePath(p, c.Home()))
	if err != nil {
		return nil, TranslateError(err)
	}
	defer f.Close()

	buf := make([]byte, length)
	n, err := f.ReadAt(buf, offset)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, TranslateError(err)
	}
	return buf[:n], nil
}

// ChunkOptions 控制分块读写。
type ChunkOptions struct {
	// ChunkSize 每块字节数，<=0 用 DefaultChunkSize，>MaxChunkSize 会被截断。
	ChunkSize int
	// Total 文件总大小；<=0 时下载会自动 Stat，上传时仅用于进度百分比。
	Total int64
	// Progress 进度回调，在块边界触发，可为 nil。
	Progress ProgressFunc
}

func (o ChunkOptions) chunkSize() int {
	switch {
	case o.ChunkSize <= 0:
		return DefaultChunkSize
	case o.ChunkSize > MaxChunkSize:
		return MaxChunkSize
	}
	return o.ChunkSize
}

// DownloadChunked 把远端文件按块写入 w，返回实际字节数。
//
// 关键点：整个循环只分配一块 chunkSize 的缓冲区并反复复用，
// 因此 10GB 文件和 10MB 文件的内存占用完全一样。
func (c *Client) DownloadChunked(ctx context.Context, remotePath string, w io.Writer, opts ChunkOptions) (int64, error) {
	if w == nil {
		return 0, errors.New("下载目标写入器为空")
	}
	sc, err := c.raw()
	if err != nil {
		return 0, err
	}
	target := NormalizePath(remotePath, c.Home())
	f, err := sc.Open(target)
	if err != nil {
		return 0, TranslateError(err)
	}
	defer f.Close()

	total := opts.Total
	if total <= 0 {
		if info, statErr := f.Stat(); statErr == nil {
			total = info.Size()
		}
	}

	buf := make([]byte, opts.chunkSize())
	var done int64
	for {
		// 块边界检查取消：取消后最多再等一个块的传输时间。
		if err := ctx.Err(); err != nil {
			return done, err
		}
		n, rerr := f.ReadAt(buf, done)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				return done, werr
			}
			done += int64(n)
			emitChunkProgress(opts.Progress, Download, target, done, total)
		}
		if errors.Is(rerr, io.EOF) {
			break
		}
		if rerr != nil {
			return done, TranslateError(rerr)
		}
		if n == 0 {
			break
		}
		if total > 0 && done >= total {
			break
		}
	}
	if total > 0 && done < total {
		return done, fmt.Errorf("下载不完整：期望 %d 字节，实际 %d 字节", total, done)
	}
	return done, nil
}

// UploadChunked 把 r 按块写入远端文件，返回实际字节数。
// 与下载同理，全程只复用一块缓冲区；目标文件会被截断重建。
func (c *Client) UploadChunked(ctx context.Context, r io.Reader, remotePath string, opts ChunkOptions) (int64, error) {
	if r == nil {
		return 0, errors.New("上传源读取器为空")
	}
	sc, err := c.raw()
	if err != nil {
		return 0, err
	}
	target := NormalizePath(remotePath, c.Home())
	f, err := sc.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
	if err != nil {
		return 0, TranslateError(err)
	}
	closed := false
	defer func() {
		if !closed {
			_ = f.Close()
		}
	}()

	buf := make([]byte, opts.chunkSize())
	total := opts.Total
	var done int64
	for {
		if err := ctx.Err(); err != nil {
			return done, err
		}
		n, rerr := io.ReadFull(r, buf)
		if n > 0 {
			// WriteAt 的偏移就是已写字节数：不依赖服务器端的文件指针，
			// 即使中间重试也不会写错位置。
			if _, werr := f.WriteAt(buf[:n], done); werr != nil {
				return done, TranslateError(werr)
			}
			done += int64(n)
			emitChunkProgress(opts.Progress, Upload, target, done, total)
		}
		if errors.Is(rerr, io.EOF) || errors.Is(rerr, io.ErrUnexpectedEOF) {
			break
		}
		if rerr != nil {
			return done, rerr
		}
	}
	if err := f.Close(); err != nil {
		closed = true
		return done, TranslateError(err)
	}
	closed = true
	if total > 0 && done != total {
		return done, fmt.Errorf("上传不完整：期望 %d 字节，实际 %d 字节", total, done)
	}
	return done, nil
}

// renameOverwrite 把 from 改名成 to，必要时覆盖已存在的 to。
//
// 优先用 OpenSSH 的 posix-rename 扩展（原子覆盖，不会出现「先删后改名」的空窗）；
// 服务器不支持时退化为普通 rename，再失败就删掉目标重试。
func (c *Client) renameOverwrite(ctx context.Context, from, to string) error {
	sc, err := c.raw()
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if _, ok := sc.HasExtension("posix-rename@openssh.com"); ok {
		if err := sc.PosixRename(from, to); err == nil {
			return nil
		}
	}
	if err := sc.Rename(from, to); err == nil {
		return nil
	}
	if err := sc.Remove(to); err != nil && !errors.Is(err, os.ErrNotExist) {
		return TranslateError(err)
	}
	if err := sc.Rename(from, to); err != nil {
		return TranslateError(err)
	}
	return nil
}

// removeQuiet 尽力删除，失败不报错 —— 用于清理半成品临时文件。
func (c *Client) removeQuiet(p string) {
	if sc, err := c.raw(); err == nil {
		_ = sc.Remove(p)
	}
}

// emitChunkProgress 在块边界把进度转成统一模型回调出去。
func emitChunkProgress(fn ProgressFunc, dir Direction, remote string, done, total int64) {
	if fn == nil {
		return
	}
	fn(Progress{
		Direction:   dir,
		RemotePath:  remote,
		Transferred: done,
		Total:       total,
		Percent:     percentOf(done, total),
		Done:        total > 0 && done >= total,
	})
}

// NormalizePath 规范化远端路径。
//
// 处理的三种情况：
//   - "~" 与 "~/xxx"：展开为远端家目录（home 由 Client.Home() 提供）；
//   - "." 与 ".."：按 POSIX 语义做词法折叠（path.Clean），不访问服务器；
//   - 多余的分隔符 / 空串：折叠成单个 "/" 或 "."。
//
// 相对路径保持相对（与 Node 版一致：默认 "." 表示会话当前目录），
// 这样行为取决于服务器端 cwd，不会被客户端擅自改成绝对路径。
// "~user" 形式不做展开，原样交给服务器（多数 sftp-server 也不认）。
func NormalizePath(raw, home string) string {
	p := strings.TrimSpace(raw)
	if p == "" {
		return "."
	}
	// 远端是 POSIX 文件系统，Windows 风格的反斜杠不具特殊含义，原样保留。
	if p == "~" {
		if home != "" {
			return path.Clean(home)
		}
		return "."
	}
	if strings.HasPrefix(p, "~/") {
		if home != "" {
			p = path.Join(home, p[2:])
		} else {
			p = p[2:]
		}
	}
	clean := path.Clean(p)
	if clean == "" {
		return "."
	}
	return clean
}

// JoinPath 在目录后拼接一个名字，供 UI 侧复用（对应前端的 joinPath）。
func JoinPath(dir, name string) string {
	return path.Join(dir, name)
}

// Parent 返回上一级目录（对应前端的 dirname）。
func Parent(p string) string {
	p = NormalizePath(p, "")
	return path.Dir(p)
}

// percentOf 计算百分比，保留两位小数，并夹在 0~100 之间。
func percentOf(done, total int64) float64 {
	if total <= 0 {
		return 0
	}
	if done < 0 {
		done = 0
	}
	if done > total {
		done = total
	}
	return float64(int64(float64(done)/float64(total)*10000+0.5)) / 100
}

// formatLongName 生成 ls -l 风格的展示串，前端可直接显示。
func formatLongName(e Entry) string {
	when := time.UnixMilli(e.ModTime).Format("2006-01-02 15:04")
	return fmt.Sprintf("%s %10d %s %s", modeString(e), e.Size, when, e.Name)
}

// modeString 生成 "drwxr-xr-x" 这种 10 字符权限串。
// 不用 os.FileMode.String()，因为它对纯权限位会输出 "-rw-r--r--"，
// 需要自己补上文件类型位。
func modeString(e Entry) string {
	b := []byte("----------")
	switch {
	case e.IsDir:
		b[0] = 'd'
	case e.IsSymlink:
		b[0] = 'l'
	}
	const rwx = "rwxrwxrwx"
	for i := 0; i < 9; i++ {
		if e.Mode&(1<<uint(8-i)) != 0 {
			b[i+1] = rwx[i]
		}
	}
	return string(b)
}

// TranslateError 把 SFTP/SSH 的底层错误翻译成中文提示，方便前端直接展示。
//
// 与 Node 版 mapError 的意图相同：用户看到的应该是「权限不足」，
// 而不是 "sftp: "..." (3)" 这种协议层文本。
func TranslateError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, context.Canceled):
		return ErrCanceled
	case errors.Is(err, ErrNoClient):
		return ErrNoClient
	case errors.Is(err, os.ErrNotExist):
		return errors.New("远端路径不存在")
	case errors.Is(err, os.ErrPermission):
		return errors.New("权限不足，无法访问远端路径")
	case errors.Is(err, os.ErrExist):
		return errors.New("远端文件已存在")
	case errors.Is(err, io.EOF):
		return errors.New("远端文件意外结束")
	case errors.Is(err, pkgsftp.ErrSSHFxConnectionLost),
		errors.Is(err, pkgsftp.ErrSSHFxNoConnection):
		return errors.New("SFTP 连接已断开，请重新连接")
	case errors.Is(err, pkgsftp.ErrSSHFxOpUnsupported):
		return errors.New("服务器不支持该 SFTP 操作")
	}

	// 未被 normalise 的 SFTP 状态错误（如 disk quota exceeded）保留原始状态码文本。
	var statusErr *pkgsftp.StatusError
	if errors.As(err, &statusErr) {
		return fmt.Errorf("SFTP 操作失败（状态码 %d）", statusErr.Code)
	}
	return err
}
