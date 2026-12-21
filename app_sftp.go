package main

import (
	"context"
	"fmt"

	"myssh-wails/internal/sftp"
)

/*
 * SFTP 接线。
 *
 * internal/sftp 提供：
 *   - Client：基于已有 SSH 连接的 SFTP 会话
 *   - List / Mkdir / Rename / Remove / Upload / Download
 *
 * 复用窗格已经建立的 SSH 连接，不重新建连。
 */

/* sftpFor 拿到（或创建）某个窗格的 SFTP 会话 */
func (a *App) sftpFor(paneID string) (*sftp.Client, error) {
	a.mu.Lock()
	defer a.mu.Unlock()

	p := a.panes[paneID]
	if p == nil {
		return nil, fmt.Errorf("窗格 %s 不存在", paneID)
	}
	if p.client == nil {
		return nil, fmt.Errorf("窗格 %s 未连接", paneID)
	}
	if p.sftp != nil {
		return p.sftp, nil
	}

	// TODO: 等 internal/ssh 就绪后，从 p.client 取出底层 *ssh.Client 建 SFTP
	return nil, fmt.Errorf("SSH 模块尚未接入")
}

// SftpList 列目录
func (a *App) SftpList(paneID, dir string) (interface{}, error) {
	c, err := a.sftpFor(paneID)
	if err != nil {
		return nil, err
	}
	entries, err := c.List(context.Background(), dir)
	if err != nil {
		return nil, err
	}
	return map[string]interface{}{
		"path":    dir,
		"entries": entries,
		"home":    c.Home(),
	}, nil
}

// SftpMkdir 新建目录
func (a *App) SftpMkdir(paneID, path string) error {
	c, err := a.sftpFor(paneID)
	if err != nil {
		return err
	}
	return c.MkdirAll(context.Background(), path, 0o755)
}

// SftpRename 重命名
func (a *App) SftpRename(paneID, from, to string) error {
	c, err := a.sftpFor(paneID)
	if err != nil {
		return err
	}
	return c.Rename(context.Background(), from, to)
}

// SftpDelete 删除（目录递归）
func (a *App) SftpDelete(paneID, path string) error {
	c, err := a.sftpFor(paneID)
	if err != nil {
		return err
	}
	return c.Remove(context.Background(), path, true)
}

// SftpUpload 上传本地文件
func (a *App) SftpUpload(p map[string]interface{}) error {
	paneID, _ := p["paneId"].(string)
	localPath, _ := p["localPath"].(string)
	remotePath, _ := p["remotePath"].(string)

	c, err := a.sftpFor(paneID)
	if err != nil {
		return err
	}

	/*
	 * 用 Manager 走分块上传，进度通过事件推给前端。
	 * 不把整个文件读进内存 —— 大文件会撑爆。
	 */
	mgr := sftp.NewManager(c, sftp.Options{Overwrite: true, CreateParent: true})
	_, err = mgr.Upload(context.Background(), localPath, remotePath, func(p sftp.Progress) {
		a.emitTransferProgress(paneID, "upload", remotePath, p.Transferred, p.Total)
	})
	return err
}

// SftpDownload 下载到本地
func (a *App) SftpDownload(p map[string]interface{}) error {
	paneID, _ := p["paneId"].(string)
	remotePath, _ := p["remotePath"].(string)
	localPath, _ := p["localPath"].(string)

	c, err := a.sftpFor(paneID)
	if err != nil {
		return err
	}

	mgr := sftp.NewManager(c, sftp.Options{Overwrite: true})
	_, err = mgr.Download(context.Background(), remotePath, localPath, func(p sftp.Progress) {
		a.emitTransferProgress(paneID, "download", remotePath, p.Transferred, p.Total)
	})
	return err
}

/* emitTransferProgress 把传输进度推给前端 */
func (a *App) emitTransferProgress(paneID, kind, path string, done, total int64) {
	a.pushEvent("transfer-progress", map[string]interface{}{
		"paneId": paneID,
		"kind":   kind,
		"path":   path,
		"done":   done,
		"total":  total,
	})
}
