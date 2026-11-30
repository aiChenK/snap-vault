# SnapVault Client 打包与交叉编译脚本 (PowerShell)
# 作用: 编译纯 Go 零依赖客户端为全平台独立执行程序 (Windows / Linux / macOS × amd64 / arm64)

param (
    [string]$Version = "v1.0.0",
    [string]$OutputDir = "./dist"
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

Write-Host "==================================================" -ForegroundColor Cyan
Write-Host "  SnapVault 客户端编译发布打包脚本 ($Version)     " -ForegroundColor Cyan
Write-Host "==================================================" -ForegroundColor Cyan

if (-not (Test-Path $OutputDir)) {
    New-Item -ItemType Directory -Path $OutputDir | Out-Null
}

$ldflags = "-s -w -X main.version=$Version"
$fileVersion = $Version -replace '^v', ''  # 文件名中的版本号去掉 v 前缀 (v1.1.0 -> 1.1.0)

# 目标矩阵: GOOS / GOARCH / 可执行文件扩展名
$targets = @(
    @{ GOOS = "windows"; GOARCH = "amd64"; Ext = ".exe" },
    @{ GOOS = "windows"; GOARCH = "arm64"; Ext = ".exe" },
    @{ GOOS = "linux";   GOARCH = "amd64"; Ext = "" },
    @{ GOOS = "linux";   GOARCH = "arm64"; Ext = "" },
    @{ GOOS = "darwin";  GOARCH = "amd64"; Ext = "" },
    @{ GOOS = "darwin";  GOARCH = "arm64"; Ext = "" }
)

$previousGOOS = $env:GOOS
$previousGOARCH = $env:GOARCH
$previousCGO = $env:CGO_ENABLED
$outputs = @()
try {
    foreach ($t in $targets) {
        $target = "$($t.GOOS)-$($t.GOARCH)"
        $output = Join-Path $OutputDir "snap-vault-$fileVersion-$target$($t.Ext)"
        Write-Host "-> 正在编译 $target..." -ForegroundColor Yellow
        $env:GOOS = $t.GOOS
        $env:GOARCH = $t.GOARCH
        $env:CGO_ENABLED = "0"
        go build -ldflags $ldflags -o $output ./cmd/snap-vault
        if ($LASTEXITCODE -ne 0) {
            throw "编译 $target 失败，go build 退出码 $LASTEXITCODE"
        }
        $outputs += $output
    }
} finally {
    $env:GOOS = $previousGOOS
    $env:GOARCH = $previousGOARCH
    $env:CGO_ENABLED = $previousCGO
}

Write-Host "--------------------------------------------------" -ForegroundColor Green
Write-Host "✓ 编译全部成功！产物位于: $OutputDir" -ForegroundColor Green
Get-Item -LiteralPath $outputs | Select-Object Name, Length | Format-Table -AutoSize
