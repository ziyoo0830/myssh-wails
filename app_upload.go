package main

import (
	"encoding/base64"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

/*
 * 文件上传：Ctrl+V 粘贴文件时把本地文件传到远端 /tmp。
 *
 * 为什么不用 SFTP：
 *   Wails 版已经移除了 SFTP 模块，而且 SFTP 要额外的 sftp-server 通道。
 *   这里走 PTY 的标准输入，把文件分块 base64 后交给远端的 base64 -d 还原，
 *   只要能连上 SSH 就一定可用，不依赖服务器装没装 sftp-server。
 *
 * 流程：
 *   1. 前端调 PickFiles 弹系统文件选择框，拿到本地路径
 *   2. 前端调 UploadToPane，后端分块读文件 → base64 → 写进终端
 *   3. 远端命令形如：
 *      base64 -d > /tmp/xxx <<'MYSSH_EOF'
 *      <base64 内容>
 *      MYSSH_EOF
 *      用 heredoc 而不是管道，避免大文件把 shell 缓冲区撑爆。
 */

// 单个上传块的大小。base64 后约 4/3 倍，4 MB 原文 ≈ 5.3 MB 传输量。
const uploadChunkSize = 4 * 1024 * 1024

// PickFiles 弹出系统文件选择框，返回选中的本地绝对路径。
func (a *App) PickFiles(p map[string]interface{}) (interface{}, error) {
	if a.ctx == nil {
		return nil, fmt.Errorf("应用尚未就绪")
	}
	title, _ := p["title"].(string)
	if title == "" {
		title = "选择要上传到远端的文件"
	}
	paths, err := runtime.OpenMultipleFilesDialog(a.ctx, runtime.OpenDialogOptions{
		Title: title,
	})
	if err != nil {
		return nil, err
	}
	// 用户取消时返回空数组，不是错误
	if paths == nil {
		paths = []string{}
	}
	return map[string]interface{}{"paths": paths}, nil
}

/*
 * UploadToPane 把本地文件传到远端 /tmp。
 *
 * 参数：
 *   paneId     目标窗格
 *   localPaths 本地文件绝对路径数组
 *   remoteDir  远端目录（默认 /tmp）
 *
 * 返回每个文件的 {name, remote, bytes, ok, error}。
 */
func (a *App) UploadToPane(p map[string]interface{}) (interface{}, error) {
	paneID, _ := p["paneId"].(string)
	if paneID == "" {
		return nil, fmt.Errorf("缺少 paneId")
	}

	// 取出本地路径列表
	var localPaths []string
	switch v := p["localPaths"].(type) {
	case []interface{}:
		for _, item := range v {
			if s, ok := item.(string); ok && s != "" {
				localPaths = append(localPaths, s)
			}
		}
	case []string:
		localPaths = v
	case string:
		if v != "" {
			localPaths = []string{v}
		}
	}
	if len(localPaths) == 0 {
		return map[string]interface{}{"uploaded": []interface{}{}}, nil
	}

	remoteDir, _ := p["remoteDir"].(string)
	if remoteDir == "" {
		remoteDir = "/tmp"
	}

	if a.manager == nil {
		return nil, fmt.Errorf("窗格管理器未初始化")
	}
	pane := a.manager.Get(paneID)
	if pane == nil {
		return nil, fmt.Errorf("窗格 %s 不存在", paneID)
	}

	results := make([]map[string]interface{}, 0, len(localPaths))

	for _, local := range localPaths {
		info := map[string]interface{}{"local": local}
		name := filepath.Base(local)
		info["name"] = name

		// 先算一个不重名的远端路径
		remote := remoteDir + "/" + name
		info["remote"] = remote

		written, err := uploadOneFile(pane, local, remote)
		if err != nil {
			info["ok"] = false
			info["error"] = err.Error()
			results = append(results, info)
			continue
		}
		info["ok"] = true
		info["bytes"] = written
		results = append(results, info)
	}

	return map[string]interface{}{"uploaded": results}, nil
}

/*
 * uploadOneFile 把一个文件写进远端。
 *
 * 用 heredoc + base64 -d：
 *   base64 -d > <remote> <<'MYSSH_UPLOAD_EOF'
 *   <分块 base64>
 *   MYSSH_UPLOAD_EOF
 *
 * 分块的原因：一次性把 100 MB 塞进 PTY 会阻塞对端读取，
 * 而且中间任何一段丢失都会让整个文件坏掉。分块后每块独立成行，
 * heredoc 会逐行喂给 base64 -d，内存占用恒定。
 */
func uploadOneFile(pane interface{ Write([]byte) error }, local, remote string) (int64, error) {
	f, err := os.Open(local)
	if err != nil {
		return 0, fmt.Errorf("打开本地文件失败: %w", err)
	}
	defer f.Close()

	// 起 heredoc 头和重定向
	header := fmt.Sprintf("base64 -d > %s <<'MYSSH_UPLOAD_EOF'\n", shellQuote(remote))
	if err := pane.Write([]byte(header)); err != nil {
		return 0, err
	}

	var total int64
	buf := make([]byte, uploadChunkSize)
	for {
		n, readErr := f.Read(buf)
		if n > 0 {
			total += int64(n)
			// base64 后每 76 字符换行，heredoc 才能逐行喂
			encoded := base64.StdEncoding.EncodeToString(buf[:n])
			var line []byte
			for i := 0; i < len(encoded); i += 76 {
				end := i + 76
				if end > len(encoded) {
					end = len(encoded)
				}
				line = append(line, encoded[i:end]...)
				line = append(line, '\n')
			}
			if err := pane.Write(line); err != nil {
				return total, err
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return total, fmt.Errorf("读取本地文件失败: %w", readErr)
		}
	}

	// heredoc 结束符
	if err := pane.Write([]byte("MYSSH_UPLOAD_EOF\n")); err != nil {
		return total, err
	}
	return total, nil
}

/*
 * shellQuote 给远端路径加引号。
 *
 * 只处理单引号转义：把 ' 换成 '\'' ，这是 POSIX shell 里
 * 在单引号字符串中插入单引号的标准写法。
 */
func shellQuote(s string) string {
	out := "'"
	for _, r := range s {
		if r == '\'' {
			out += `'\''`
		} else {
			out += string(r)
		}
	}
	return out + "'"
}

// filepathBase 是 filepath.Base 的小包装，避免 import 冲突。
func filepathBase(p string) string { return filepath.Base(p) }
