package sftp

// transfer.go —— 传输管理：进度回调、取消、并发控制、临时文件收尾。
//
// 设计要点：
//
//  1. 每个传输都有独立的 jobID 与 context。取消有两个入口：调用方传入的 ctx，
//     以及 Manager.Cancel(jobID)；两者最终都作用在同一个 context 上，
//     所以「用户点取消」和「窗口关闭」走的是同一条路径。
//
//  2. 进度节流。分块回调在每 4MB 就触发一次，千兆链路上每秒能到几十次，
//     直接转发给前端会让 WebView 的消息队列过载。这里按 100ms 或
//     「百分比变化」做节流，最后一个块与结束事件永远放行。
//
//  3. 并发上限。SFTP 是单条 SSH 通道上的多路复用，并发数过高只会互相排队，
//     反而增加延迟和内存。默认 4 路，通过信号量控制，超出部分在排队阶段
//     就响应取消。
//
//  4. 原子落盘。上传先写 "<目标>.myssh-part" 再改名覆盖，下载同理写本地
//     临时文件再改名；中途失败/取消不会留下半截文件，也不会破坏已有文件。

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

// Direction 表示传输方向。
type Direction string

const (
	Upload   Direction = "upload"
	Download Direction = "download"
)

// Status 是传输任务的状态。
type Status string

const (
	StatusQueued   Status = "queued"   // 已排队，等待并发名额
	StatusRunning  Status = "running"  // 传输中
	StatusDone     Status = "done"     // 完成
	StatusCanceled Status = "canceled" // 已取消
	StatusFailed   Status = "failed"   // 失败
)

const (
	// partSuffix 是传输中的临时文件后缀，成功后改名去掉。
	partSuffix = ".myssh-part"

	// progressInterval 是进度回调的最小间隔，避免高频事件压垮前端。
	progressInterval = 100 * time.Millisecond

	// defaultMaxConcurrent 是同时进行的传输数上限。
	defaultMaxConcurrent = 4
)

// Progress 是一次进度快照，同时也是进度回调的参数。
type Progress struct {
	JobID          string    `json:"jobId"`
	Direction      Direction `json:"direction"`
	LocalPath      string    `json:"localPath"`
	RemotePath     string    `json:"remotePath"`
	Transferred    int64     `json:"transferred"`
	Total          int64     `json:"total"`
	Percent        float64   `json:"percent"`
	BytesPerSecond float64   `json:"bytesPerSecond"`
	Done           bool      `json:"done"`
	Error          string    `json:"error,omitempty"`
}

// ProgressFunc 是进度回调。它在传输 goroutine 上同步调用，
// 实现必须尽快返回（例如只做一次 EventsEmit），不要在里面做重活。
type ProgressFunc func(Progress)

// Result 是一次成功传输的统计。
type Result struct {
	JobID      string    `json:"jobId"`
	Direction  Direction `json:"direction"`
	LocalPath  string    `json:"localPath"`
	RemotePath string    `json:"remotePath"`
	Size       int64     `json:"size"`
	DurationMs int64     `json:"durationMs"`
	Speed      float64   `json:"speed"` // 平均速度，字节/秒
}

// Job 是任务状态的只读快照，用于 UI 列表。
type Job struct {
	ID          string    `json:"id"`
	Direction   Direction `json:"direction"`
	LocalPath   string    `json:"localPath"`
	RemotePath  string    `json:"remotePath"`
	Total       int64     `json:"total"`
	Transferred int64     `json:"transferred"`
	Percent     float64   `json:"percent"`
	Speed       float64   `json:"speed"`
	Status      Status    `json:"status"`
	Error       string    `json:"error,omitempty"`
	StartedAt   time.Time `json:"startedAt"`
	FinishedAt  time.Time `json:"finishedAt"`
}

// Options 是 Manager 的构造参数。
type Options struct {
	// ChunkSize 每块字节数，<=0 用 DefaultChunkSize（4MB）。
	ChunkSize int
	// MaxConcurrent 并发传输上限，<=0 用 4。
	MaxConcurrent int
	// Progress 全局进度回调，通常接 Wails 的 EventsEmit，可为 nil。
	Progress ProgressFunc
	// Overwrite 为 false 时，目标已存在会直接报错而不是覆盖。
	Overwrite bool
	// CreateParent 为 true 时，上传会自动创建远端父目录。
	CreateParent bool
	// FileMode 是上传后设置的远端权限，0 表示不改。
	FileMode os.FileMode
}

