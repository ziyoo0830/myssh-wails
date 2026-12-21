package main

import (
	"syscall"
	"unsafe"
)

/*
 * 读取主显示器的工作区尺寸（不含任务栏）。
 *
 * Wails 的 options.App 里没有"按屏幕算尺寸"的现成字段，
 * 所以这里直接调 Win32。只在 Windows 上编译。
 */

var (
	user32               = syscall.NewLazyDLL("user32.dll")
	procSystemMetricInfo = user32.NewProc("GetSystemMetricsForDpi")
	procGetDpiForSystem  = user32.NewProc("GetDpiForSystem")
	procSystemMetric     = user32.NewProc("GetSystemMetrics")
)

const (
	smCXScreen     = 0
	smCYScreen     = 1
	smCXFullScreen = 16 // 含任务栏
	smCYFullScreen = 17
)

/* getWorkArea 返回工作区宽高（已按 DPI 缩放） */
func getWorkArea() (int, int) {
	w, h := workAreaDPI()
	if w > 0 && h > 0 {
		return w, h
	}
	// 退回不按 DPI 的老 API
	return syscallMetric(smCXFullScreen), syscallMetric(smCYFullScreen)
}

/* workAreaDPI 用 GetSystemMetricsForDpi 拿物理像素，再换算成逻辑像素 */
func workAreaDPI() (int, int) {
	dpi, _, _ := procGetDpiForSystem.Call()
	if dpi == 0 {
		return 0, 0
	}
	cx, _, _ := procSystemMetricInfo.Call(smCXFullScreen, dpi)
	cy, _, _ := procSystemMetricInfo.Call(smCYFullScreen, dpi)
	scale := float64(dpi) / 96.0
	if scale <= 0 {
		scale = 1
	}
	return int(float64(cx) / scale), int(float64(cy) / scale)
}

func syscallMetric(index int) int {
	v, _, _ := procSystemMetric.Call(uintptr(index))
	return int(int32(v))
}

/* 确保 unsafe 被使用（syscall.Call 的参数需要它） */
var _ = unsafe.Pointer(nil)
