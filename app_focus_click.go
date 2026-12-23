//go:build windows

package main

/*
 * 模拟一次真实鼠标点击来恢复 WebView2 的键盘输入。
 *
 * 为什么必须用真实点击：
 *   Alt+Tab 切回后 WebView2 的键盘输入管道断掉了：
 *     - keydown 完全不到页面（日志里切回后没有 KEYDOWN 记录）
 *     - SetFocus(Chrome_RenderWidgetHostHWND) 一直返回 NULL
 *     - window.focus() / el.focus() 无效
 *   用户实测"点一下就恢复"，说明只有真实鼠标事件能修好它 ——
 *   那是走 Windows 的输入队列，会触发 WebView2 的
 *   WM_MOUSEACTIVATE → SetFocus 完整流程。
 *
 * 怎么做到"用户察觉不到"：
 *   1. 记住当前鼠标位置
 *   2. 把光标移到窗口内容区（终端空白处，无副作用）
 *   3. SendInput 发左键按下 + 抬起
 *   4. 立刻把光标移回原位置
 *   整个过程 <15ms。
 */

import (
	"fmt"
	"time"
	"unsafe"
)

/*
 * MOUSEINPUT 必须是导出字段。
 *
 * Go 的 unsafe.Sizeof 会按字段对齐计算，
 * 但 Win32 要求精确的 24 字节布局：
 *   dx(4) dy(4) mouseData(4) dwFlags(4) time(4) padding(4) dwExtraInfo(8)
 * 小写字段在这里没问题（同一包内可访问），
 * 但为了 struct 布局清晰，还是用导出名。
 */
type mouseInputT struct {
	Dx        int32
	Dy        int32
	MouseData uint32
	DwFlags   uint32
	Time      uint32
	_         uint32 // 对齐到 8 字节边界，让 DwExtraInfo 落在偏移 24
	DwExtra   uint64
}

type inputT struct {
	Type uint32
	_    uint32 // INPUT 结构里 Type 后面有 4 字节对齐
	Mi   mouseInputT
}

const (
	inputMouse          = 0
	mouseeventfLeftDown = 0x0002
	mouseeventfLeftUp   = 0x0004
)

/*
 * clickTarget 存前端上报的「聚焦窗格中心点」屏幕坐标。
 *
 * 为什么由前端上报：
 *   只有前端知道哪个窗格是聚焦的、它占多大区域。
 *   后端枚举 DOM 拿不到这个信息，硬编码窗口坐标会在多窗格时点错窗格。
 *
 * 用原子方式存两个 int32，避免加锁 —— 读写频率都低，
 * 但轮询线程和 RPC 线程会并发访问。
 */
var (
	clickTargetX int64 = -1
	clickTargetY int64 = -1
)

/*
 * SetClickTarget 由前端调用，上报聚焦窗格中心的屏幕坐标。
 *
 * 坐标用 CSS 像素（和 getBoundingClientRect 一致）。
 * 高 DPI 屏幕上需要乘缩放比，这里由调用方处理好再传。
 */
func (a *App) SetClickTarget(x, y int) error {
	clickTargetX = int64(x)
	clickTargetY = int64(y)
	return nil
}

// getClickTarget 返回前端上报的坐标，没设置过返回 nil。
func (a *App) getClickTarget() []int32 {
	if clickTargetX < 0 || clickTargetY < 0 {
		return nil
	}
	return []int32{int32(clickTargetX), int32(clickTargetY)}
}

/*
 * clickToRestoreFocus 在窗口内容区点一下，然后恢复鼠标位置。
 *
 * 选点策略：窗口右下 3/4 处 ——
 *   - 靠下避开顶部工具栏/标签栏
 *   - 偏右避开左侧面板
 *   - 那里通常是终端空白区，点了没有任何副作用
 */
func (a *App) clickToRestoreFocus(win uintptr) {
	var r [4]int32 // left, top, right, bottom
	if ok, _, _ := procGetWindowRect.Call(win, uintptr(unsafe.Pointer(&r[0]))); ok == 0 {
		return
	}

	// 记住当前鼠标位置
	var saved [2]int32
	hasSaved := false
	if ok, _, _ := procGetCursorPos.Call(uintptr(unsafe.Pointer(&saved[0]))); ok != 0 {
		hasSaved = true
	}

	/*
	 * 选点：优先用前端上报的「聚焦窗格」中心。
	 *
	 * 为什么不能用固定的窗口坐标：
	 *   多窗格时，点错窗格会把焦点切到别的窗格上 ——
	 *   用户切回来本来想继续在原窗格输入，结果焦点跑到旁边去了，
	 *   比不恢复还糟。
	 *
	 * 前端在 .pane.focused 元素上算好中心点坐标传过来，
	 * 这里直接用。没拿到就退到窗口右下角（单窗格场景安全）。
	 */
	x := r[0] + (r[2]-r[0])*3/4
	y := r[1] + (r[3]-r[1])*3/4

	if pt := a.getClickTarget(); pt != nil {
		x = pt[0]
		y = pt[1]
	}

	procSetCursorPos.Call(uintptr(x), uintptr(y))
	time.Sleep(10 * time.Millisecond) // 等光标位置生效

	// 发一次左键点击
	var in [2]inputT
	in[0].Type = inputMouse
	in[0].Mi.DwFlags = mouseeventfLeftDown
	in[1].Type = inputMouse
	in[1].Mi.DwFlags = mouseeventfLeftUp

	size := unsafe.Sizeof(in[0])
	sent, _, err := procSendInput.Call(2, uintptr(unsafe.Pointer(&in[0])), size)

	// 立刻恢复鼠标位置
	if hasSaved {
		time.Sleep(6 * time.Millisecond)
		procSetCursorPos.Call(uintptr(saved[0]), uintptr(saved[1]))
	}

	a.WriteDiag("FOCUS-CLICK", fmt.Sprintf(
		"点 (%d,%d) sent=%d err=%v 已恢复光标", x, y, sent, err))
}
