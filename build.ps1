# MySSH Wails 版构建脚本
#
# 必须带 -tags "desktop,production"！
# 不带的话 Wails 会用占位实现，运行时只弹一个 "Error" 对话框。
#
# 用法: powershell -ExecutionPolicy Bypass -File .\build.ps1

$ErrorActionPreference = 'Stop'

$env:PATH = "C:\go\bin;C:\mingw64\bin;$env:PATH"
$env:GOPATH = "C:\gopath"
$env:GOTOOLCHAIN = "local"
$env:CGO_ENABLED = "1"
$env:CC = "C:\mingw64\bin\gcc.exe"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

# 这台机器没装 node/python，用 DSH 运行时自带的
$dshDeps = "C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies"
$node = Join-Path $dshDeps "node\bin\node.exe"
$python = Join-Path $dshDeps "python\python.exe"
if (-not (Test-Path $node)) { $node = (Get-Command node -ErrorAction SilentlyContinue).Source }
if (-not $python) { $python = (Get-Command python -ErrorAction SilentlyContinue).Source }

Write-Host "[1/5] 生成图标..." -ForegroundColor Cyan
if ($python -and (Test-Path $python)) {
    & $python "build\make-icon.py"
    if ($LASTEXITCODE -ne 0) { throw "图标生成失败" }
} else {
    Write-Host "  跳过（找不到 python）" -ForegroundColor Yellow
}

Write-Host "[2/5] 编译图标资源..." -ForegroundColor Cyan
if (Test-Path "build\windows\icon.ico") {
    & "C:\mingw64\bin\windres.exe" -i "build\windows\app.rc" `
        -o "rsrc_windows_amd64.syso" `
        --output-format=coff --target=pe-x86-64
    if ($LASTEXITCODE -ne 0) { throw "资源编译失败" }
    Write-Host "  rsrc_windows_amd64.syso 已更新"
}

Write-Host "[3/5] 打包前端..." -ForegroundColor Cyan
if (-not $node) { throw "找不到 node" }
& $node scripts/build-frontend.mjs
if ($LASTEXITCODE -ne 0) { throw "前端打包失败" }

Write-Host "[4/5] 编译 Go 后端..." -ForegroundColor Cyan
& go build -tags "desktop,production" -ldflags "-H windowsgui -s -w" `
    -o "build\bin\MySSH-Wails.exe" .
if ($LASTEXITCODE -ne 0) { throw "Go 编译失败" }

Write-Host "[5/5] 检查 WebView2Loader.dll..." -ForegroundColor Cyan
$dll = "build\bin\WebView2Loader.dll"
if (-not (Test-Path $dll)) {
    $src = "C:\gopath\pkg\mod\github.com\wailsapp\go-webview2@v1.0.16\webviewloader\x64\WebView2Loader.dll"
    Copy-Item $src $dll
}

$exe = Get-Item "build\bin\MySSH-Wails.exe"

# ---------------------------------------------------------------------------
# 同步到桌面
#
# 为什么需要这一步：用户习惯从桌面启动，而构建只输出到 build\bin。
# 不自动同步的话，桌面那份会一直是旧版本 —— 用户看到的行为
# 和新代码不符，排查起来非常容易走弯路（实际踩过这个坑）。
#
# 只复制 exe：WebView2Loader.dll 是系统级依赖，桌面上已经有一份，
# 而且 Wails 运行时会自己找，不需要跟着走。
# ---------------------------------------------------------------------------
$desktop = [Environment]::GetFolderPath('Desktop')
if ($desktop -and (Test-Path $desktop)) {
    $target = Join-Path $desktop "MySSH-Wails.exe"
    try {
        # 目标可能正在运行，先尝试结束（失败就让复制报错，不静默吞掉）
        Get-Process MySSH-Wails -ErrorAction SilentlyContinue |
            Where-Object { $_.Path -eq $target } |
            Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 300

        Copy-Item $exe.FullName $target -Force -ErrorAction Stop
        Write-Host "  已同步到桌面: $target" -ForegroundColor Green
    } catch {
        # 桌面副本被占用时不算构建失败 —— 用户可能正开着旧版在用
        Write-Host "  同步到桌面失败（可能正在运行）: $_" -ForegroundColor Yellow
    }
}

Write-Host ""
Write-Host "构建完成: $($exe.FullName)" -ForegroundColor Green
Write-Host "大小: $([math]::Round($exe.Length/1MB, 2)) MB"
