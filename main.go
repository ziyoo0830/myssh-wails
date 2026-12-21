package main

import (
	"embed"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
)

//go:embed all:frontend/dist
var assets embed.FS

/*
 * webviewDataDir 返回 WebView2 的用户数据目录。
 *
 * 优先用 %APPDATA%\MySSH\WebView2（和 sessions.json 同一个根，
 * 用户备份时能一起带走）。创建失败就退回 exe 同级目录，
 * 再失败让 Wails 用默认值（总比完全不启动好）。
 */
func webviewDataDir() string {
	candidates := make([]string, 0, 3)

	if base, err := os.UserConfigDir(); err == nil {
		candidates = append(candidates, filepath.Join(base, "MySSH", "WebView2"))
	}
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Join(filepath.Dir(exe), "WebView2Data"))
	}
	if tmp := os.TempDir(); tmp != "" {
		candidates = append(candidates, filepath.Join(tmp, "MySSH-WebView2"))
	}

	for _, dir := range candidates {
		if err := os.MkdirAll(dir, 0o755); err == nil {
			return dir
		}
	}
	return "" // 全部失败：交给 Wails 用系统默认
}

func main() {
	app := NewApp()

	err := wails.Run(&options.App{
		Title:  "MySSH",
		Width:  1280,
		Height: 800,
		MinWidth:  900,
		MinHeight: 600,
		AssetServer: &assetserver.Options{
			Assets: assets,
		},
		BackgroundColour: &options.RGBA{R: 27, G: 30, B: 36, A: 1},
		OnStartup:        app.startup,
		OnShutdown:       app.shutdown,
		OnBeforeClose:    app.beforeClose,
		Bind: []interface{}{
			app,
		},
		Windows: &windows.Options{
			WebviewIsTransparent:              false,
			WindowIsTranslucent:               false,
			DisableWindowIcon:                 false,
			DisableFramelessWindowDecorations: false,
			/*
			 * WebView2 需要写用户数据目录（缓存、localStorage 等）。
			 * 默认走 %LOCALAPPDATA%，但在某些受限环境（沙箱、
			 * 无写权限的账户）会失败导致窗口只显示 "Error"。
			 *
			 * 这里显式指向应用数据目录，既避免权限问题，
			 * 也让 WebView2 的缓存不污染系统目录。
			 */
			WebviewUserDataPath:               webviewDataDir(),
			WebviewBrowserPath:                "",
			Theme:                             windows.SystemDefault,
			/*
			 * GPU 加速默认开着。终端应用其实不需要 GPU 合成，
			 * 关掉能省一个 gpu-process（实测约 75 MB）。
			 *
			 * 用环境变量 MYSSH_NO_GPU=1 关闭，和 Electron 版
			 * 的开关名字保持一致，方便两个版本对照。
			 */
			WebviewGpuIsDisabled: os.Getenv("MYSSH_NO_GPU") == "1",
		},
	})

	if err != nil {
		fmt.Printf("启动失败: %v\n", err)
		// windowsgui 模式没有控制台，同时写一份日志方便排查
		writeStartupError(err)
	}
}

/*
 * writeStartupError 把启动失败原因写到文件。
 *
 * 用 -H windowsgui 编译时 stdout 会被丢弃，用户只能看到
 * 一个 "Error" 窗口。写文件至少能知道失败原因。
 */
func writeStartupError(err error) {
	dirs := make([]string, 0, 2)
	if exe, e := os.Executable(); e == nil {
		dirs = append(dirs, filepath.Dir(exe))
	}
	if base, e := os.UserConfigDir(); e == nil {
		dirs = append(dirs, filepath.Join(base, "MySSH"))
	}

	content := fmt.Sprintf("MySSH 启动失败\n时间: %s\n错误: %v\n数据目录: %s\n",
		time.Now().Format("2006-01-02 15:04:05"), err, webviewDataDir())

	for _, dir := range dirs {
		if e := os.MkdirAll(dir, 0o755); e != nil {
			continue
		}
		if e := os.WriteFile(filepath.Join(dir, "startup-error.log"), []byte(content), 0o644); e == nil {
			return
		}
	}
}
