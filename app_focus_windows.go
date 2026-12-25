//go:build windows

package main

/*
 * 窗口焦点恢复（Windows）。
 *
 * 问题：Alt+Tab 切回 MySSH 后键盘没反应，必须鼠标点一下终端。
 *
 * 为什么 JS 层解决不了：
 *   诊断日志证明 document.hasFocus() 返回 true、
 *   document.activeElement 就是 xterm 的 textarea，
 *   但键盘事件到不了 —— 说明 DOM 焦点是对的，
 *   缺的是 **WebView2 控件在 HWND 层的键盘焦点**。
 *   用 el.focus() / window.focus() 都改不了这一层。
 *
 * 为什么鼠标点一下就好了：
 *   真实点击走 Windows 的输入管线，会把键盘焦点
 *   正确路由到 WebView2 的子窗口；而我们只能模拟 DOM 操作。
 *
 * 解决办法：直接在 Win32 层对 WebView2 的子窗口调 SetFocus。
 *   1. 找到本进程的顶层窗口（EnumWindows + PID 匹配）
 *   2. 枚举它的子窗口，最深的那个就是 WebView2 渲染窗口
 *   3. AttachThreadInput 后 SetFocus（跨线程调 SetFocus 会失败）
 */

import (
	"fmt"
	"runtime"
	"syscall"
	"time"
	"unsafe"

	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"
)

var (
	u32 = syscall.NewLazyDLL("user32.dll")
	k32 = syscall.NewLazyDLL("kernel32.dll")

	procGetForegroundWindow = u32.NewProc("GetForegroundWindow")
	procGetWindowThreadPID  = u32.NewProc("GetWindowThreadProcessId")
	procIsWindowVisible     = u32.NewProc("IsWindowVisible")
	procEnumWindows         = u32.NewProc("EnumWindows")
	procEnumChildWindows    = u32.NewProc("EnumChildWindows")
	procSetFocus            = u32.NewProc("SetFocus")
	procGetFocus            = u32.NewProc("GetFocus")
	procGetWindowRect       = u32.NewProc("GetWindowRect")
	procAttachThreadInput   = u32.NewProc("AttachThreadInput")
	procSetForegroundWindow = u32.NewProc("SetForegroundWindow")
	procSetActiveWindow     = u32.NewProc("SetActiveWindow")
	procBringWindowToTop    = u32.NewProc("BringWindowToTop")
	procShowWindow          = u32.NewProc("ShowWindow")
	procIsIconic            = u32.NewProc("IsIconic")
	procGetCurrentThreadID  = k32.NewProc("GetCurrentThreadId")
	procGetClassNameW       = u32.NewProc("GetClassNameW")
	procGetCursorPos        = u32.NewProc("GetCursorPos")
	procSetCursorPos        = u32.NewProc("SetCursorPos")
	procSendInput           = u32.NewProc("SendInput")
)

// diagChildren 存最近一次枚举到的子窗口信息，供诊断日志使用
var diagChildren []string

// windowClassName 返回窗口的类名（用于判断哪个子窗口能接受焦点）。
func windowClassName(h uintptr) string {
	buf := make([]uint16, 256)
	n, _, _ := procGetClassNameW.Call(h, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return "?"
	}
	return syscall.UTF16ToString(buf[:n])
}

// foregroundIsSelf 判断当前前台窗口是否属于本进程。
func foregroundIsSelf() bool {
	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		return false
	}
	if vis, _, _ := procIsWindowVisible.Call(hwnd); vis == 0 {
		return false
	}
	var pid uint32
	procGetWindowThreadPID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	return int(pid) == syscall.Getpid()
}

/*
 * findSelfWindow 找到本进程的可见顶层窗口。
 *
 * 为什么不用 GetForegroundWindow：
 *   轮询时它可能已经变了。这里要的是"我的窗口"，
 *   不管它当前是不是前台。
 */
func findSelfWindow() uintptr {
	var found uintptr
	cb := syscall.NewCallback(func(hwnd uintptr, _ uintptr) uintptr {
		var pid uint32
		procGetWindowThreadPID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		if int(pid) != syscall.Getpid() {
			return 1 // 继续枚举
		}
		if vis, _, _ := procIsWindowVisible.Call(hwnd); vis == 0 {
			return 1
		}
		// 太小的窗口不是主窗口（可能有隐藏的辅助窗口）
		var r [4]int32
		procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r[0])))
		if r[2]-r[0] < 100 || r[3]-r[1] < 100 {
			return 1
		}
		found = hwnd
		return 0 // 找到就停
	})
	procEnumWindows.Call(cb, 0)
	return found
}