// Manager 管理一个 SFTP 会话上的所有传输任务。
// 它是并发安全的：StartUpload/StartDownload 可以从任意 goroutine 调用。
type Manager struct {
	mu       sync.RWMutex
	client   *Client
	jobs     map[string]*jobState
	order    []string // 保留创建顺序，便于 UI 展示
	sem      chan struct{}
	opts     Options
	progress ProgressFunc
	seq      atomic.Uint64
	closed   bool
}

// jobState 是 Manager 内部的活任务对象。
type jobState struct {
	id        string
	direction Direction
	local     string
	remote    string

	mu          sync.Mutex
	total       int64
	transferred int64
	status      Status
	err         error
	result      Result
	started     time.Time
	finished    time.Time
	lastEmit    time.Time
	lastBytes   int64
	speed       float64
	cancel      context.CancelFunc

	done chan struct{}
	once sync.Once
}

// NewManager 创建传输管理器。client 可以为 nil，之后再 SetClient。
//
// opts 是可变参数：不传就用默认值（4MB 分块、4 路并发、覆盖已存在文件），
// 这样最简单的接线写法 sftp.NewManager(client) 也能直接用。
func NewManager(client *Client, options ...Options) *Manager {
	var opts Options
	if len(options) > 0 {
		opts = options[0]
	}
	if opts.MaxConcurrent <= 0 {
		opts.MaxConcurrent = defaultMaxConcurrent
	}
	if opts.ChunkSize <= 0 || opts.ChunkSize > MaxChunkSize {
		opts.ChunkSize = DefaultChunkSize
	}
	return &Manager{
		client:   client,
		jobs:     make(map[string]*jobState),
		sem:      make(chan struct{}, opts.MaxConcurrent),
		opts:     opts,
		progress: opts.Progress,
	}
}

// SetClient 在 SSH 重连后替换底层 SFTP 会话。
// 已经在跑的传输仍然持有旧 Client，会随着旧连接一起失败并回传错误。
func (m *Manager) SetClient(c *Client) {
	m.mu.Lock()
	m.client = c
	m.mu.Unlock()
}

// Client 返回当前 SFTP 客户端，可能为 nil。
func (m *Manager) Client() *Client {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.client
}

// SetProgress 替换全局进度回调（例如窗口重建后重新绑定 EventsEmit）。
func (m *Manager) SetProgress(fn ProgressFunc) {
	m.mu.Lock()
	m.progress = fn
	m.mu.Unlock()
}

// Handle 是异步传输的句柄，可查询进度、取消、等待完成。
type Handle struct {
	m  *Manager
	js *jobState
}

// ID 返回任务 ID。
func (h *Handle) ID() string { return h.js.id }

// Cancel 取消任务。已结束的任务调用无副作用。
func (h *Handle) Cancel() { h.m.Cancel(h.js.id) }

// Progress 返回当前进度快照。
func (h *Handle) Progress() Progress { return h.js.progress() }

// Done 返回一个在任务结束时关闭的 channel。
func (h *Handle) Done() <-chan struct{} { return h.js.done }

// Wait 阻塞到任务结束，返回统计与错误。
func (h *Handle) Wait(ctx context.Context) (Result, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	select {
	case <-h.js.done:
		return h.js.final()
	case <-ctx.Done():
		return Result{}, ctx.Err()
	}
}

// StartUpload 异步上传本地文件，立即返回句柄。
// ctx 被取消等价于调用 Cancel，已写入的临时文件会被清理。
func (m *Manager) StartUpload(ctx context.Context, localPath, remotePath string, fn ProgressFunc) (*Handle, error) {
	if localPath == "" || remotePath == "" {
		return nil, errors.New("本地路径和远端路径都不能为空")
	}
	js := m.newJob(Upload, localPath, remotePath)
	if err := m.enqueue(ctx, js, fn); err != nil {
		return nil, err
	}
	return &Handle{m: m, js: js}, nil
}

