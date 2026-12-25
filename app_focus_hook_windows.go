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
 * 这个 goroutine 会一直阻塞在 GetMessage，直到收到 WM_QUIT。
 * 程序退出时不必显式停止它：进程结束，线程随之结束。
 * 但如果要支持"关闭窗口但进程不退出"，需要在 Close 时
 * 向这个线程 PostThreadMessage(WM_QUIT)。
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
