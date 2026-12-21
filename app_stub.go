package main

import (
	"encoding/json"

	"myssh-wails/internal/store"
)

/*
 * 剩余未接入模块的接线处。
 *
 * 存储层、agent、SFTP 已接好（见 app_store.go / app_agent_wire.go / app_sftp.go），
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
	// TODO: 用 Wails 的 clipboard 或 Win32 API
	return nil
}

func (a *App) readClipboardInternal() (string, error) {
	// TODO: 用 Wails 的 clipboard 或 Win32 API
	return "", nil
}

/* ---------------- 主机密钥 ---------------- */

func (a *App) listKnownHostsInternal() (interface{}, error) {
	// TODO: 接入 internal/store 的 known_hosts
	return []interface{}{}, nil
}

func (a *App) deleteKnownHostInternal(host string) error {
	// TODO: 接入 internal/store 的 known_hosts
	return nil
}
