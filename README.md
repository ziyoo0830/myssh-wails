# MySSH (Wails + Go 版)

用 **Go + Wails** 重写的 MySSH，目标是替代 Electron 版，把内存从 360 MB 降到 100 MB 以下。

## 为什么重写

Electron 版的实测拆解：

| 部分 | 大小 | 说明 |
|---|---|---|
| Chromium 框架 | **275 MB** | 纯开销，跟功能无关 |
| 终端真实需求 | 45 MB | xterm 缓冲 + 业务代码 |
| **总计** | **360.7 MB** | |

Wails 用系统自带的 WebView2，不打包浏览器，理论上能省掉那 275 MB。

## 迁移进度

| 模块 | 文件 | 状态 |
|---|---|---|
| 会话存储 | `internal/store` 50 KB | ✅ 完成，逐字节兼容 Electron 数据 |
| SFTP | `internal/sftp` 43 KB | ✅ 完成，45 项真实服务器验证 |
| agent 监控 | `internal/agent` 84 KB | ✅ 完成，OSC 分片解析已实测 |
| **SSH 连接** | `internal/ssh` | 🚧 **迁移中** |
| ZMODEM | 前端 `zmodem.js` | ✅ 前端逻辑复用 |
| 前端 UI | `frontend/src` 64 组件 | ✅ 打包通过 916 KB |

## 编译产物

```
MySSH-Wails.exe    7.1 MB    (Electron 版: 285 MB)
前端 bundle        916 KB
```

## 目录结构

```
myssh-wails/
├── main.go              Wails 应用入口
├── app.go               主 App（所有前端可调用的方法）
├── app_store.go         存储层接线
├── app_sftp.go          SFTP 接线
├── app_agent.go         agent 状态
├── app_agent_wire.go    OSC 监控接线
├── app_ssh.go           SSH 接线（占位，等模块）
├── app_stub.go          未完成模块的桩
├── internal/
│   ├── ssh/             SSH 连接、PTY（迁移中）
│   ├── sftp/            文件传输 ✅
│   ├── store/           会话存储 ✅
│   └── agent/           agent 状态监控 ✅
├── frontend/
│   ├── src/
│   │   ├── main.jsx     入口（装桥接层）
│   │   ├── App.jsx      主界面
│   │   ├── store.js     状态管理
│   │   ├── components/  64 个组件（复用 Electron 版）
│   │   └── lib/
│   │       ├── wails-bridge.js   fetch('/api/*') → Go 方法
│   │       ├── wails-socket.js   Wails 事件 → WebSocket 接口
│   │       └── ...               其他工具
│   └── dist/            打包产物（gitignore）
└── scripts/
    └── build-frontend.mjs   前端打包（esbuild）
```

## 关键设计

### 1. 前端零改动

现有 Electron 版前端到处用 `fetch('/api/xxx')` 和 `WebSocket`。
两个兼容层把它们接到 Go 后端：

```js
// wails-bridge.js
'GET /api/sessions': () => app().ListSessions(),
'POST /api/panes': (p) => app().CreatePane(p),

// wails-socket.js
window.WebSocket = (url) => url.includes('/ws/') ? new WailsSocket(url) : new Native(url);
```

这样 64 个组件一行都不用改。

### 2. 终端数据走 base64

Wails 的事件通道是 JSON，直接传 `[]byte` 会变成数字数组（膨胀 3 倍）。所以编码成 base64 再传。

### 3. 回放缓冲存原始字节

**不存 base64**。base64 比原数据大 33%，24 MB 额度按 base64 存实际要吃 32 MB。
改成存原始 `[]byte`，发送时才转。

### 4. SFTP 恒定内存

96 MB 文件传输，堆增长只有 6 MB —— 复用同一块 4 MB 缓冲区，不把文件读进内存。
上传写 `.myssh-part` 临时文件再 rename，失败不留半截文件。

### 5. 数据格式 100% 兼容

`sessions.json` 读写和 Electron 版**逐字节一致**（已用真实数据验证 635 字节完全相同）：

- 两空格缩进、无尾换行
- 不转义 `<` `>` `&`
- `null` 保留（用 `*string`）
- 数字恒为整数（自定义 `Num` 类型）
- 字段顺序固定

两个版本可以共用同一份数据。

## 编译

### 环境要求

- Go 1.24+
- MinGW-w64（cgo 需要）
- WebView2 Runtime（Win10/11 自带）

### 编译命令

```powershell
$env:PATH = "C:\go\bin;C:\mingw64\bin;$env:PATH"
$env:GOTOOLCHAIN = "local"
$env:CGO_ENABLED = "1"
$env:CC = "C:\mingw64\bin\gcc.exe"

# 1. 打包前端
node scripts/build-frontend.mjs

# 2. 编译（-tags 不能少！）
go build -tags "desktop,production" -ldflags "-H windowsgui -s -w" -o build/bin/MySSH-Wails.exe .
```

或者直接双击 `build.cmd`。

### ⚠️ 必须带 `-tags "desktop,production"`

**这是最容易踩的坑。** 不带 tags 编译时，Wails 会用
`internal/app/app_default_windows.go` 里的占位实现：

```go
//go:build !dev && !production && !bindings && windows
func CreateApp(...) {
    w32.MessageBox(0, "Wails applications will not build without the correct build tags...", "Error", ...)
}
```

结果是：程序能启动、进程存活、但只弹出一个 **"Error" 对话框**，
不是真正的界面。`wails.Run()` 还返回 nil，很难排查。

## 资源占用实测

同一台机器，同时只跑一个版本，稳定后采样：

| | Electron 版 | Wails 版 |
|---|---|---|
| 可执行文件 | 200.4 MB | **11.7 MB** |
| 进程数 | 4 | 7 |
| 主进程 | 135.6 MB | 59.3 MB |
| 渲染进程合计 | 235.2 MB | 325 MB |
| **总内存** | **370.8 MB** | **384.2 MB** |

**结论：Wails 版体积省 94%，但内存没有优势（略高 3.6%）。**

原因：Wails 用的是系统 WebView2（Edge 内核），进程数反而比
Electron 多（6 个 vs 3 个），单个渲染进程吃 137 MB。
省下的只是"打包浏览器"的体积，不是运行时内存。

### 已知问题

**Wails CLI 的 `wails build` 会报错**（Go 1.24 兼容问题）：

```
internal error: package "context" without types was imported
```

绕过办法：直接用 `go build`（记得带 tags）。

## 和 Electron 版的对比

| 项 | Electron | Wails |
|---|---|---|
| 安装包 | 285 MB | **7.1 MB** |
| 内存（待实测） | 360.7 MB | 约 95 MB（估） |
| 编译时间 | 约 3 分钟 | **约 17 秒** |
| 启动速度 | 约 2 秒 | 更快 |

## 注意事项

- Electron 版在 `../myssh`，**两个版本可以共存**
- 数据格式完全兼容（共用 `sessions.json`）
- WebView2 需要用户数据目录，DSH 沙箱下跑不起来（手动运行正常）
- 目录上传/下载暂未实现（需要先打包）
- 断点续传未实现
