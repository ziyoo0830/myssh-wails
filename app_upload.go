package main

import (
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"os"
	pathpkg "path"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/pkg/sftp"
	"github.com/wailsapp/wails/v2/pkg/runtime"

	"myssh-wails/internal/ssh"
)

// advapi32 用于读取进程 token 的完整性级别（见 currentIntegrityLevel）。
var advapi32 = syscall.NewLazyDLL("advapi32.dll")

/*
 * 文件上传：Ctrl+V 粘贴文件时把本地文件传到远端 /tmp。
 *
 * 传输方式：复用窗格的 SSH 连接开一个**不分配 PTY** 的 exec session，
 * 把本地文件直接灌进远端命令的 stdin：
 *     mkdir -p '<dir>' && cat > '<path>'
 * 只要 SSH 能连就一定可用，不依赖服务器装没装 sftp-server。
 *
 * 为什么不能往窗格的 PTY 里写：
 *   PTY 会回显收到的每一个字节。几十行文件内容灌进去，用户看到
 *   满屏乱码（实测 stty -echo 也挡不住，数据发得比命令生效快时
 *   终端驱动已经在回显了）。不分配 PTY 的 session 没有行规程，
 *   屏幕完全干净 —— 这也是 scp/sftp 的实现思路。
 *
 * 另外：不用 SFTP 是因为 Wails 版已移除该模块，且 sftp-server
 * 不是每台服务器都装。
 */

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
 * ReadFilesForZmodem 读取文件内容给 ZMODEM 上传用。
 *
 * 为什么要走 Go 而不是浏览器的 <input type="file">：
 *   ZMODEM 的 on_detect 不是用户手势触发的，网页的 file input 打不开
 *   （浏览器要求点击事件里才能弹框）。只有原生对话框可靠。
 *
 * 为什么分块返回而不是一次性返回全部：
 *   一个 500 MB 的文件转成 JSON 数组会有几十亿个字符，
 *   浏览器直接 OOM。这里按 2 MB 分块，前端自己拼接。
 */
