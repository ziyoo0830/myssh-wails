//go:build !windows

package main

/*
 * 非 Windows 平台的窗口焦点检测。
 *
 * Win32 的 GetForegroundWindow 是 Windows 专有的。
 * 其它平台先不做（本项目的目标平台是 Windows）。
 */

import "time"

func (a *App) watchWindowFocus() {
	// 什么都不做，直接阻塞到退出
	for {
		select {
		case <-a.stopFocusWatch:
			return
		case <-time.After(time.Hour):
		}
	}
}
