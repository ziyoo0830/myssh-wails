//go:build windows

package main

/*
 * WinEventHook：事件驱动的前台窗口监听。
 *
 * 为什么不用轮询：GetForegroundWindow 一天调用 57 万次，
 * 结果 99.99% 都是"没变"。系统本来就有前台变化事件，
 * 用 SetWinEventHook 订阅 EVENT_SYSTEM_FOREGROUND 即可，
 * 空闲时完全零开销。
 *
 * 三条硬约束：
 *  1. 回调必须在**有消息循环的线程**上被投递。SetWinEventHook 本身
 *     会把它挂到调用线程的消息队列，没有 GetMessage 循环就收不到。
 *  2. 回调签名是固定 C 调用约定（stdcall），必须用 syscall.NewCallback，
 *     不能直接用 Go 函数。
 *  3. 回调在系统消息路径上执行，绝不做耗时操作 —— 只投递信号。
 */

import (
	"fmt"
	"syscall"
	"unsafe"
)

var (
	procSetWinEventHook  = u32.NewProc("SetWinEventHook")
	procUnhookWinEvent   = u32.NewProc("UnhookWinEvent")
	procGetMessageW      = u32.NewProc("GetMessageW")
	procTranslateMessage = u32.NewProc("TranslateMessage")
	procDispatchMessageW = u32.NewProc("DispatchMessageW")
)

const (
	// EVENT_SYSTEM_FOREGROUND = 0x0003：前台窗口发生变化。
	eventSystemForeground = 0x0003
	// WINEVENT_OUTOFCONTEXT：回调在注册线程的消息循环里被调用，
	// 不需要注入目标进程。这是我们唯一能用的模式（跨进程）。
	winEventOutOfContext = 0x0000
	// WINEVENT_SKIPOWNPROCESS：跳过本进程自己的窗口事件。
	// 我们要的是"本进程变成前台"，所以**不能**跳过自己。
	winEventSkipOwnProcess = 0x0002
	// WM_QUIT：用于唤醒消息循环让它退出。
	wmQuit = 0x0012
)

/*
 * msgStruct 是 Win32 MSG 结构体在 Go 里的镜像。
 * 布局必须与 windows.h 完全一致，否则 GetMessage 会写越界。
 */
type msgStruct struct {
	hwnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	ptX     int32
	ptY     int32
	private uint32
}

/*
 * hookState 保存回调需要的全局状态。
 *
 * 回调是 C 函数指针，拿不到 Go 的闭包上下文，
 * 只能通过包级变量把 channel 传进去。
 */
var hookState struct {
	events chan<- struct{}
	ready  chan<- struct{}
}

/*
 * setWinEventHook 安装前台窗口监听。
 *
 * 返回的 hook 句柄用于 unhookWinEvent。
 * 回调只做一件事：往 events 里非阻塞地塞一个信号。
 */
func setWinEventHook(events chan<- struct{}) (uintptr, error) {
	hookState.events = events

	cb := syscall.NewCallback(func(hWinEventHook, event, hwnd, idObject, idChild, dwEventThread, dwmsEventTime uintptr) uintptr {
		// 回调在系统消息路径上，只允许做最轻的操作。
		// 非阻塞发送：主循环忙不过来时丢弃这次信号即可 ——
		// 下次窗口变化还会再来，状态最终会一致。
		select {
		case hookState.events <- struct{}{}:
		default:
		}
		return 0
	})

	hook, _, err := procSetWinEventHook.Call(
		uintptr(eventSystemForeground),
		uintptr(eventSystemForeground),
		0, // hmodWin：0 = 当前模块
		cb,
		0, // idProcess：0 = 所有进程
		0, // idThread：0 = 所有线程
		uintptr(winEventOutOfContext),
	)
	if hook == 0 {
		return 0, fmt.Errorf("SetWinEventHook 失败: %w", err)
	}
	return hook, nil
}

// unhookWinEvent 卸载监听。忽略返回值：进程退出时无所谓。
func unhookWinEvent(hook uintptr) {
	if hook != 0 {
		procUnhookWinEvent.Call(hook)
	}
}

/*
 * pumpMessages 运行一个 Win32 消息循环。
 *
 * SetWinEventHook 的 OUTOFCONTEXT 回调依赖它才能被投递。
 *
 * 必须在**安装 hook 的同一个 OS 线程**上跑：
 *   SetWinEventHook 把 hook 挂到调用线程的消息队列上，
 *   GetMessage 只从当前线程的队列取消息。
 *   分两个 goroutine 做的话，Go 可能把 pump 漂到另一个线程，
 *   那个线程没有 hook —— 事件永远收不到，焦点恢复静默失效。
 *   runtime.LockOSThread 钉死线程，调用方负责 defer UnlockOSThread。
 *
 * 这个 goroutine 会一直阻塞在 GetMessage，直到收到 WM_QUIT。
 * 程序退出时不必显式停止它：进程结束，线程随之结束。
 */
func pumpMessages() {
	var msg msgStruct
	for {
		// GetMessage 返回值：-1 = 出错，0 = 收到 WM_QUIT，其它 = 有消息。
		ret, _, _ := procGetMessageW.Call(
			uintptr(unsafe.Pointer(&msg)),
			0, 0, 0,
		)
		if int32(ret) == -1 || ret == 0 {
			return
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}
}

/*
 * runEventLoop 在当前 OS 线程上装 hook 并跑消息泵。
 *
 * 装 hook、跑消息循环、卸 hook 必须全在同一个线程上：
 * 拆成两步就会像之前那样静默失效（hook 挂在线程 A，
 * 消息循环跑在线程 B，B 的队列里没有 hook）。
 *
 * 调用方必须自己 runtime.LockOSThread()，本函数只负责顺序。
 * 返回时 hook 已卸掉。
 */
func runEventLoop(events chan<- struct{}, ready chan<- uintptr) {
	hook, err := setWinEventHook(events)
	if err != nil {
		ready <- 0
		return
	}
	ready <- hook
	defer unhookWinEvent(hook)
	pumpMessages()
}