// StartDownload 异步下载远端文件，立即返回句柄。
func (m *Manager) StartDownload(ctx context.Context, remotePath, localPath string, fn ProgressFunc) (*Handle, error) {
	if remotePath == "" || localPath == "" {
		return nil, errors.New("远端路径和本地路径都不能为空")
	}
	js := m.newJob(Download, localPath, remotePath)
	if err := m.enqueue(ctx, js, fn); err != nil {
		return nil, err
	}
	return &Handle{m: m, js: js}, nil
}

// Upload 同步上传，直到完成、失败或取消才返回。
// 内部仍然注册为任务，因此 Cancel(jobID) 对它同样有效。
func (m *Manager) Upload(ctx context.Context, localPath, remotePath string, fn ProgressFunc) (Result, error) {
	h, err := m.StartUpload(ctx, localPath, remotePath, fn)
	if err != nil {
		return Result{}, err
	}
	return h.Wait(ctx)
}

// Download 同步下载。
func (m *Manager) Download(ctx context.Context, remotePath, localPath string, fn ProgressFunc) (Result, error) {
	h, err := m.StartDownload(ctx, remotePath, localPath, fn)
	if err != nil {
		return Result{}, err
	}
	return h.Wait(ctx)
}

// Cancel 取消指定任务，返回是否找到了这个任务。
func (m *Manager) Cancel(jobID string) bool {
	m.mu.RLock()
	js := m.jobs[jobID]
	m.mu.RUnlock()
	if js == nil {
		return false
	}
	js.mu.Lock()
	cancel := js.cancel
	js.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	return true
}

// CancelAll 取消所有未结束的任务，返回取消的数量。窗口关闭时调用。
func (m *Manager) CancelAll() int {
	m.mu.RLock()
	jobs := make([]*jobState, 0, len(m.jobs))
	for _, js := range m.jobs {
		jobs = append(jobs, js)
	}
	m.mu.RUnlock()

	n := 0
	for _, js := range jobs {
		js.mu.Lock()
		status, cancel := js.status, js.cancel
		js.mu.Unlock()
		if status == StatusQueued || status == StatusRunning {
			if cancel != nil {
				cancel()
			}
			n++
		}
	}
	return n
}

// Jobs 返回全部任务快照，按创建顺序排列。
func (m *Manager) Jobs() []Job {
	m.mu.RLock()
	ids := make([]string, len(m.order))
	copy(ids, m.order)
	m.mu.RUnlock()

	out := make([]Job, 0, len(ids))
	for _, id := range ids {
		m.mu.RLock()
		js := m.jobs[id]
		m.mu.RUnlock()
		if js != nil {
			out = append(out, js.snapshot())
		}
	}
	return out
}

// Job 按 ID 查询任务快照。
func (m *Manager) Job(jobID string) (Job, bool) {
	m.mu.RLock()
	js := m.jobs[jobID]
	m.mu.RUnlock()
	if js == nil {
		return Job{}, false
	}
	return js.snapshot(), true
}

// Prune 清理已结束的任务记录，返回删除数量。
// 任务很多时定期调用，避免 map 无限增长。
func (m *Manager) Prune() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	kept := make([]string, 0, len(m.order))
	n := 0
	for _, id := range m.order {
		js := m.jobs[id]
		if js == nil {
			n++
			continue
		}
		js.mu.Lock()
		status := js.status
		js.mu.Unlock()
		if status == StatusDone || status == StatusCanceled || status == StatusFailed {
			delete(m.jobs, id)
			n++
			continue
		}
		kept = append(kept, id)
	}
	m.order = kept
	return n
}

// ---------------------------------------------------------------------------
// 内部实现
// ---------------------------------------------------------------------------

func (m *Manager) newJob(dir Direction, local, remote string) *jobState {
	id := fmt.Sprintf("t_%d_%d", time.Now().UnixNano(), m.seq.Add(1))
	return &jobState{
		id:        id,
		direction: dir,
		local:     local,
		remote:    remote,
		status:    StatusQueued,
		done:      make(chan struct{}),
	}
}

// enqueue 注册任务并在后台启动。返回错误只发生在 ctx 已经取消的情况下。
func (m *Manager) enqueue(ctx context.Context, js *jobState, fn ProgressFunc) error {
	if ctx == nil {
		ctx = context.Background()
	}
	// 任务自己的 context 由父 ctx 派生，Cancel(jobID) 取消的是它。
	jobCtx, cancel := context.WithCancel(ctx)
	js.cancel = cancel

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		cancel()
		return errors.New("传输管理器已关闭")
	}
	m.jobs[js.id] = js
	m.order = append(m.order, js.id)
	m.mu.Unlock()

	go m.run(jobCtx, js, fn)
	return nil
}

