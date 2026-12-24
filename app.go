package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"sync"

	"github.com/wailsapp/wails/v2/pkg/runtime"

	"myssh-wails/internal/ssh"
	"myssh-wails/internal/store"
)

/*
 * App 是整个后端的总入口，所有前端能调用的方法都挂在这里。
 *
 * 设计要点：
 *   - 前端通过 window.go.main.App.<Method>() 调用
 *   - 每个窗格有独立的 SSH 会话，用 paneID 区分
 *   - 终端数据通过 Wails 事件推给前端（terminal:<paneID>）
 *   - 所有共享状态用 mutex 保护
 */
type App struct {
	ctx context.Context

	mu sync.RWMutex

	// 各子模块（由对应的 .go 文件初始化）
	panes map[string]*paneState

	// 窗格管理器：负责连接、重连、回放缓冲、日志
	manager *ssh.Manager

	// 关闭时清理用
	closing bool

	// 窗口焦点轮询的停止信号（见 app_focus_windows.go）
	stopFocusWatch chan struct{}
}

/* 一个窗格的运行时状态 */
type paneState struct {
	ID       string
	Host     string
	Port     int
	Username string
	Cols     int
	Rows     int

	/*
	 * SSH 连接和 PTY 会话。
	 *
	 * 用 interface{} 是因为 internal/ssh 还在迁移中 ——
	 * 模块就绪后改成具体类型 *ssh.Client / *ssh.Pane。
	 */
	client interface{}
	pane   interface{}
	shell  interface{}
	writer func([]byte) error

	// 回放缓冲：存原始字节，发送时才转 base64
	buffer      [][]byte
	bufferBytes int
}

const (
	maxBufferBytesPerPane = 1 * 1024 * 1024  // 单窗格 1 MB
	maxTotalBufferBytes   = 24 * 1024 * 1024 // 总计 24 MB
	maxPanes              = 32
)

func NewApp() *App {
	return &App{
		panes: make(map[string]*paneState),
	}
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	log.Println("[MySSH] 启动")

	if err := a.initStore(); err != nil {
		log.Printf("[MySSH] 初始化存储失败: %v", err)
	}
	// 窗格管理器（连接、重连、缓冲、日志）
	a.initPaneManager()

	/*
	 * 启动窗口焦点轮询。
	 *
	 * 解决 Alt+Tab 切回后键盘不生效：WebView2 自己的 focus 事件
	 * 和 Windows 前台状态不同步，只能从 Go 侧查 Win32 来兜底。
	 */
	a.stopFocusWatch = make(chan struct{})
	go a.watchWindowFocus()
}

func (a *App) shutdown(ctx context.Context) {
	a.mu.Lock()
	a.closing = true
	manager := a.manager
	a.panes = make(map[string]*paneState)
	stopFocus := a.stopFocusWatch
	a.stopFocusWatch = nil
	a.mu.Unlock()

	// 停掉窗口焦点轮询 goroutine
	if stopFocus != nil {
		select {
		case <-stopFocus:
			// 已经关过
		default:
			close(stopFocus)
		}
	}

	// Manager 统一关闭所有窗格
	if manager != nil {
		manager.CloseAll()
	}
	log.Println("[MySSH] 已退出")
}

func (a *App) beforeClose(ctx context.Context) bool {
	return false // false = 允许关闭
}

/* ------------------------------------------------------------------ */
/* 会话管理                                                            */
/* ------------------------------------------------------------------ */

// ListSessions 返回所有保存的会话
func (a *App) ListSessions() (interface{}, error) {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.listSessionsInternal()
}

// SaveSession 新建或更新会话
func (a *App) SaveSession(s map[string]interface{}) (interface{}, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.saveSessionInternal(s)
}

/*
 * ReplaceSessions 整包替换会话数据。
 *
 * 对应前端 persistSessions()（PUT /api/sessions）。
 *
 * 为什么需要它而不只有 SaveSession：
 *   SaveSession 是"保存一个会话"，前端很多场景需要
 *   一次性提交整个 data（含 folders 顺序、批量调整）。
 *   persistSessions() 早就存在且被多处调用，
 *   但 Wails 版一直没接这个接口 —— 表现为
 *   改配色时弹「保存会话失败：HTTP 404」。
 */