/*
 * focusDeepestChild 找到 hwnd 最深的子窗口并给它键盘焦点。
 *
 * EnumChildWindows 是深度优先枚举，最后一个通常就是叶子节点
 * （WebView2 的实际渲染/输入窗口）。
 *
 * 为什么要 AttachThreadInput：
 *   SetFocus 要求调用线程拥有目标窗口。
 *   Wails 的窗口由主线程创建，我们的轮询 goroutine 在别的线程上，
 *   不 attach 的话 SetFocus 会静默失败（返回 NULL 且 GetLastError 为 0）。
 */
func focusDeepestChild(hwnd uintptr) uintptr {
	var deepest uintptr
	var list []uintptr
	cb := syscall.NewCallback(func(h uintptr, _ uintptr) uintptr {
		deepest = h
		list = append(list, h)
		return 1 // 继续，取最后一个
	})
	procEnumChildWindows.Call(hwnd, cb, 0)

	/*
	 * 诊断：把所有子窗口的类名打出来。
	 *
	 * WebView2 的层级里只有 Chrome_RenderWidgetHostHWND 能接受
	 * 键盘焦点，其它（如 Chrome_WidgetWin_0）设了也无效。
	 * 之前"取最后一个"的假设是错的 —— 需要看类名选。
	 */
	var sb []string
	for _, h := range list {
		sb = append(sb, fmt.Sprintf("%#x:%s", h, windowClassName(h)))
	}
	diagChildren = sb

	target := deepest
	if target == 0 {
		target = hwnd // 没有子窗口就设窗口自己
	}

	/*
	 * 按类名挑出真正能接受键盘焦点的窗口。
	 *
	 * WebView2 的窗口层级（从外到内）大致是：
	 *   Chrome_WidgetWin_0        容器
	 *     Chrome_RenderWidgetHostHWND  ← 只有这个能收键盘
	 * 之前的"取最后一个"拿到的是容器，SetFocus 返回 NULL。
	 */
	for _, h := range list {
		cls := windowClassName(h)
		if cls == "Chrome_RenderWidgetHostHWND" {
			target = h
			break
		}
	}

	// 附到目标窗口的线程，才能 SetFocus
	targetThread, _, _ := procGetWindowThreadPID.Call(target, 0)
	myThread, _, _ := procGetCurrentThreadID.Call()
	attached := false
	if targetThread != 0 && targetThread != myThread {
		if ok, _, _ := procAttachThreadInput.Call(myThread, targetThread, 1); ok != 0 {
			attached = true
		}
	}
	procSetFocus.Call(target)
	if attached {
		procAttachThreadInput.Call(myThread, targetThread, 0)
	}
	return target
}

/*
 * watchWindowFocus 监听前台窗口变化，变前台时抢回键盘焦点。
 *
 * 原来用 150ms 轮询 GetForegroundWindow：一天 57 万次系统调用，
 * 而这些调用 99.99% 的结果都是"没变"。CPU 占用不大但完全没必要。
 *
 * 改成 SetWinEventHook(EVENT_SYSTEM_FOREGROUND)：由系统在
 * 前台窗口真正变化时回调我们，空闲时零开销。
 *
 * 两个关键约束：
 *  1. SetWinEventHook 的回调运行在调用它的线程上，需要消息循环
 *     （GetMessage/DispatchMessage）才能持续收到事件 —— 否则回调
 *     收不到消息。所以这里起一个专门的 pump goroutine。
 *  2. 回调里绝不能做耗时操作：它跑在系统消息处理路径上，
 *     拖慢会导致整个桌面输入卡顿。所以回调只往 channel 里塞信号，
 *     真正的 SetFocus 在另一个 goroutine 里做。
 */
