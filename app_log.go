package main

import (
	"fmt"
	"os"
	"path/filepath"
	"time"

	"myssh-wails/internal/store"
)

/*
 * 前端日志上报。
 *
 * 为什么需要：界面里报错时（比如"终端初始化失败"），windowsgui 模式
 * 没有控制台，DevTools 又不好开，错误信息就丢了。前端捕获到的异常
 * 通过这个方法写到文件里，排查时直接看日志就行。
 *
 * 日志位置：%APPDATA%\MySSH\data\logs\frontend.log
 */

// LogFrontend 接收前端上报的日志/异常，追加写入日志文件。
func (a *App) LogFrontend(p map[string]interface{}) error {
	level, _ := p["level"].(string)
	message, _ := p["message"].(string)
	stack, _ := p["stack"].(string)
	if message == "" {
		return nil
	}
	if level == "" {
		level = "info"
	}

	path := frontendLogPath()
	if path == "" {
		return fmt.Errorf("无法确定日志路径")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}

	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()

	ts := time.Now().Format("2006-01-02 15:04:05.000")
	fmt.Fprintf(f, "[%s] %s: %s\n", ts, level, message)
	if stack != "" {
		fmt.Fprintf(f, "    %s\n", stack)
	}
	return nil
}

func frontendLogPath() string {
	// 优先放到 store 的数据目录，和会话文件同一层
	if dir := store.DataDir(); dir != "" {
		return filepath.Join(dir, "logs", "frontend.log")
	}
	if exe, err := os.Executable(); err == nil {
		return filepath.Join(filepath.Dir(exe), "frontend.log")
	}
	return ""
}

/*
 * GetDebugFlags 把调试开关暴露给前端。
 *
 * 有些自检需要在 Wails 里跑（没有控制台、也没有 DevTools），
 * 用环境变量传最省事：设置 MYSSH_SELFTEST=split 启动，
 * 前端读到后自动执行分屏自检并把结果写进日志。
 */
func (a *App) GetDebugFlags() map[string]string {
	out := map[string]string{}
	if v := os.Getenv("MYSSH_SELFTEST"); v != "" {
		out["selftest"] = v
	}
	return out
}

/*
 * WriteDiag 把诊断信息写到固定文件，绕过 LogFrontend 的所有逻辑。
 *
 * 为什么需要它：
 *   排查过程中发现 LogFrontend 的日志文件有时不生成 ——
 *   可能是路径判断、权限或时序问题。诊断信息必须"一定能看到"，
 *   所以这里直接 os.OpenFile 追加写，不做任何路径推导。
 *
 * 只在设置了环境变量 MYSSH_DIAG 时才真的写：
 *   焦点恢复每次窗口切前台都会走一遍，无条件写会不停往 exe 目录
 *   吐 diag.log（FOCUS-CHILDREN 还是子窗口句柄列表，很长）。
 *   默认静默，排查时 set MYSSH_DIAG=1 再启动。
 *
 * 文件固定在 exe 同目录的 diag.log：
 *   位置确定、不受用户目录权限影响、方便用户直接找到发给我们。
 */
func (a *App) WriteDiag(tag, message string) error {
	if os.Getenv("MYSSH_DIAG") == "" {
		return nil
	}
	dir := ""
	if exe, err := os.Executable(); err == nil {
		dir = filepath.Dir(exe)
	}
	if dir == "" {
		dir = os.TempDir()
	}

	path := filepath.Join(dir, "diag.log")
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()

	fmt.Fprintf(f, "[%s] %s: %s\n", time.Now().Format("15:04:05.000"), tag, message)
	return nil
}