func (a *App) ReplaceSessions(payload map[string]interface{}) (interface{}, error) {
	a.mu.Lock()
	defer a.mu.Unlock()

	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}

	var data store.Data
	if err := json.Unmarshal(raw, &data); err != nil {
		return nil, err
	}

	saved, err := store.SaveSessions(data)
	if err != nil {
		return nil, err
	}
	// 返回落盘后的数据，前端会用它的 folders/sessions 覆盖本地状态
	return saved, nil
}

// DeleteSession 删除会话
func (a *App) DeleteSession(id string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.deleteSessionInternal(id)
}

// ReorderSessions 调整顺序
func (a *App) ReorderSessions(payload map[string]interface{}) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.reorderSessionsInternal(payload)
}

// SaveFolder 新建/更新文件夹
func (a *App) SaveFolder(p map[string]interface{}) (interface{}, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.saveFolderInternal(p)
}

// DeleteFolder 删除文件夹
func (a *App) DeleteFolder(id string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.deleteFolderInternal(id)
}

/* ------------------------------------------------------------------ */
/* 设置                                                                */
/* ------------------------------------------------------------------ */

// GetSettings 读取应用设置
func (a *App) GetSettings() (interface{}, error) {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.getSettingsInternal()
}

// SetSettings 保存设置
func (a *App) SetSettings(p map[string]interface{}) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.setSettingsInternal(p)
}

/* ------------------------------------------------------------------ */
/* 窗格                                                                */
/* ------------------------------------------------------------------ */

// CreatePane 建立一个新的 SSH 窗格
func (a *App) CreatePane(p map[string]interface{}) (interface{}, error) {
	a.mu.Lock()
	defer a.mu.Unlock()

	if len(a.panes) >= maxPanes {
		return nil, fmt.Errorf("窗格数量已达上限（%d）", maxPanes)
	}
	return a.createPaneInternal(p)
}

// ClosePane 关闭窗格
func (a *App) ClosePane(id string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.closePaneInternal(id)
	return nil
}

// ListPanes 列出所有窗格
func (a *App) ListPanes() interface{} {
	a.mu.RLock()
	defer a.mu.RUnlock()
	out := make([]map[string]interface{}, 0, len(a.panes))
	for _, p := range a.panes {
		out = append(out, map[string]interface{}{
			"id":       p.ID,
			"host":     p.Host,
			"port":     p.Port,
			"username": p.Username,
			"cols":     p.Cols,
			"rows":     p.Rows,
		})
	}
	return out
}

// WritePane 把用户输入写进终端
func (a *App) WritePane(p map[string]interface{}) error {
	id, _ := p["id"].(string)
	data, _ := p["data"].(string)

	// 交给 Manager，它会处理连接状态和重连
	return a.writePaneInternal(id, []byte(data))
}

/*
 * WritePaneBytes 写原始字节到终端。
 *
 * 和 WritePane 的区别：WritePane 收字符串，适合用户输入；
 * 这个收字节数组，专给 ZMODEM 这类二进制协议用。
 *
 * 为什么不用 base64 字符串：ZMODEM 传输的是任意字节（含 0x00、0xFF），
 * 走 JSON 字符串会被转义或截断。前端把字节数组传过来，
 * 每个元素是 0–255 的整数，Go 这边直接还原成 []byte。
 */
func (a *App) WritePaneBytes(p map[string]interface{}) error {
	id, _ := p["id"].(string)

	var raw []byte
	switch v := p["bytes"].(type) {
	case []interface{}:
		raw = make([]byte, 0, len(v))
		for _, item := range v {
			switch n := item.(type) {
			case float64:
				raw = append(raw, byte(int(n)&0xFF))
			case int:
				raw = append(raw, byte(n&0xFF))
			}
		}
	case []byte:
		raw = v
	case string:
		raw = []byte(v)
	}

	if len(raw) == 0 {
		return nil
	}
	return a.writePaneInternal(id, raw)
}

// ResizePane 调整终端大小
func (a *App) ResizePane(p map[string]interface{}) error {
	id, _ := p["id"].(string)
	cols, _ := p["cols"].(float64)
	rows, _ := p["rows"].(float64)

	a.mu.RLock()
	pane := a.panes[id]
	a.mu.RUnlock()
	if pane == nil {
		return fmt.Errorf("窗格 %s 不存在", id)
	}
	return a.resizePaneInternal(pane, int(cols), int(rows))
}

/* ------------------------------------------------------------------ */
/* 终端数据推送                                                        */
/* ------------------------------------------------------------------ */

/*
 * pushTerminalData 把终端输出推给前端。
 *
 * 走 base64 是因为 Wails 的事件通道是 JSON，
 * 直接传 []byte 会变成数字数组，体积膨胀 3 倍且丢精度。
 */