func (a *App) watchWindowFocus() {
	events := make(chan struct{}, 1)
	ready := make(chan uintptr, 1)

	/*
	 * 装 hook 和跑消息泵必须在同一个 OS 线程上，否则收不到事件 ——
	 * SetWinEventHook 把 hook 挂到调用线程的消息队列，
	 * GetMessage 只读当前线程的队列。详见 runEventLoop 的注释。
	 *
	 * LockOSThread 必须在 goroutine 内部调用（锁的是当前 goroutine
	 * 所在线程），所以这里整个事件循环塞进一个 goroutine，
	 * 不再分两步。
	 */
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		runEventLoop(events, ready)
	}()

	hook := <-ready
	if hook == 0 {
		// Hook 装不上（极少数受限环境）就退回轮询，功能不能丢。
		a.WriteDiag("FOCUS", "SetWinEventHook 失败，退回轮询")
		a.watchWindowFocusPolling()
		return
	}

	/*
	 * 启动时补一次焦点。
	 *
	 * EVENT_SYSTEM_FOREGROUND 只在"前台窗口发生变化"时回调。
	 * 程序启动时窗口本来就是前台，没有发生变化 —— 这个事件永远不会来，
	 * 于是 WebView2 的键盘焦点从头到尾没建立过：首页按任何快捷键都没反应，
	 * 点一下终端才能打字。旧版 150ms 轮询天然补上了这一次（首轮 now=true,
	 * wasForeground=false → 触发），改事件驱动后这个"首轮"丢了。
	 *
	 * 延迟 600ms：窗口和 WebView2 子窗口要等 wails 建完才找得到。
	 */
	go func() {
		select {
		case <-a.stopFocusWatch:
			return
		case <-time.After(600 * time.Millisecond):
		}
		if foregroundIsSelf() {
			a.restoreKeyboardFocus()
		}
	}()

	for {
		select {
		case <-a.stopFocusWatch:
			return
		case <-events:
			// 回调已经确认"本进程窗口变成前台"，这里直接抢焦点。
			// 再做一次 foregroundIsSelf 兜底，防止事件与状态不同步。
			if foregroundIsSelf() {
				a.restoreKeyboardFocus()
			}
		}
	}
}

/*
 * watchWindowFocusPolling 是 Hook 不可用时的兜底路径。
 *
 * 保留原来的轮询实现，只在 setWinEventHook 失败时走这里。
 */
func (a *App) watchWindowFocusPolling() {
	const interval = 500 * time.Millisecond

	wasForeground := false
	for {
		select {
		case <-a.stopFocusWatch:
			return
		case <-time.After(interval):
		}

		now := foregroundIsSelf()
		if now && !wasForeground {
			a.restoreKeyboardFocus()
		}
		wasForeground = now
	}
}

// restoreKeyboardFocus 做 Win32 层的焦点恢复，并留下诊断。
func (a *App) restoreKeyboardFocus() {
	win := findSelfWindow()
	if win == 0 {
		a.WriteDiag("FOCUS", "找不到本进程窗口")
		return
	}

	/*
	 * 激活窗口。
	 *
	 * 不要无条件调 ShowWindow(SW_RESTORE)：它会把最大化的窗口
	 * 还原成普通大小 —— 用户切回来发现窗口变小了，这是不可接受的
	 * 副作用。只在窗口确实最小化时才恢复。
	 *
	 * IsIconic 判断"是否最小化"，和 IsZoomed（是否最大化）不同。
	 */
	if isIconic, _, _ := procIsIconic.Call(win); isIconic != 0 {
		procShowWindow.Call(win, 9) // SW_RESTORE：仅从最小化恢复
	}
	procBringWindowToTop.Call(win)
	procSetForegroundWindow.Call(win)
	procSetActiveWindow.Call(win)

	target := focusDeepestChild(win)

	// 诊断：确认 SetFocus 之后焦点真的落在目标上
	got, _, _ := procGetFocus.Call()
	fg, _, _ := procGetForegroundWindow.Call()
	a.WriteDiag("FOCUS", fmt.Sprintf(
		"win=%#x target=%#x gotFocus=%#x foreground=%#x isSelf=%v",
		win, target, got, fg, foregroundIsSelf()))
	a.WriteDiag("FOCUS-CHILDREN", fmt.Sprintf("%v", diagChildren))

	/*
	 * SetFocus 失败时改用真实点击。
	 *
	 * gotFocus=0x0 说明 Chromium 不接受 Win32 的 SetFocus ——
	 * 它有自己的焦点管理，只认真实输入事件。
	 * 这种情况下模拟一次鼠标点击，走完整的
	 * WM_MOUSEACTIVATE → SetFocus 流程。
	 */
	if got == 0 {
		a.clickToRestoreFocus(win)
	}

	/*
	 * 同时补一发 JS focus()。
	 *
	 * Win32 的 SetFocus 只管窗口层，DOM 层如果被别的元素
	 * 抢走了（比如刚关掉的对话框），还需要 JS 把焦点
	 * 放回 xterm 的 textarea。两层都做才稳。
	 */
	if a.ctx != nil {
		defer func() { _ = recover() }()
		wailsruntime.WindowExecJS(a.ctx, `
			(function(){
				try {
					var el = document.querySelector('.pane.focused .xterm-helper-textarea')
					      || document.querySelector('.xterm-helper-textarea');
					if (el) el.focus();
				} catch(e) {}
			})();
		`)
	}
}
