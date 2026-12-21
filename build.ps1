# MySSH Wails 版构建脚本
#
# 必须带 -tags "desktop,production"！
# 不带的话 Wails 会用占位实现，运行时只弹一个 "Error" 对话框。

$ErrorActionPreference = 'Stop'

$env:PATH = "C:\go\bin;C:\mingw64\bin;$env:PATH"
$env:GOPATH = "C:\gopath"
$env:GOTOOLCHAIN = "local"
$env:CGO_ENABLED = "1"
$env:CC = "C:\mingw64\bin\gcc.exe"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

Write-Host "[1/3] 打包前端..." -ForegroundColor Cyan
# 这台机器没装 node，用 DSH 运行时自带的
$node = "C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if (-not (Test-Path $node)) {
    $node = (Get-Command node -ErrorAction SilentlyContinue).Source
}
if (-not $node) { throw "找不到 node，请设置环境变量或修改本脚本" }

& $node scripts/build-frontend.mjs
if ($LASTEXITCODE -ne 0) { throw "前端打包失败" }

Write-Host "[2/3] 编译 Go 后端..." -ForegroundColor Cyan
& go build -tags "desktop,production" -ldflags "-H windowsgui -s -w" `
    -o "build\bin\MySSH-Wails.exe" .
if ($LASTEXITCODE -ne 0) { throw "Go 编译失败" }

Write-Host "[3/3] 检查 WebView2Loader.dll..." -ForegroundColor Cyan
$dll = "build\bin\WebView2Loader.dll"
if (-not (Test-Path $dll)) {
    $src = "C:\gopath\pkg\mod\github.com\wailsapp\go-webview2@v1.0.16\webviewloader\x64\WebView2Loader.dll"
    Copy-Item $src $dll
}

$exe = Get-Item "build\bin\MySSH-Wails.exe"
Write-Host ""
Write-Host "构建完成: $($exe.FullName)" -ForegroundColor Green
Write-Host "大小: $([math]::Round($exe.Length/1MB, 2)) MB"