func (a *App) pushTerminalData(paneID string, data []byte) {
	if a.ctx == nil || a.closing {
		return
	}

	// 记进回放缓冲
	a.appendBuffer(paneID, data)

	payload, _ := json.Marshal(map[string]string{
		"b64": base64.StdEncoding.EncodeToString(data),
	})
	a.emitEvent("terminal:"+paneID, string(payload))
}

/*
 * pushTerminalDataSeq 推送终端输出，带 seq 和 replay 标记。
 *
 * 为什么需要这两个字段：
 *   - replay=true 让前端先 term.reset() 再写。重放历史时不清屏，
 *     内容会追加到已有画面上，表现为"整屏刷一遍"。
 *   - seq 用于前端去重，防止同一段输出被重复渲染。
 *
 * 对应 Electron 版 server/pane-manager.js 的 attach()：
 *   ws.send(JSON.stringify({type:'data', b64, seq, replay:true}))
 */
func (a *App) pushTerminalDataSeq(paneID string, data []byte, seq uint64, replay bool) {
	if a.ctx == nil || a.closing {
		return
	}

	a.appendBuffer(paneID, data)

	payload, _ := json.Marshal(map[string]interface{}{
		"b64":    base64.StdEncoding.EncodeToString(data),
		"seq":    seq,
		"replay": replay,
	})
	a.emitEvent("terminal:"+paneID, string(payload))
}

/* appendBuffer 把输出记进回放缓冲，超出上限就淘汰最旧的 */
func (a *App) appendBuffer(paneID string, data []byte) {
	a.mu.Lock()
	defer a.mu.Unlock()

	pane := a.panes[paneID]
	if pane == nil {
		return
	}

	// 复制一份，避免上游复用底层数组
	chunk := make([]byte, len(data))
	copy(chunk, data)

	pane.buffer = append(pane.buffer, chunk)
	pane.bufferBytes += len(chunk)

	// 单窗格超限：丢最旧的
	for pane.bufferBytes > maxBufferBytesPerPane && len(pane.buffer) > 1 {
		old := pane.buffer[0]
		pane.buffer = pane.buffer[1:]
		pane.bufferBytes -= len(old)
	}
}

/* pushTerminalClosed 通知前端连接断了 */
func (a *App) pushTerminalClosed(paneID string, reason string) {
	if a.ctx == nil {
		return
	}
	a.emitEvent("terminal-closed:"+paneID, reason)
}

/* pushEvent 通用事件推送 */
func (a *App) pushEvent(name string, payload interface{}) {
	if a.ctx == nil || a.closing {
		return
	}
	a.emitEvent(name, payload)
}

/*
 * emitEvent 安全地发事件。
 *
 * Wails 的 runtime.EventsEmit 要求传入 startup 回调给的 context，
 * 否则它内部直接 log.Fatal 终止进程（recover 抓不到）。
 *
 * 所以非 Wails 环境（测试）必须显式设置 eventsDisabled，
 * 提前跳过，不能让进程走到 EventsEmit。
 */
func (a *App) emitEvent(name string, payload interface{}) {
	if a.ctx == nil || a.closing || eventsDisabled {
		return
	}
	runtime.EventsEmit(a.ctx, name, payload)
}

/*
 * eventsDisabled 由测试代码设为 true，跳过所有事件推送。
 *
 * 原因：Wails 的 EventsEmit 在非 Wails 生命周期里会直接终止进程，
 * log.Fatal 无法被 recover，只能提前判断。
 */
var eventsDisabled bool

/* ------------------------------------------------------------------ */
/* 剪贴板                                                              */
/* ------------------------------------------------------------------ */

// WriteClipboard 写系统剪贴板
func (a *App) WriteClipboard(text string) error {
	return a.writeClipboardInternal(text)
}

// ReadClipboard 读系统剪贴板
func (a *App) ReadClipboard() (string, error) {
	return a.readClipboardInternal()
}

/* ------------------------------------------------------------------ */
/* 主机密钥                                                            */
/* ------------------------------------------------------------------ */

// ListKnownHosts 列出已记录的主机密钥
func (a *App) ListKnownHosts() (interface{}, error) {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.listKnownHostsInternal()
}

// DeleteKnownHost 删除某台主机的密钥记录
func (a *App) DeleteKnownHost(host string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.deleteKnownHostInternal(host)
}