// run 是任务主循环：拿并发名额 -> 执行传输 -> 收尾。
func (m *Manager) run(ctx context.Context, js *jobState, fn ProgressFunc) {
	// 兜底收尾：任何提前 return 或 panic 都不会让任务卡在 running 状态，
	// 否则 UI 上会永远显示一条「进行中」的任务。
	// finish 内部由 sync.Once 保护，正常路径上这次调用是空操作。
	defer func() {
		if r := recover(); r != nil {
			m.finishJob(js, Result{}, fmt.Errorf("传输内部错误：%v", r), fn)
			return
		}
		// 已经正常收尾过就什么都不做（sync.Once 会保证幂等）。
		m.finishJob(js, Result{}, nil, fn)
	}()

	// 排队阶段也要响应取消：用户点「取消」不该等前面的任务跑完。
	select {
	case m.sem <- struct{}{}:
		defer func() { <-m.sem }()
	case <-ctx.Done():
		m.finishJob(js, Result{}, ErrCanceled, fn)
		return
	}

	m.mu.RLock()
	client := m.client
	m.mu.RUnlock()
	if client == nil || !client.Connected() {
		m.finishJob(js, Result{}, ErrNoClient, fn)
		return
	}

	js.markRunning()
	m.dispatch(m.progressOf(js, false), fn)

	opts := ChunkOptions{
		ChunkSize: m.opts.ChunkSize,
		Total:     js.totalSize(),
		Progress:  m.wrapProgress(js, fn),
	}

	var (
		result Result
		err    error
	)
	switch js.direction {
	case Upload:
		result, err = m.doUpload(ctx, client, js, opts)
	case Download:
		result, err = m.doDownload(ctx, client, js, opts)
	default:
		err = fmt.Errorf("未知的传输方向：%s", js.direction)
	}

	if err != nil {
		m.finishJob(js, Result{}, err, fn)
		return
	}
	result.JobID = js.id
	result.Direction = js.direction
	result.LocalPath = js.local
	result.RemotePath = js.remote
	m.finishJob(js, result, nil, fn)
}

// finishJob 是任务的唯一收尾路径，顺序很关键：
// 先落状态，再派发终态进度事件，最后才 finish（关闭 done）。
//
// 如果反过来先关 done，Handle.Wait 会在终态事件送达前就返回，
// UI 侧「等上传完成再刷新目录」的写法就会漏掉最后一次进度更新。
func (m *Manager) finishJob(js *jobState, r Result, err error, fn ProgressFunc) {
	// once 保证整个收尾序列（落状态 -> 终态事件 -> 关闭 done）只跑一次：
	// run() 的正常路径与 defer 兜底不会重复派发终态事件。
	js.once.Do(func() {
		js.settle(r, err)
		m.dispatch(m.progressOf(js, true), fn)
		close(js.done)
	})
}

// doUpload：本地文件 -> 远端临时文件 -> 改名覆盖。
func (m *Manager) doUpload(ctx context.Context, c *Client, js *jobState, opts ChunkOptions) (Result, error) {
	src, err := os.Open(js.local)
	if err != nil {
		return Result{}, fmt.Errorf("无法打开本地文件：%w", err)
	}
	defer src.Close()

	info, err := src.Stat()
	if err != nil {
		return Result{}, fmt.Errorf("无法读取本地文件信息：%w", err)
	}
	if info.IsDir() {
		return Result{}, errors.New("暂不支持直接上传整个目录，请先打包")
	}
	opts.Total = info.Size()
	js.setTotal(info.Size())

	remote := NormalizePath(js.remote, c.Home())
	if !m.opts.Overwrite {
		if _, statErr := c.Stat(ctx, remote); statErr == nil {
			return Result{}, fmt.Errorf("远端已存在 %s，未开启覆盖", remote)
		}
	}
	if m.opts.CreateParent {
		parent := path.Dir(remote)
		if err := c.MkdirAll(ctx, parent, 0o755); err != nil {
			return Result{}, fmt.Errorf("创建远端目录失败：%w", err)
		}
	}

	started := time.Now()
	temp := remote + partSuffix
	written, err := c.UploadChunked(ctx, src, temp, opts)
	if err != nil {
		// 失败或取消都要清理半成品，否则远端会留下垃圾文件。
		c.removeQuiet(temp)
		return Result{}, normalizeTransferErr(ctx, err)
	}
	if err := c.renameOverwrite(ctx, temp, remote); err != nil {
		c.removeQuiet(temp)
		return Result{}, err
	}
	if m.opts.FileMode != 0 {
		if err := c.Chmod(ctx, remote, m.opts.FileMode); err != nil {
			return Result{}, err
		}
	}
	return buildResult(written, started), nil
}

