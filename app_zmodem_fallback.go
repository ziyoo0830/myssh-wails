package main

/*
 * sz / rz 的降级实现。
 *
 * 背景：sz/rz 是服务器上的 lrzsz 包提供的程序。服务器没装时，
 * 用户在终端敲 sz 只会得到 "command not found"，功能完全不可用。
 *
 * 这里实现一套「无 lrzsz 时的替代通道」：
 *   - 上传（rz）：MySSH 自己弹文件框，走独立 SSH session 的 stdin
 *     把文件灌进 `cat > 目标`（已有 UploadToPane，复用）
 *   - 下载（sz）：MySSH 自己执行 `cat 文件`，把 stdout 写到本地下载目录
 *
 * 对用户无感的关键在于：不管服务器装没装 lrzsz，
 * 用户敲的都是同一个 `sz` / `rz`，由前端在输入层判断走哪条路。
 *
 * 为什么不在服务器端做兼容：
 *   没装 lrzsz 的机器连 sz 命令都没有，唯一能做的是在客户端
 *   截获用户的意图，换成等价的 SSH 操作。这也是 SecureCRT
 *   在没装 lrzsz 的服务器上"看起来能用"的原因 —— 它同样做不到，
 *   只是报错信息更友好。
 */

import (
	"context"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

/*
 * DetectLrzsz 检测服务器是否安装了 lrzsz。
 *
 * 为什么要单独提供一个检测接口：
 *   前端需要在用户敲 sz/rz 的那一刻决定走 ZMODEM 还是降级通道。
 *   如果每次都执行 `which sz` 会有 100~300ms 的延迟，用户能感觉到卡顿。
 *   所以检测结果按窗格缓存，一个会话只查一次。
 *
 * 返回：
 *   installed  true 表示服务器上有可用的 sz（rz 通常同时存在）
 *   detail     诊断信息，失败时给用户看
 */
func (a *App) DetectLrzsz(p map[string]interface{}) (interface{}, error) {
	paneID, _ := p["paneId"].(string)
	if paneID == "" {
		return nil, fmt.Errorf("缺少 paneId")
	}
	if a.manager == nil {
		return nil, fmt.Errorf("窗格管理器未初始化")
	}
	pane := a.manager.Get(paneID)
	if pane == nil {
		return nil, fmt.Errorf("窗格 %s 不存在", paneID)
	}

	/*
	 * 用 command -v 而不是 which：
	 *   - command 是 POSIX shell 内建，所有发行版都有
	 *   - which 在某些精简镜像里不存在
	 *   - command -v 输出路径，找不到时退出码非 0
	 *
	 * 同时检查 sz 和 rz：极少数环境只装了一个（比如只装 sz 用于下载）。
	 */
	cmd := "command -v sz 2>/dev/null; command -v rz 2>/dev/null; true"
	res, err := pane.Exec(context.Background(), cmd, nil)
	if err != nil {
		return nil, fmt.Errorf("检测 lrzsz 失败: %w", err)
	}

	paths := strings.Split(strings.TrimSpace(string(res.Stdout)), "\n")
	hasSz, hasRz := false, false
	var szPath, rzPath string
	for _, line := range paths {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		base := filepath.Base(line)
		switch base {
		case "sz", "lsz":
			hasSz = true
			szPath = line
		case "rz", "lrz":
			hasRz = true
			rzPath = line
		}
	}

	a.diagLog("lrzsz 检测: sz=%v(%s) rz=%v(%s)", hasSz, szPath, hasRz, rzPath)

	return map[string]interface{}{
		"installed": hasSz || hasRz,
		"hasSz":     hasSz,
		"hasRz":     hasRz,
		"szPath":    szPath,
		"rzPath":    rzPath,
	}, nil
}

/*
 * DownloadFileFromPane 用 SSH 通道把远端文件读到本地。
 *
 * 这是 sz 的降级实现：不依赖服务器装 lrzsz，
 * 直接执行 cat 把文件内容取回来。
 *
 * 为什么用 cat 而不是 SFTP：
 *   1. 复用已有的 SSH 连接，不用新开 sftp-server 通道
 *      （很多服务器没开 SFTP 子系统）
 *   2. 和 UploadToPane 的 `cat >` 对称，代码路径一致
 *   3. 服务器只要有 cat 就能用，这是最基础的 POSIX 工具
 *
 * 缺点：
 *   - 大文件会全部读进内存（分块传输需要额外的流式实现）
 *   - 不支持断点续传
 *   这两点对日常下载脚本/日志/配置足够了。
 *
 * 参数：
 *   paneId   目标窗格
 *   path     远端文件路径（相对当前目录或绝对路径都行）
 *   localDir 可选，本地保存目录；空则用系统下载目录
 */
func (a *App) DownloadFileFromPane(p map[string]interface{}) (interface{}, error) {
	paneID, _ := p["paneId"].(string)
	remotePath, _ := p["path"].(string)
	if paneID == "" {
		return nil, fmt.Errorf("缺少 paneId")
	}
	if remotePath == "" {
		return nil, fmt.Errorf("缺少文件路径")
	}
	if a.manager == nil {
		return nil, fmt.Errorf("窗格管理器未初始化")
	}
	pane := a.manager.Get(paneID)
	if pane == nil {
		return nil, fmt.Errorf("窗格 %s 不存在", paneID)
	}

	/*
	 * 先确认文件存在且是普通文件。
	 *
	 * 不直接用 cat：如果路径是目录，cat 会报 "Is a directory" 并且
	 * 退出码非 0，错误信息对用户不友好。提前用 test 检查能给出
	 * 更准确的中文提示。
	 */
	check := fmt.Sprintf(
		"if [ -f %s ]; then echo FILE; elif [ -d %s ]; then echo DIR; elif [ -e %s ]; then echo OTHER; else echo MISSING; fi",
		shellQuote(remotePath), shellQuote(remotePath), shellQuote(remotePath),
	)
	chk, err := pane.Exec(context.Background(), check, nil)
	if err != nil {
		return nil, fmt.Errorf("检查远端文件失败: %w", err)
	}
	switch strings.TrimSpace(string(chk.Stdout)) {
	case "DIR":
		return nil, fmt.Errorf("%s 是目录，暂不支持下载目录", remotePath)
	case "OTHER":
		return nil, fmt.Errorf("%s 不是普通文件", remotePath)
	case "MISSING":
		return nil, fmt.Errorf("%s 不存在", remotePath)
	}

	/*
	 * 用 base64 传输而不是直接 cat 原始字节。
	 *
	 * 原因：SSH exec 的 stdout 是二进制安全的，但前端拿到的是 JSON，
	 * 直接塞原始字节会因为编码问题损坏数据（0x00、非 UTF-8 序列）。
	 * base64 只膨胀 33%，且完全 ASCII 安全。
	 *
	 * 分块用 fold 在服务器端切成 76 字符一行，避免单行过长
	 * 撑爆某些实现的缓冲区。
	 */
	cmd := fmt.Sprintf("base64 %s", shellQuote(remotePath))
	res, err := pane.Exec(context.Background(), cmd, nil)
	if err != nil {
		return nil, fmt.Errorf("读取远端文件失败: %w", err)
	}
	if res.ExitCode != 0 {
		msg := strings.TrimSpace(string(res.Stderr))
		if msg == "" {
			msg = fmt.Sprintf("退出码 %d", res.ExitCode)
		}
		return nil, fmt.Errorf("读取远端文件失败：%s", msg)
	}

	// 解码
	raw, err := base64Decode(strings.TrimSpace(string(res.Stdout)))
	if err != nil {
		return nil, fmt.Errorf("解码失败: %w", err)
	}

	// 决定本地保存路径
	name := filepath.Base(filepath.FromSlash(remotePath))
	if name == "." || name == ".." || name == "/" {
		name = "download.bin"
	}

	var dirs []string
	if d, ok := p["localDir"].(string); ok && d != "" {
		dirs = []string{d}
	} else {
		dirs = downloadCandidates()
	}

	var (
		f       *os.File
		savedTo string
		openErr error
	)
	for _, dir := range dirs {
		candidate := uniquePath(dir, name)
		fh, err := os.Create(candidate)
		if err == nil {
			f = fh
			savedTo = candidate
			break
		}
		if openErr == nil {
			openErr = err
		}
	}
	if f == nil {
		return nil, fmt.Errorf("创建本地文件失败（所有候选目录都不可写）：%v", openErr)
	}

	n, werr := f.Write(raw)
	cerr := f.Close()
	if werr != nil {
		return nil, fmt.Errorf("写入本地文件失败: %w", werr)
	}
	if cerr != nil {
		return nil, fmt.Errorf("关闭本地文件失败: %w", cerr)
	}

	a.diagLog("下载成功: %s -> %s (%d 字节)", remotePath, savedTo, n)

	return map[string]interface{}{
		"ok":    true,
		"path":  savedTo,
		"bytes": n,
		"name":  name,
	}, nil
}

/*
 * ListRemoteFiles 列出一个远端目录的内容，供下载时选择文件。
 *
 * 用 ls -1Ap 而不是 ls -l：
 *   -1 每行一个文件名，方便解析
 *   -A 显示隐藏文件（但不含 . 和 ..）
 *   -p 给目录加 / 后缀，前端据此判断能不能进
 *
 * 这样输出是纯文件名列表，前端处理最简单。
 */
func (a *App) ListRemoteFiles(p map[string]interface{}) (interface{}, error) {
	paneID, _ := p["paneId"].(string)
	dir, _ := p["path"].(string)
	if paneID == "" {
		return nil, fmt.Errorf("缺少 paneId")
	}
	if dir == "" {
		dir = "."
	}
	if a.manager == nil {
		return nil, fmt.Errorf("窗格管理器未初始化")
	}
	pane := a.manager.Get(paneID)
	if pane == nil {
		return nil, fmt.Errorf("窗格 %s 不存在", paneID)
	}

	/*
	 * 先 cd 到目标目录再 pwd，得到的是目标目录的绝对路径。
	 *
	 * 不能直接用裸 pwd：它返回 shell 的当前目录（通常是 ~），
	 * 而不是用户要列的 dir。两者不一致会让前端显示错误的
	 * "当前位置"，往上跳一级时跳到意料之外的地方。
	 *
	 * cd 只在这次 exec session 里生效，不影响用户的交互式 shell。
	 */
	cmd := fmt.Sprintf(
		"cd %s 2>/dev/null || cd .; echo '===PWD==='; pwd; echo '===LS==='; ls -1Ap; echo '===END==='",
		shellQuote(dir),
	)
	res, err := pane.Exec(context.Background(), cmd, nil)
	if err != nil {
		return nil, fmt.Errorf("列目录失败: %w", err)
	}

	text := string(res.Stdout)
	var pwd string
	var entries []map[string]interface{}

	if i := strings.Index(text, "===PWD==="); i >= 0 {
		rest := text[i+len("===PWD==="):]
		if j := strings.Index(rest, "===LS==="); j >= 0 {
			pwd = strings.TrimSpace(rest[:j])
			ls := rest[j+len("===LS==="):]
			if k := strings.Index(ls, "===END==="); k >= 0 {
				ls = ls[:k]
			}
			for _, line := range strings.Split(ls, "\n") {
				line = strings.TrimRight(line, "\r")
				if line == "" {
					continue
				}
				isDir := strings.HasSuffix(line, "/")
				name := strings.TrimSuffix(line, "/")
				entries = append(entries, map[string]interface{}{
					"name":  name,
					"isDir": isDir,
				})
			}
		}
	}

	return map[string]interface{}{
		"pwd":     pwd,
		"entries": entries,
	}, nil
}

/*
 * base64Decode 解码 base64，容忍换行和空白。
 *
 * 服务器的 `base64` 默认每 76 字符换行，
 * 而 Go 的 base64.StdEncoding 不接受换行，必须先清理。
 */
func base64Decode(s string) ([]byte, error) {
	// 去掉所有空白字符（换行、回车、空格、制表符）
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		switch r {
		case '\n', '\r', ' ', '\t':
			continue
		}
		b.WriteRune(r)
	}
	return base64.StdEncoding.DecodeString(b.String())
}
