# Wails 内存对比测试项目

这个目录用来验证 **Go + Wails** 架构的实际内存占用，和现有 Electron 版做对比。

## 为什么要做这个

现有 Electron 版实测 **360.7 MB**，拆解下来：
- Chromium 框架开销：275 MB（76%）
- 终端真实需求：45 MB

Wails 用系统 WebView2 代替打包的 Chromium，理论上能省掉大部分框架开销。

## 这个测试要验证什么

1. **基础内存**：Wails 应用空跑占多少
2. **加终端后**：xterm.js + WebSocket 桥接后占多少
3. **加 SSH 后**：接上真实 SSH 连接后占多少
4. **对比**：和 Electron 版的 360.7 MB 比

## 结构

```
myssh-wails/
├── main.go              Wails 应用入口
├── app.go               Go 后端（SSH 桥接）
├── go.mod
├── wails.json           构建配置
└── frontend/
    ├── index.html       最小终端界面
    ├── package.json
    └── src/
        └── main.js      xterm.js 初始化
```

## 跑起来

```bash
# 装 Wails CLI
go install github.com/wailsapp/wails/v2/cmd/wails@latest

# 开发模式
wails dev

# 打包
wails build
```

## 注意事项

- Wails 需要 **WebView2 Runtime**（Windows 10/11 自带，老系统要手动装）
- 编译需要 **gcc**（MinGW 或 MSVC）
- 这个项目只做内存测试，不做完整功能