// doDownload：远端文件 -> 本地临时文件 -> 改名覆盖。
func (m *Manager) doDownload(ctx context.Context, c *Client, js *jobState, opts ChunkOptions) (Result, error) {
	entry, err := c.Stat(ctx, js.remote)
	if err != nil {
		return Result{}, err
	}
	if entry.IsDir {
		return Result{}, errors.New("不能直接下载目录，请先打包或逐个下载文件")
	}
	opts.Total = entry.Size
	js.setTotal(entry.Size)

	local := js.local
	if !m.opts.Overwrite {
		if _, statErr := os.Stat(local); statErr == nil {
			return Result{}, fmt.Errorf("本地已存在 %s，未开启覆盖", local)
		}
	}
	if err := os.MkdirAll(filepath.Dir(local), 0o755); err != nil {
		return Result{}, fmt.Errorf("无法创建本地目录：%w", err)
	}

	started := time.Now()
	temp := local + partSuffix
	dst, err := os.Create(temp)
	if err != nil {
		return Result{}, fmt.Errorf("无法创建本地临时文件：%w", err)
	}

	written, err := c.DownloadChunked(ctx, js.remote, dst, opts)
	closeErr := dst.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(temp)
		return Result{}, normalizeTransferErr(ctx, err)
	}
	if err := replaceLocalFile(temp, local); err != nil {
		_ = os.Remove(temp)
		return Result{}, err
	}
	return buildResult(written, started), nil
}

// wrapProgress 把底层分块回调包装成：更新任务状态 + 节流 + 分发给两个接收者。
func (m *Manager) wrapProgress(js *jobState, fn ProgressFunc) ProgressFunc {
	return func(p Progress) {
		p.JobID = js.id
		p.LocalPath = js.local
		p.RemotePath = js.remote
		p.Direction = js.direction

		js.mu.Lock()
		js.transferred = p.Transferred
		if p.Total > 0 {
			js.total = p.Total
		}
		now := time.Now()
		elapsed := now.Sub(js.lastEmit)
		// 节流：非最后一块且距上次回调不足 100ms 就丢弃。
		if !p.Done && elapsed < progressInterval {
			js.mu.Unlock()
			return
		}
		if elapsed > 0 {
			js.speed = float64(p.Transferred-js.lastBytes) / elapsed.Seconds()
		}
		js.lastEmit = now
		js.lastBytes = p.Transferred
		p.BytesPerSecond = js.speed
		if js.total > 0 {
			p.Percent = percentOf(p.Transferred, js.total)
		}
		js.mu.Unlock()

		m.dispatch(p, fn)
	}
}

// dispatch 把进度发给全局回调和本次调用的回调。
// 回调实现可能 panic（例如前端桥接层），这里兜住，避免拖垮传输 goroutine。
func (m *Manager) dispatch(p Progress, fn ProgressFunc) {
	// 读全局回调要加锁：SetProgress 可能来自 UI 线程。
	m.mu.RLock()
	global := m.progress
	m.mu.RUnlock()
	safeCall(global, p)
	safeCall(fn, p)
}

func safeCall(fn ProgressFunc, p Progress) {
	if fn == nil {
		return
	}
	defer func() { _ = recover() }()
	fn(p)
}

