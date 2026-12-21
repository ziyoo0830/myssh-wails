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

## 当前状态

**骨架已完成，功能模块迁移中。**

| 模块 | 状态 |
|---|---|
| 主程序骨架 | ✅ |
| 前端打包 | ✅ 914 KB |
| 桥接层 | ✅ |
| SSH 连接 | 🚧 进行中 |
| SFTP | 🚧 进行中 |
| 会话存储 | 🚧 进行中 |
| agent 监控 | 🚧 进行中 |
| ZMODEM | ⬜ 待做 |

## 编译产物

```
MySSH-Wails.exe    4.7 MB    (Electron 版: 285 MB)
前端 bundle        914 KB
```

## 目录结构

```
myssh-wails/
├── main.go              Wails 应用入口
├── app.go               主 App（所有前端可调用的方法）
├── app_stub.go          各模块接线处（子任务完成后替换）
├── internal/
│   ├── ssh/             SSH 连接、PTY、窗格管理
│   ├── sftp/            文件传输
│   ├── store/           会话存储
│   ├── agent/           agent 状态监控
│   └── zmodem/          ZMODEM 传输
├── frontend/
│   ├── src/
│   │   ├── main.jsx     入口
│   │   ├── App.jsx      主界面
│   │   ├── store.js     状态管理
│   │   ├── components/  64 个组件（复用 Electron 版）
│   │   └── lib/         12 个工具模块
│   └── dist/            打包产物（gitignore）
└── scripts/
    └── build-frontend.mjs   前端打包（esbuild）
```

## 关键设计

### 1. 前端零改动

现有 Electron 版前端到处用 `fetch('/api/xxx')`。`lib/wails-bridge.js` 拦截这些调用，转给 Go 后端：

```js
'GET /api/sessions': () => app().ListSessions(),
'POST /api/panes': (p) => app().CreatePane(p),
```

这样 64 个组件一行都不用改。

### 2. 终端数据走 base64

Wails 的事件通道是 JSON，直接传 `[]byte` 会变成数字数组（膨胀 3 倍）。所以编码成 base64 再传。

### 3. 回放缓冲存原始字节

**不存 base64**。base64 比原数据大 33%，24 MB 额度按 base64 存实际要吃 32 MB。改成存原始 `[]byte`，发送时才转。

### 4. 按窗格分事件通道

终端输出走 `terminal:<paneID>`，不同窗格互不干扰。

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

# 2. 编译
go build -ldflags "-H windowsgui -s -w" -o build/bin/MySSH-Wails.exe .
```

### 已知问题

**Wails CLI 的 `wails build` 会报错**（Go 1.24 兼容问题）：

```
internal error: package "context" without types was imported
```

绕过办法：直接用 `go build`（上面第 2 步）。

## 和 Electron 版的对比

| 项 | Electron | Wails |
|---|---|---|
| 安装包 | 285 MB | **4.7 MB** |
| 内存（待实测） | 360.7 MB | 约 95 MB（估） |
| 编译时间 | 约 3 分钟 | **约 17 秒** |
| 启动速度 | 约 2 秒 | 更快 |

## 注意事项

- Electron 版在 `../myssh`，**两个版本可以共存**
- 数据格式完全兼容（共用 `sessions.json`）
- WebView2 需要用户数据目录，DSH 沙箱下跑不起来（手动运行正常）
