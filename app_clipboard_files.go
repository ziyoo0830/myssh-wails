package main

import (
	"fmt"
	"syscall"
	"unsafe"
)

/*
 * 读取 Windows 剪贴板里的文件列表。
 *
 * 为什么需要这个：
 *   在资源管理器里 Ctrl+C 复制文件时，剪贴板里放的是 CF_HDROP
 *   格式（一份文件名列表），这是 Windows 专有的。
 *   Chromium 的 navigator.clipboard.read() 只认标准 Web 格式
 *   （text/plain、image/*、files），读不到 CF_HDROP，
 *   所以在浏览器里 Ctrl+V 粘贴文件会完全没反应。
 *
 *   这里直接用 Win32 API 读 CF_HDROP，把文件路径交给前端，
 *   前端再走 UploadToPane 上传。
 */

var (
	user32Clip       = syscall.NewLazyDLL("user32.dll")
	shell32Clip      = syscall.NewLazyDLL("shell32.dll")
	procOpenClip     = user32Clip.NewProc("OpenClipboard")
	procCloseClip    = user32Clip.NewProc("CloseClipboard")
	procGetClipData  = user32Clip.NewProc("GetClipboardData")
	procIsClipFmt    = user32Clip.NewProc("IsClipboardFormatAvailable")
	procRegClipFmt   = user32Clip.NewProc("RegisterClipboardFormatW")
	procDragQueryFile = shell32Clip.NewProc("DragQueryFileW")
)

const cfHDrop = 15

/*
 * ReadClipboardFiles 返回剪贴板里复制的文件路径。
 *
 * 没有文件时返回空数组（不是错误）——调用方据此判断
 * 该走文件上传还是普通文字粘贴。
 */
func (a *App) ReadClipboardFiles() (interface{}, error) {
	paths, err := clipboardFilePaths()
	if err != nil {
		// 剪贴板被别的程序占着、或者没有文件，都当成"没有文件"
		return map[string]interface{}{"paths": []string{}}, nil
	}
	return map[string]interface{}{"paths": paths}, nil
}

/* clipboardFilePaths 用 CF_HDROP 读文件路径列表 */
func clipboardFilePaths() ([]string, error) {
	// 先看有没有 CF_HDROP，没有就不用开剪贴板
	if r, _, _ := procIsClipFmt.Call(cfHDrop); r == 0 {
		return nil, fmt.Errorf("剪贴板里没有文件")
	}

	if r, _, err := procOpenClip.Call(0); r == 0 {
		return nil, fmt.Errorf("打开剪贴板失败: %w", err)
	}
	defer procCloseClip.Call()

	h, _, _ := procGetClipData.Call(cfHDrop)
	if h == 0 {
		return nil, fmt.Errorf("取 CF_HDROP 失败")
	}

	// DragQueryFileW(handle, 0xFFFFFFFF, nil, 0) 返回文件数量
	count, _, _ := procDragQueryFile.Call(h, 0xFFFFFFFF, 0, 0)
	n := int(count)
	if n <= 0 {
		return nil, fmt.Errorf("CF_HDROP 里没有文件")
	}

	out := make([]string, 0, n)
	for i := 0; i < n; i++ {
		// 先问需要多少字符
		size, _, _ := procDragQueryFile.Call(h, uintptr(i), 0, 0)
		if size == 0 {
			continue
		}
		buf := make([]uint16, int(size)+1)
		procDragQueryFile.Call(h, uintptr(i), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		out = append(out, syscall.UTF16ToString(buf))
	}
	return out, nil
}