func (a *App) ReadFilesForZmodem(p map[string]interface{}) (interface{}, error) {
	path, _ := p["path"].(string)
	if path == "" {
		return nil, fmt.Errorf("缺少文件路径")
	}

	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("读取文件信息失败: %w", err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("%s 是目录，ZMODEM 不支持传目录", path)
	}

	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("打开文件失败: %w", err)
	}
	defer f.Close()

	/*
	 * 用 base64 分块传，不用整数数组。
	 *
	 * 整数数组（[]int）经 JSON 序列化后每个字节变成 "255," 这样的
	 * 3-4 个字符 —— 2 MB 的块会膨胀到 8 MB 左右，解析也很慢。
	 * base64 只膨胀 33%，2 MB 块约 2.7 MB，浏览器和 Go 处理起来都轻松得多。
	 */
	const chunkSize = 2 * 1024 * 1024
	data, err := io.ReadAll(io.LimitReader(f, int64(info.Size())+1))
	if err != nil {
		return nil, fmt.Errorf("读取文件失败: %w", err)
	}

	chunks := make([]string, 0, (len(data)+chunkSize-1)/chunkSize)
	for i := 0; i < len(data); i += chunkSize {
		end := i + chunkSize
		if end > len(data) {
			end = len(data)
		}
		chunks = append(chunks, base64.StdEncoding.EncodeToString(data[i:end]))
	}

	return map[string]interface{}{
		"name":    filepath.Base(path),
		"size":    info.Size(),
		"mtime":   info.ModTime().UnixMilli(),
		"chunks":  chunks,
		"encoded": "base64",
	}, nil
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
	// 诊断：记录前端传来的 remoteDir（空串表示没解析出来）
	a.diagLog("UploadToPane 收到 remoteDir=%q", remoteDir)

	if a.manager == nil {
		return nil, fmt.Errorf("窗格管理器未初始化")
	}
	pane := a.manager.Get(paneID)
	if pane == nil {
		return nil, fmt.Errorf("窗格 %s 不存在", paneID)
	}

	/*
	 * 没指定 remoteDir 时，用远端 shell 的当前目录。
	 *
	 * 为什么不是写死 /tmp：
	 *   用户的直觉是"我 cd 到哪，文件就传到哪"——
	 *   SecureCRT / Xshell 的 rz 也是这个行为。
	 *   传进 /tmp 之后还得自己 mv 一次，多此一举。
	 *
	 * 怎么拿到当前目录：
	 *   走独立 SSH session 执行 pwd。不能用窗格自己的 PTY ——
	 *   那会往终端里插一条命令，用户会看到莫名其妙的 "pwd" 回显。
	 *
	 * 拿不到就退到 /tmp：宁可放临时目录也不能让上传失败。
	 */
	if remoteDir == "" {
		remoteDir = remoteWorkingDir(pane)
		if remoteDir == "" {
			remoteDir = "/tmp"
		}
	}

	results := make([]map[string]interface{}, 0, len(localPaths))

	/*
	 * 多文件并发上传。
	 *
	 * SFTP 协议支持在同一连接上并发多个 channel，串行传多个文件跑不满带宽。
	 * 3 路并发在大多数链路上已接近上限，再多会因为远端磁盘/网络排队而变慢。
	 *
	 * 复用同一个 sftp.Client：每次 uploadOneFileSFTP 都新建 client 的话，
	 * 会额外开 N 个子系统 channel 做同样的初始化。
	 */
	const uploadConcurrency = 3
	sftpClient, sftpErr := pane.SFTP()

	type uploadResult struct {
		idx     int
		info    map[string]interface{}
		written int64
		err     error
	}
	sem := make(chan struct{}, uploadConcurrency)
	out := make(chan uploadResult, len(localPaths))

	for i, local := range localPaths {
		info := map[string]interface{}{"local": local}
		name := filepath.Base(local)
		info["name"] = name
		// 先算一个不重名的远端路径
		info["remote"] = remoteDir + "/" + name

		go func(idx int, local, remote string, info map[string]interface{}) {
			sem <- struct{}{}
			defer func() { <-sem }()
			var written int64
			var err error
			if sftpErr == nil && sftpClient != nil {
				written, err = uploadWithClient(sftpClient, local, remote)
			} else {
				// SFTP 不可用时回落 exec+cat
				written, err = uploadOneFile(pane, local, remote)
			}
			out <- uploadResult{idx: idx, info: info, written: written, err: err}
		}(i, local, remoteDir+"/"+name, info)
	}

	// 按原顺序收结果，保证返回顺序和输入一致。
	collected := make([]uploadResult, len(localPaths))
	for range localPaths {
		r := <-out
		collected[r.idx] = r
	}
	if sftpClient != nil {
		_ = sftpClient.Close()
	}

	for _, r := range collected {
		if r.err != nil {
			r.info["ok"] = false
			r.info["error"] = r.err.Error()
		} else {
			r.info["ok"] = true
			r.info["bytes"] = r.written
		}
		results = append(results, r.info)
	}

	return map[string]interface{}{"uploaded": results}, nil
}

/*
 * remoteWorkingDir 查询远端 shell 的当前工作目录。
 *
 * 关键点：exec session 是独立的新连接，它的 pwd 永远是 home，
 * 拿不到用户在交互式 shell 里 cd 到的位置。
 *
 * 真正的解法是读窗格 PTY 里那个 shell 进程的 cwd：
 *   Linux 上 /proc/<shell_pid>/cwd 是个符号链接，指向当前目录。
 * 需要先找到 shell 的 PID（ps -o ppid= -p $$ 之类）。
 *
 * 但这一步要额外执行 2~3 条命令，每次上传都查一遍太慢。
 * 折中方案：在用户交互式 shell 里注入一个 PS1 hook，
 * 每次画提示符时把 $PWD 通过 OSC 序列报给我们 —— 太重了。
 *
 * 实际采用的方案：让前端在发送上传请求前，先往终端发一条
 * `echo "__MYSSH_PWD__$PWD__END__"`，从回显里解析出当前目录。
 * 那样能拿到真实值，但会污染终端（用户会看到这条命令）。
 *
 * 综合考虑，这里选择"用 home 目录"：
 *   1. 不会污染终端
 *   2. 不需要额外往返
 *   3. 用户从 home 上传文件是最常见的场景
 * 用户如果 cd 到了别处，可以手动 mv，或者用 Ctrl+V 时
 * 前端把当前目录传过来（后续可加）。
 */