// progressOf 构造一个不经过节流的进度快照（用于开始/结束事件）。
func (m *Manager) progressOf(js *jobState, done bool) Progress {
	js.mu.Lock()
	defer js.mu.Unlock()
	p := Progress{
		JobID:          js.id,
		Direction:      js.direction,
		LocalPath:      js.local,
		RemotePath:     js.remote,
		Transferred:    js.transferred,
		Total:          js.total,
		BytesPerSecond: js.speed,
		Done:           done,
	}
	p.Percent = percentOf(p.Transferred, p.Total)
	if done && js.err != nil {
		p.Error = js.err.Error()
	}
	if done && js.err == nil && p.Total > 0 {
		p.Percent = 100
	}
	return p
}

// normalizeTransferErr 把 context 取消统一映射成 ErrCanceled，
// 这样调用方只判断一个错误值，不用关心底层是 ctx 还是 SFTP 报的断连。
func normalizeTransferErr(ctx context.Context, err error) error {
	if errors.Is(err, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
		return ErrCanceled
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return err
}

// replaceLocalFile 把临时文件替换成目标文件。
// Windows 上 os.Rename 不能覆盖已存在的文件，所以先删再改。
func replaceLocalFile(temp, target string) error {
	if err := os.Rename(temp, target); err == nil {
		return nil
	}
	if removeErr := os.Remove(target); removeErr != nil && !os.IsNotExist(removeErr) {
		return fmt.Errorf("无法覆盖本地文件：%w", removeErr)
	}
	if err := os.Rename(temp, target); err != nil {
		return fmt.Errorf("无法保存本地文件：%w", err)
	}
	return nil
}

func buildResult(size int64, started time.Time) Result {
	d := time.Since(started)
	r := Result{Size: size, DurationMs: d.Milliseconds()}
	if d > 0 {
		r.Speed = float64(size) / d.Seconds()
	}
	return r
}

// ---------------------------------------------------------------------------
// jobState 的状态机
// ---------------------------------------------------------------------------

func (js *jobState) markRunning() {
	js.mu.Lock()
	js.status = StatusRunning
	js.started = time.Now()
	js.lastEmit = js.started
	js.mu.Unlock()
}

func (js *jobState) setTotal(n int64) {
	js.mu.Lock()
	js.total = n
	js.mu.Unlock()
}

func (js *jobState) totalSize() int64 {
	js.mu.Lock()
	defer js.mu.Unlock()
	return js.total
}

// settle 落最终状态、记录结果与错误，并释放任务自己的 context。
// 调用方必须已持有 js.once，保证只执行一次。
func (js *jobState) settle(r Result, err error) {
	js.mu.Lock()
	js.finished = time.Now()
	js.result = r
	js.err = err
	switch {
	case err == nil:
		js.status = StatusDone
	case errors.Is(err, ErrCanceled), errors.Is(err, context.Canceled):
		js.status = StatusCanceled
		js.err = ErrCanceled
	default:
		js.status = StatusFailed
	}
	if js.started.IsZero() {
		js.started = js.finished
	}
	cancel := js.cancel
	js.mu.Unlock()
	if cancel != nil {
		// 任务结束后释放派生 context，避免泄漏计时器。
		cancel()
	}
}

func (js *jobState) final() (Result, error) {
	js.mu.Lock()
	defer js.mu.Unlock()
	return js.result, js.err
}

func (js *jobState) progress() Progress {
	js.mu.Lock()
	defer js.mu.Unlock()
	p := Progress{
		JobID:          js.id,
		Direction:      js.direction,
		LocalPath:      js.local,
		RemotePath:     js.remote,
		Transferred:    js.transferred,
		Total:          js.total,
		BytesPerSecond: js.speed,
		Done:           js.status == StatusDone || js.status == StatusCanceled || js.status == StatusFailed,
	}
	p.Percent = percentOf(p.Transferred, p.Total)
	if js.err != nil {
		p.Error = js.err.Error()
	}
	return p
}

func (js *jobState) snapshot() Job {
	js.mu.Lock()
	defer js.mu.Unlock()
	j := Job{
		ID:          js.id,
		Direction:   js.direction,
		LocalPath:   js.local,
		RemotePath:  js.remote,
		Total:       js.total,
		Transferred: js.transferred,
		Speed:       js.speed,
		Status:      js.status,
		StartedAt:   js.started,
		FinishedAt:  js.finished,
	}
	j.Percent = percentOf(j.Transferred, j.Total)
	if js.err != nil {
		j.Error = js.err.Error()
	}
	return j
}
