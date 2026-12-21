package main

import (
	"fmt"
	"os"
	"path/filepath"
)

/*
 * storeLayer 是存储层的占位类型。
 *
 * 真正的实现会在 internal/store 包里（由 store-core 子任务产出），
 * 那时这里改成持有那个包的实例。
 */
type storeLayer struct {
	dataDir string
}

/*
 * 这个文件是各子模块的"接线处"。
 *
 * 真正的实现在 internal/ 下的包里（ssh、sftp、store、agent），
 * 这里只做转接：把 App 上的方法映射到那些包。
 *
 * 现在先用桩实现让整个项目能编译，
 * 等子模块完成后逐个替换。
 */

/* ---------------- 存储 ---------------- */

func (a *App) initStore() error {
	// TODO: 接入 internal/store
	dir, err := dataDir()
	if err != nil {
		return err
	}
	return os.MkdirAll(dir, 0o755)
}

func dataDir() (string, error) {
	base, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "MySSH", "data"), nil
}

func (a *App) listSessionsInternal() (interface{}, error) {
	// TODO: 接入 internal/store
	return map[string]interface{}{"sessions": []interface{}{}, "folders": []interface{}{}}, nil
}

func (a *App) saveSessionInternal(s map[string]interface{}) (interface{}, error) {
	// TODO: 接入 internal/store
	return s, nil
}

func (a *App) deleteSessionInternal(id string) error {
	// TODO: 接入 internal/store
	return nil
}

func (a *App) reorderSessionsInternal(payload map[string]interface{}) error {
	// TODO: 接入 internal/store
	return nil
}

func (a *App) saveFolderInternal(p map[string]interface{}) (interface{}, error) {
	// TODO: 接入 internal/store
	return p, nil
}

func (a *App) deleteFolderInternal(id string) error {
	// TODO: 接入 internal/store
	return nil
}

func (a *App) getSettingsInternal() (interface{}, error) {
	// TODO: 接入 internal/store
	return map[string]interface{}{
		"theme":    "system",
		"fontSize": 14,
		"font":     "JetBrains Mono",
	}, nil
}

func (a *App) setSettingsInternal(p map[string]interface{}) error {
	// TODO: 接入 internal/store
	return nil
}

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

/* ---------------- 主机密钥 ---------------- */

func (a *App) listKnownHostsInternal() (interface{}, error) {
	// TODO: 接入 internal/store
	return []interface{}{}, nil
}

func (a *App) deleteKnownHostInternal(host string) error {
	// TODO: 接入 internal/store
	return nil
}
