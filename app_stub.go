package main

import (
	"encoding/json"
	"fmt"

	"github.com/wailsapp/wails/v2/pkg/runtime"

	"myssh-wails/internal/ssh"
	"myssh-wails/internal/store"
)

/*
 * 剩余未接入模块的接线处。
 *
 * 存储层已接好（见 app_store.go）。
 * agent 监控与 SFTP 已从后端移除，不再有对应文件；
 * 这里放还没完成的：剪贴板、主机密钥、ZMODEM。
 */

/* ---------------- 设置 ---------------- */

func (a *App) getSettingsInternal() (interface{}, error) {
	return store.LoadSettings(), nil
}

func (a *App) setSettingsInternal(p map[string]interface{}) error {
	/*
	 * 前端传的是"只包含改动字段"的对象，
	 * store.ApplySettingsPatch 会把它合并到现有设置上。
	 */
	raw, err := json.Marshal(p)
	if err != nil {
		return err
	}
	_, err = store.ApplySettingsPatch(raw)
	return err
}

/* ---------------- 剪贴板 ---------------- */

func (a *App) writeClipboardInternal(text string) error {
	/*
	 * 写系统剪贴板。
	 *
	 * 为什么必须有后端实现：浏览器侧 navigator.clipboard.writeText
	 * 在"页面失焦"或"最近没有用户手势"时会抛 NotAllowedError。
	 * 终端里选中文字再按 Ctrl+C 恰好可能不满足手势条件，
	 * 于是复制失败 —— 用户看到"复制失败：剪贴板不可用"。
	 * Wails 的 ClipboardSetText 走原生 API，没有这些限制。
	 */
	if a.ctx == nil {
		return fmt.Errorf("应用尚未就绪")
	}
	return runtime.ClipboardSetText(a.ctx, text)
}

func (a *App) readClipboardInternal() (string, error) {
	if a.ctx == nil {
		return "", fmt.Errorf("应用尚未就绪")
	}
	return runtime.ClipboardGetText(a.ctx)
}

/* ---------------- 主机密钥 ---------------- */

func (a *App) listKnownHostsInternal() (interface{}, error) {
	/*
	 * 主机密钥管理器。数据源必须和 SSH 连接用的是同一个文件，
	 * 否则用户在这里删掉的记录，下次连接时又“复活”了。
	 */
	kh := ssh.NewFileKnownHosts(ssh.DefaultKnownHostsPath())
	return map[string]interface{}{"hosts": kh.List()}, nil
}

func (a *App) deleteKnownHostInternal(host string) error {
	if host == "" {
		return fmt.Errorf("缺少主机标识")
	}
	return ssh.NewFileKnownHosts(ssh.DefaultKnownHostsPath()).Delete(host)
}
