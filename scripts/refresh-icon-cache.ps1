# 刷新 Windows 图标缓存
#
# 为什么需要：exe 里的图标资源换了之后，Windows 资源管理器/任务栏
# 仍然显示旧图标，因为图标被缓存在 iconcache_*.db 里。
# 这个脚本重建缓存，让新图标生效。
#
# 用法: powershell -ExecutionPolicy Bypass -File .\refresh-icon-cache.ps1

$ErrorActionPreference = 'Continue'

Write-Host "刷新 Windows 图标缓存..." -ForegroundColor Cyan

# 1. 停止资源管理器（会短暂闪一下桌面）
Write-Host "  停止 explorer.exe"
Stop-Process -Name explorer -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2

# 2. 删除图标缓存文件
$cacheDir = "$env:LOCALAPPDATA\Microsoft\Windows\Explorer"
if (Test-Path $cacheDir) {
    $files = Get-ChildItem $cacheDir -Filter "iconcache*" -ErrorAction SilentlyContinue
    Write-Host "  删除 $($files.Count) 个缓存文件"
    foreach ($f in $files) {
        Remove-Item $f.FullName -Force -ErrorAction SilentlyContinue
    }
}

# 3. 也清一下 thumbcache（缩略图缓存，同理会缓存 exe 图标）
$files = Get-ChildItem $cacheDir -Filter "thumbcache*" -ErrorAction SilentlyContinue
if ($files) {
    Write-Host "  删除 $($files.Count) 个缩略图缓存"
    foreach ($f in $files) {
        Remove-Item $f.FullName -Force -ErrorAction SilentlyContinue
    }
}

# 4. 重启资源管理器
Write-Host "  重启 explorer.exe"
Start-Process explorer.exe
Start-Sleep -Seconds 2

Write-Host ""
Write-Host "完成。如果任务栏图标还是旧的，试试：" -ForegroundColor Yellow
Write-Host "  1. 把 exe 复制到别的目录（换个文件名），新路径没有缓存"
Write-Host "  2. 注销并重新登录 Windows"
Write-Host "  3. 重启电脑（最彻底）"
