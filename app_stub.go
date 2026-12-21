package main

import (
	"encoding/json"
	"fmt"

	"myssh-wails/internal/store"
)

/*
 * 这个文件是各子模块的"接线处"。
 *
 * 真正的实现在 internal/ 下的包里（ssh、sftp、store、agent），
 * 这里只做转接：把 App 上的方法映射到那些包。
 *
 * 存储层已经接好了（见 app_store.go），
 * 剩下 SSH / SFTP / ZMODEM 等子模块完成后逐个替换。
 */

/* ---------------- 窗格 / SSH ---------------- */

func (a *App) createPaneInternal(p map[string]interface{}) (interface{}, error) {
	// TODO: 接入 internal/ssh
	id, _ := p["id"].(string)
	if id == "" {
		return nil, fmt.Errorf("缺少窗格 id")
	}

	host, _ := p["host"].(string)
	port := 22
	if v, ok := p["port"].(float64); ok {
		port = int(v)
	}
	username, _ := p["username"].(string)

	state := &paneState{
		ID:       id,
		Host:     host,
		Port:     port,
		Username: username,
		Cols:     120,
		Rows:     40,
	}
	a.panes[id] = state

	return map[string]interface{}{"id": id, "ok": true}, nil
}

func (a *App) closePaneInternal(id string) {
	// TODO: 接入 internal/ssh，断开连接
	delete(a.panes, id)
}

func (a *App) resizePaneInternal(p *paneState, cols, rows int) error {
	// TODO: 接入 internal/ssh
	p.Cols = cols
	p.Rows = rows
	return nil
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

/* ---------------- 主机密钥 ---------------- */

func (a *App) listKnownHostsInternal() (interface{}, error) {
	// TODO: 接入 internal/store 的 known_hosts
	return []interface{}{}, nil
}

func (a *App) deleteKnownHostInternal(host string) error {
	// TODO: 接入 internal/store 的 known_hosts
	return nil
}
