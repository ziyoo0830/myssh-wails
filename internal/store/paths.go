package store

// paths.go —— 数据目录与文件路径管理
//
// 和 Electron 版的路径保持一致，保证两个版本共用同一份数据：
//   - Electron 在 desktop-electron/main.js 里设置
//     process.env.MYSSH_DATA_DIR = path.join(app.getPath('userData'), 'data')，
//     在 Windows 上就是 %APPDATA%\MySSH\data。
//   - Go 这边默认也用同一个目录；用户显式设置了 MYSSH_DATA_DIR 时以它为准，
//     这样开发调试可以指向临时目录，也不会污染正式数据。
//
// 读取顺序（找到第一个含 sessions.json 的目录就用它）：
//   1. 环境变量 MYSSH_DATA_DIR
//   2. %APPDATA%\MySSH\data                       ← 当前正式位置（与 Electron 共用）
//   3. %APPDATA%\myssh-wails\data                 ← 早期 Wails 版 userData
//   4. 可执行文件同级的 data\                     ← 更早的绿色版/安装目录版
//   5. %APPDATA%\myssh\data                       ← 更早的 Electron 产品名
//   6. %APPDATA%\MySSH-Wails\data                 ← Wails 产品名（wails.json productName）
// 都找不到时使用第 2 项（不存在就新建），保证和 Electron 版一定共用一个目录。

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

const (
	// AppDirName 是 %APPDATA% 下的应用目录名（与 Electron 的 app.getPath('userData') 一致）。
	AppDirName = "MySSH"
	// DataDirEnv 允许外部覆盖数据目录，与 server/store.js 的 MYSSH_DATA_DIR 同名同语义。
	DataDirEnv = "MYSSH_DATA_DIR"

	// SessionsFile 保存会话与文件夹树。
	SessionsFile = "sessions.json"
	// SettingsFile 保存应用设置。
	SettingsFile = "settings.json"
	// KnownHostsFile 保存主机指纹（SSH known_hosts）。
	KnownHostsFile = "known_hosts.json"
	// LogDir 保存会话日志，与 Electron 版一致。
	LogDir = "logs"
)

var (
	pathsMu       sync.RWMutex
	overrideDir   string // SetDataDir 设定的目录；空表示按规则自动探测
	resolvedDir   string // 缓存：上一次解析出的目录
	resolvedValid bool
)

// SetDataDir 显式指定数据目录（测试或多实例场景用）。传空字符串恢复自动探测。
func SetDataDir(dir string) {
	pathsMu.Lock()
	defer pathsMu.Unlock()
	overrideDir = strings.TrimSpace(dir)
	resolvedValid = false
}

// DataDir 返回实际使用的数据目录。
// 注意：如果目录还不存在，本函数只做“选哪个目录”的判断，不会创建它；
// 需要落盘时由 EnsureDataDirs / WriteJSONAtomic 负责创建。
func DataDir() string {
	pathsMu.RLock()
	if resolvedValid {
		dir := resolvedDir
		pathsMu.RUnlock()
		return dir
	}
	pathsMu.RUnlock()

	pathsMu.Lock()
	defer pathsMu.Unlock()
	if !resolvedValid {
		resolvedDir = resolveDataDir()
		resolvedValid = true
	}
	return resolvedDir
}

// resolveDataDir 按优先级挑选数据目录（调用方需持有写锁）。
func resolveDataDir() string {
	// 0. SetDataDir 显式指定的目录最优先：一旦设置就只用它，不再自动探测。
	if dir := strings.TrimSpace(overrideDir); dir != "" {
		if abs, err := filepath.Abs(dir); err == nil {
			return abs
		}
		return filepath.Clean(dir)
	}

	// 1. 环境变量优先，和 Node 版行为一致：MYSSH_DATA_DIR 一旦设置就直接用。
	if env := strings.TrimSpace(os.Getenv(DataDirEnv)); env != "" {
		if abs, err := filepath.Abs(env); err == nil {
			return abs
		}
		return filepath.Clean(env)
	}

	candidates := legacyDataDirs()
	// 2. 只要某个候选目录里已经有 sessions.json，就认为那是用户的数据目录。
	for _, dir := range candidates {
		if dir == "" {
			continue
		}
		if isFile(filepath.Join(dir, SessionsFile)) {
			return dir
		}
	}
	// 3. 都不存在：使用首选目录（必要时会被创建）。
	if len(candidates) > 0 && candidates[0] != "" {
		return candidates[0]
	}
	// 4. 极端情况（取不到 APPDATA）：退到当前工作目录下的 data。
	if wd, err := os.Getwd(); err == nil {
		return filepath.Join(wd, "data")
	}
	return "data"
}

// legacyDataDirs 返回候选数据目录列表，第一个是首选（与 Electron 版共用的正式位置）。
func legacyDataDirs() []string {
	appData := appDataDir()
	var dirs []string
	if appData != "" {
		dirs = append(dirs,
			// 正式位置：%APPDATA%\MySSH\data
			filepath.Join(appData, AppDirName, "data"),
			// 早期 Wails 版：%APPDATA%\myssh-wails\data
			filepath.Join(appData, "myssh-wails", "data"),
		)
	}
	// 绿色版：<exe 所在目录>\data（对应 store.js 里的 ROOT_DIR/data）
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		dirs = append(dirs, filepath.Join(exeDir, "data"))
		// macOS .app 包内：<app>/Contents/MacOS/<bin> → <app>/Contents/Resources/data
		if runtime.GOOS == "darwin" {
			dirs = append(dirs, filepath.Join(exeDir, "..", "Resources", "data"))
		}
	}
	if appData != "" {
		dirs = append(dirs,
			// 更早的 Electron 产品名
			filepath.Join(appData, "myssh", "data"),
			// Wails 产品名（wails.json 的 productName）
			filepath.Join(appData, "MySSH-Wails", "data"),
		)
	}
	return dirs
}

// appDataDir 返回 %APPDATA% 的等价路径（跨平台）。
func appDataDir() string {
	switch runtime.GOOS {
	case "windows":
		if dir := strings.TrimSpace(os.Getenv("APPDATA")); dir != "" {
			return dir
		}
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, "AppData", "Roaming")
		}
	case "darwin":
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, "Library", "Application Support")
		}
	default:
		if dir := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); dir != "" {
			return dir
		}
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, ".config")
		}
	}
	return ""
}

// SessionsPath 返回 sessions.json 的完整路径。
func SessionsPath() string { return filepath.Join(DataDir(), SessionsFile) }

// SettingsPath 返回 settings.json 的完整路径。
func SettingsPath() string { return filepath.Join(DataDir(), SettingsFile) }

// KnownHostsPath 返回 known_hosts.json 的完整路径。
func KnownHostsPath() string { return filepath.Join(DataDir(), KnownHostsFile) }

// LogsPath 返回日志目录。
func LogsPath() string { return filepath.Join(DataDir(), LogDir) }

// EnsureDataDirs 创建数据目录和日志目录（幂等），对应 store.js 的 ensureDataDirs()。
func EnsureDataDirs() error {
	dir := DataDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	return os.MkdirAll(filepath.Join(dir, LogDir), 0o755)
}

// isFile 判断路径是否是已存在的普通文件。
func isFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}
