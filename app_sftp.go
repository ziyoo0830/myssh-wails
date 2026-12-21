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

	_ = c
	_ = localPath
	_ = remotePath
	// TODO: internal/sftp 的 Upload 方法还在迁移中
	return fmt.Errorf("上传功能尚未实现（等待 internal/sftp/transfer.go 完成）")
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

	_ = c
	_ = remotePath
	_ = localPath
	// TODO: internal/sftp 的 Download 方法还在迁移中
	return fmt.Errorf("下载功能尚未实现（等待 internal/sftp/transfer.go 完成）")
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