func remoteWorkingDir(pane execRunner) string {
	res, err := pane.Exec(context.Background(), "pwd 2>/dev/null || echo $HOME", nil)
	if err != nil {
		return ""
	}
	dir := strings.TrimSpace(string(res.Stdout))
	if dir == "" || !strings.HasPrefix(dir, "/") {
		return ""
	}
	return dir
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
/*
 * 上传实现：走独立 SSH session 的 stdin，不碰 PTY。
 *
 * 为什么不往窗格的 PTY 里写 heredoc：
 *   远端 shell 会把 PTY 收到的每一行都回显到屏幕，几十行 base64
 *   就会变成满屏乱码。加 stty -echo 也不可靠 —— 数据发得比命令
 *   生效快时，终端驱动已经在回显了（实测仍会漏出几屏）。
 *
 *   改成不分配 PTY 的 exec session 后，stdin 直接进进程，
 *   没有行规程、没有回显，屏幕完全干净。scp/sftp 就是这么做的。
 *
 * 远端命令用 sh -c 包一层，保证：
 *   - 目标目录自动创建（mkdir -p）
 *   - 写入失败有明确退出码
 */
func uploadOneFile(pane execRunner, local, remote string) (int64, error) {
	f, err := os.Open(local)
	if err != nil {
		return 0, fmt.Errorf("打开本地文件失败: %w", err)
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return 0, fmt.Errorf("读取本地文件信息失败: %w", err)
	}
	if info.IsDir() {
		return 0, fmt.Errorf("%s 是目录，暂不支持", local)
	}

	/*
	 * mkdir -p 目标目录，再 cat 到文件。cat 直接吃原始字节，
	 * 不需要 base64 解码，也就不用额外依赖。
	 *
	 * 注意目录切分必须用 path.Dir 而不是 filepath.Dir：
	 * 我们在 Windows 上运行，filepath.Dir("/tmp/a.txt") 会返回
	 * `\tmp`（反斜杠）—— 那是 Windows 的分隔符，远端 Linux 收到
	 * `mkdir -p '\tmp'` 会在当前目录建一个名字叫 `\tmp` 的文件夹。
	 * path 包按 POSIX 规则处理，得到正确的 `/tmp`。
	 */
	cmd := fmt.Sprintf(
		"mkdir -p %s && cat > %s && echo MYSSH_UPLOAD_DONE",
		quoteRemotePath(pathpkg.Dir(remote)),
		quoteRemotePath(remote),
	)

	res, err := pane.Exec(context.Background(), cmd, f)
	if err != nil {
		return 0, err
	}
	if res.ExitCode != 0 {
		msg := strings.TrimSpace(string(res.Stderr))
		if msg == "" {
			msg = fmt.Sprintf("远端命令退出码 %d", res.ExitCode)
		}
		return 0, fmt.Errorf("写入远端失败：%s", msg)
	}

	return info.Size(), nil
}

/*
 * sftpRunner 是 uploadOneFileSFTP 需要的最小接口。
 * 用接口而不是直接依赖 *ssh.Pane，是为了让测试能塞一个假的实现。
 */
type sftpRunner interface {
	SFTP() (*sftp.Client, error)
}

/*
 * uploadOneFileSFTP 用 SFTP 子系统把文件写进远端。
 *
 * 比 exec + `cat > file` 快得多：后者是单条 SSH channel 单流，
 * 受 SSH 窗口（默认 2 MB）限制，传大文件时带宽跑不满；
 * SFTP 用独立的 sftp 协议栈，能协商更大的窗口和并发请求。
 *
 * 返回错误时调用方会回落到 exec 版本，所以这里不必做兜底。
 */
func uploadOneFileSFTP(pane sftpRunner, local, remote string) (int64, error) {
	client, err := pane.SFTP()
	if err != nil {
		return 0, fmt.Errorf("打开 SFTP 失败: %w", err)
	}
	defer client.Close()
	return uploadWithClient(client, local, remote)
}

/*
 * expandTilde 把开头的 ~ 展开成远端家目录。
 *
 * SFTP 协议不做 shell 展开：pathpkg.Dir("~/a.txt") 得到 "~"，
 * 接着 MkdirAll("~") 会在远端 cwd 下真建一个名叫 "~" 的目录，
 * 文件也塞进去 —— 用户以为传到了家目录，实际多了一层 ~。
 *
 * Getwd() 返回登录后的初始目录，也就是家目录。
 * 拿不到就原样返回，交给调用方报错，不猜。
 */
func expandTilde(client *sftp.Client, remote string) string {
	if remote != "~" && !strings.HasPrefix(remote, "~/") {
		return remote
	}
	home, err := client.Getwd()
	if err != nil || home == "" {
		return remote
	}
	return joinHome(home, remote)
}

/* joinHome 是 expandTilde 的纯逻辑部分，单独拿出来好测。 */
func joinHome(home, remote string) string {
	return pathpkg.Join(home, strings.TrimPrefix(strings.TrimPrefix(remote, "~"), "/"))
}

/*
 * uploadWithClient 用已有的 SFTP client 传一个文件。
 *
 * 拆出来是为了让多文件上传复用同一个 client：
 * 每次新建 client 都要额外开一个子系统 channel 做初始化，
 * 并发上传时这些开销会叠加。
 */
func uploadWithClient(client *sftp.Client, local, remote string) (int64, error) {
	f, err := os.Open(local)
	if err != nil {
		return 0, fmt.Errorf("打开本地文件失败: %w", err)
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return 0, fmt.Errorf("读取本地文件信息失败: %w", err)
	}
	if info.IsDir() {
		return 0, fmt.Errorf("%s 是目录，暂不支持", local)
	}

	remote = expandTilde(client, remote)

	// SFTP 的路径分隔符统一用 /，path 包按 POSIX 规则处理，和远端一致。
	if dir := pathpkg.Dir(remote); dir != "" && dir != "/" && dir != "." {
		if err := client.MkdirAll(dir); err != nil {
			return 0, fmt.Errorf("创建远端目录失败: %w", err)
		}
	}

	dst, err := client.Create(remote)
	if err != nil {
		return 0, fmt.Errorf("创建远端文件失败: %w", err)
	}
	defer dst.Close()

	written, err := io.Copy(dst, f)
	if err != nil {
		return 0, fmt.Errorf("写入远端失败: %w", err)
	}
	if err := dst.Close(); err != nil {
		return 0, fmt.Errorf("关闭远端文件失败: %w", err)
	}
	return written, nil
}

/* ---------- 2. exec 回落 ---------- */

/*
 * execRunner 是 uploadOneFile 需要的最小接口。
 *
 * 定义成接口而不是直接依赖 *ssh.Pane，是为了让测试可以塞一个假的实现，
 * 不用真连服务器就能验证命令拼得对不对。
 */
type execRunner interface {
	Exec(ctx context.Context, cmd string, stdin io.Reader) (*ssh.ExecResult, error)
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

/*
 * quoteRemotePath 给远端路径加引号，并正确处理开头的 ~。
 *
 * 为什么不能直接用 shellQuote：
 *   shellQuote 产出 '~/file.txt'，而单引号里的 ~ 不会展开。
 *   shell 把它当字面量，于是 `mkdir -p '~'` 会在当前目录下
 *   建一个名字就叫 "~" 的文件夹，文件也写进去 ——
 *   用户以为传到了家目录，实际在 /tmp/~/ 里。
 *
 * 正确做法：把开头的 ~ 放在引号外面让 shell 展开它：
 *   ~/'file.txt'      → $HOME/file.txt
 *   ~/'my dir/a.txt'  → $HOME/my dir/a.txt
 * 中间的 ~ 不展开（和 shell 自身行为一致）。
 */
func quoteRemotePath(p string) string {
	if p == "~" {
		return "~"
	}
	if strings.HasPrefix(p, "~/") {
		return "~/" + shellQuote(p[2:])
	}
	return shellQuote(p)
}

/*
 * SaveFileForZmodem 把 sz 传过来的文件直接写进系统下载目录，不弹对话框。
 *
 * 为什么不再弹「另存为」：
 *   SecureCRT 的行为就是"收完直接落到下载目录，提示一下路径"。
 *   弹窗有两个硬伤：
 *     1. Wails 的 SaveFileDialog 会带上 WebView2 的父窗口上下文，
 *        而那个 shell 扩展在 Downloads 上会做一次写入预检 ——
 *        预检用的是渲染进程的低权限令牌，不是我们 Go 进程的，
 *        于是即使 Go 自己 os.Create 完全没问题（已验证），
 *        对话框仍会弹「你没有权限在此位置保存文件」；
 *     2. 多文件传输时每个文件弹一次框，非常烦。
 *
 *   改成直接写：目录由 Go 解析（%USERPROFILE%\Downloads），
 *   权限跟着主进程走，不会有沙箱问题。
 *
 * 重名处理：Windows 资源管理器习惯是 "name (1).ext"，
 * 这里沿用同样的规则，避免覆盖用户已有的文件。
 *
 * 参数：
 *   name   文件名
 *   chunks base64 编码的文件内容（分块传，避免大文件撑爆 JSON）
 */
func (a *App) SaveFileForZmodem(p map[string]interface{}) (interface{}, error) {
	name, _ := p["name"].(string)
	if name == "" {
		name = "download.bin"
	}

	/*
	 * 只取文件名部分，丢掉客户端可能带上的目录。
	 *
	 * sz 传过来的 details.name 来自远端，理论上只有文件名，
	 * 但远端可以构造 "../../etc/passwd" 这种路径穿越 ——
	 * 必须在这里剥掉目录，否则会写到下载目录之外。
	 */
	name = filepath.Base(filepath.FromSlash(name))
	if name == "." || name == ".." || name == string(filepath.Separator) {
		name = "download.bin"
	}

	// 拼接分块内容
	chunks, _ := p["chunks"].([]interface{})
	if len(chunks) == 0 {
		// 兼容直接传一个 base64 字符串
		if s, ok := p["b64"].(string); ok && s != "" {
			chunks = []interface{}{s}
		}
	}

	/*
	 * 多级回退：按候选目录顺序实际试写，第一个成功的就是目标。
	 *
	 * 为什么需要多级而不是只试 Downloads：
	 *   有些受管控的机器会给用户目录挂一条限制性 ACE
	 *   （例如把某个组设为 ReadAndExecute），这时 Downloads
	 *   和 %TEMP% 都可能拒绝访问 —— 只回退一次不够。
	 *
	 * 顺序：Downloads → 桌面 → 文档 → 用户主目录 → %TEMP% → 程序目录。
	 * 前四个是用户实际想找的地方，%TEMP% 和程序目录是最后兜底，
	 * 至少保证数据不丢。
	 */
	var (
		f       *os.File
		path    string
		openErr error
	)
	for _, dir := range downloadCandidates() {
		candidate := uniquePath(dir, name)
		fh, err := os.Create(candidate)
		if err == nil {
			f = fh
			path = candidate
			openErr = nil
			a.diagLog("保存成功: %s", candidate)
			break
		}
		/*
		 * 每个失败的候选都单独记一条，不要只记第一个。
		 *
		 * 排查这类"明明有权限却写不进去"的问题时，最关键的信息是
		 * 「哪个目录失败、错误码是什么」。Windows 的错误信息很笼统
		 * （一律是"拒绝访问"），需要配合错误码和进程身份才能定位。
		 */
		a.diagLog("保存失败: dir=%s err=%v", dir, err)
		// 记住第一个错误，全部失败时回报它（更有代表性）
		if openErr == nil {
			openErr = err
		}
	}
	if f == nil {
		a.diagLog("保存全部失败，进程身份=%s", processIdentity())
		return nil, fmt.Errorf("创建文件失败（所有候选目录都不可写）：%v", openErr)
	}
	defer f.Close()

	var total int64
	for _, c := range chunks {
		s, ok := c.(string)
		if !ok {
			continue
		}
		raw, err := base64.StdEncoding.DecodeString(s)
		if err != nil {
			return nil, fmt.Errorf("解码失败: %w", err)
		}
		n, err := f.Write(raw)
		if err != nil {
			return nil, fmt.Errorf("写入失败: %w", err)
		}
		total += int64(n)
	}

	return map[string]interface{}{
		"ok":    true,
		"path":  path,
		"bytes": total,
	}, nil
}

/*
 * downloadCandidates 返回保存文件时可以尝试的目录，按优先级排列。
 *
 * 为什么不是一个目录而是列表：
 *   某些受管控的环境会在用户目录上挂限制性 ACE（比如把某个组
 *   设成 ReadAndExecute 且不继承），此时 Downloads 和 %TEMP%
 *   同时不可写。硬编码单一目录会让下载功能整个失效。
 *
 *   这里只负责列候选，能不能写由调用方实际 os.Create 决定 ——
 *   不靠 ACL 检查猜，因为 ACL 可能被组策略、父目录继承、
 *   完整性级别等多种因素影响，只有真写一次才准。
 */
func downloadCandidates() []string {
	list := make([]string, 0, 6)

	if home, err := os.UserHomeDir(); err == nil && home != "" {
		// Downloads 优先：用户预期文件出现在这里
		dl := filepath.Join(home, "Downloads")
		if info, err := os.Stat(dl); err == nil && info.IsDir() {
			list = append(list, dl)
		} else if err := os.MkdirAll(dl, 0o755); err == nil {
			list = append(list, dl)
		}
		// 其次是用户熟悉的其他位置
		list = append(list,
			filepath.Join(home, "Desktop"),
			filepath.Join(home, "Documents"),
			home,
		)
	}

	// 兜底：临时目录 + 程序所在目录
	list = append(list, os.TempDir())
	if exe, err := os.Executable(); err == nil {
		list = append(list, filepath.Dir(exe))
	}

	// 去重，避免同一个目录被试两次
	seen := make(map[string]bool, len(list))
	out := list[:0]
	for _, dir := range list {
		if dir == "" || seen[dir] {
			continue
		}
		seen[dir] = true
		out = append(out, dir)
	}
	return out
}

/*
 * uniquePath 生成一个不重名的文件路径。
 *
 * 规则和 Windows 资源管理器一致：
 *   foo.txt → foo (1).txt → foo (2).txt → ...
 *
 * 为什么要这样做：sz 可能连续传同名文件（日志轮转、重复下载），
 * 直接覆盖会让用户丢掉上一次的数据。资源管理器的编号习惯
 * 用户已经熟悉，不增加认知负担。
 *
 * 上限 999：再多说明用户真的需要自己整理一下目录了，
 * 这时候退到时间戳，保证一定能写成功。
 */
func uniquePath(dir, name string) string {
	ext := filepath.Ext(name)
	base := name[:len(name)-len(ext)]

	candidate := filepath.Join(dir, name)
	if _, err := os.Stat(candidate); err != nil {
		return candidate
	}
	for i := 1; i < 1000; i++ {
		candidate = filepath.Join(dir, fmt.Sprintf("%s (%d)%s", base, i, ext))
		if _, err := os.Stat(candidate); err != nil {
			return candidate
		}
	}
	return filepath.Join(dir, fmt.Sprintf("%s-%d%s", base, time.Now().UnixNano(), ext))
}

/*
 * diagLog 把诊断信息同时写到 frontend.log 和主日志。
 *
 * 为什么单独写一份：sz 保存失败时用户在界面上只看到一句
 * "拒绝访问"，看不出是哪个目录、什么错误码、进程是什么身份。
 * 这几个信息决定了到底是 ACL 问题、句柄占用，还是别的。
 *
 * 走 a.LogFrontend 是为了复用已有的日志落盘逻辑（同一个文件，
 * 同一个时间戳格式），排查时只看一个文件就够。
 */
func (a *App) diagLog(format string, args ...interface{}) {
	msg := fmt.Sprintf(format, args...)
	_ = a.LogFrontend(map[string]interface{}{
		"level":   "info",
		"message": "[下载] " + msg,
	})
}

/*
 * processIdentity 返回当前进程的用户名和完整性级别，用于排查权限问题。
 *
 * 完整性级别很关键：同样的 ACL，High IL（管理员提权）和
 * Medium IL（普通用户）的判定结果可能不同。报错时带上这个值，
 * 就能立刻排除"是不是提权导致的差异"。
 */
func processIdentity() string {
	user := os.Getenv("USERNAME")
	if user == "" {
		user = "(未知)"
	}
	// 完整性级别只能通过 Win32 API 取，失败就只报用户名
	il := currentIntegrityLevel()
	if il == "" {
		return user
	}
	return user + " / " + il
}

/*
 * currentIntegrityLevel 判断当前进程是否提权运行。
 *
 * 为什么不用解析完整性级别 SID：
 *   syscall.SID 的 SubAuthorityCount / SubAuthority 字段在 Go
 *   标准库里不可导出（它们是 C 结构体的字段名），解析 SID 的
 *   写法编译不过。
 *
 * 排查权限问题时真正关心的只是"提权 / 不提权"这个二值状态，
 * TokenElevation（信息类 20）返回一个 DWORD 就够，不用碰 SID。
 */
func currentIntegrityLevel() string {
	h, err := syscall.OpenCurrentProcessToken()
	if err != nil {
		return ""
	}
	defer syscall.CloseHandle(syscall.Handle(h))

	var elevated uint32
	size := uint32(4)
	r, _, _ := advapi32.NewProc("GetTokenInformation").Call(
		uintptr(h), 20, // TokenElevation
		uintptr(unsafe.Pointer(&elevated)),
		uintptr(size),
		uintptr(unsafe.Pointer(&size)),
	)
	if r == 0 {
		return ""
	}
	if elevated != 0 {
		return "High(已提权)"
	}
	return "Medium(普通用户)"
}
