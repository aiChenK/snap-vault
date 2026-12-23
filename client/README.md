# SnapVault 客户端

从 [Releases](https://github.com/aiChenK/snap-vault/releases) 下载 Windows、Linux 或 macOS 的单文件客户端，无需安装 Go。x64 选 `amd64`，Apple 芯片及其他 ARM64 设备选 `arm64`，macOS 对应的系统名为 `darwin`。

## 首次运行

按[快速开始](../README.md#快速开始)连接服务端。没有配置文件且命令行未提供全部必填项时，客户端会启动向导。输入服务端地址和密钥，确认截图目录和机器名后，向导保存配置并立即同步。

每次运行同步一次。Windows 默认在退出前等待回车，设置 `CI=true` 可跳过等待。macOS 和 Linux 完成后直接退出。

## 配置与命令行参数

默认读取当前工作目录的 `config.json`。显式传入的命令行参数优先于文件配置。以下是最小配置，密钥以明文保存，请勿分享该文件。

```json
{
  "server": "https://gallery.example.com",
  "key": "替换为服务端的 API_KEY",
  "machine": "desktop-01",
  "dir": "D:/Games/Screenshots"
}
```

| 命令行 | 配置字段 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `-server` | `server` | 必填 | 服务端根地址，含 `https://` 或 `http://` |
| `-key` | `key` | 必填 | 服务端 API 密钥 |
| `-machine` | `machine` | 必填 | 1～64 位英文字母、数字、下划线或连字符。向导可自动生成 |
| `-dir` | `dir` | 必填 | 截图目录，只扫描第一层。向导中按回车可选当前目录 |
| `-workers` | `workers` | `2` | 并发上传数，范围 1～8 |
| `-thumb-level` | `thumb_level` | `high` | [缩略图等级](#缩略图等级) |
| `-dry-run` | `dry_run` | `false` | 只比对，不上传或删除截图 |
| `-force-delete` | `force_delete` | `false` | 跳过批量删除保护 |
| `-config` | — | `config.json` | 指定配置文件路径 |

## 同步与删除

**同一机器名下，本地目录中缺少的截图会被视为已删除。** 更换目录时请先预览。例如，将 Windows 客户端重命名为 `snap-vault.exe`，在配置文件所在目录运行 `.\snap-vault.exe -dry-run`。核对机器名、目录和待删除数量后，再去掉 `-dry-run` 执行同步。

- 客户端先比对**版本摘要**。没有待确认的删除记录且已有截图版本一致时，若无新增则直接结束，若新增截图的修改时间均晚于服务端最新时间则只上传新增部分。其余情况下载完整清单比对。
- **文件版本**由统一为 `.jpg` 后的文件名、原始修改时间（秒）和原始大小决定。`pic.png` 和 `pic.jpg` 同时存在时只同步一个。同名、同秒且大小相同的替换无法识别。
- 本地删除会将服务端副本移入回收站。画廊删除会将**同版本的本地截图**移入系统回收站，不可用时移至截图目录下的 `.snapvault-trash/`。客户端确认删除后，服务端清除删除记录和回收文件。
- 任一方向待删除数量**超过该侧总数的 20% 且超过 30 张**时，同步中止。仅在核对无误后使用 `-force-delete` 放行。

旧客户端可能误删同名的新截图。涉及同名替换时，请按[更新日志](../CHANGELOG.md)中 v1.0.1 的说明安排升级。

## 缩略图等级

| 等级 | `low` | `medium` | `high`（默认） | `ultra` |
| --- | --- | --- | --- | --- |
| 最长边上限 | 256 px | 384 px | 512 px | 768 px |
| JPEG 质量 | 75 | 80 | 85 | 90 |

兼容旧字段 `thumb_quality`、数字别名 `1`～`4` 和中文别名（如 `高清`、`超清`）。等级只影响缩略图，主图始终按质量 85 转为 JPEG，GIF 只取首帧。

## 编译与打包

安装 Go 1.26+，在 `client/` 下按需选择一条命令。版本号由构建参数注入，未注入时为 `dev`。

| 目标 | 命令 |
| --- | --- |
| 当前平台 | `go build -ldflags "-s -w -X main.version=v1.1.0" -o bin/snap-vault ./cmd/snap-vault` |
| 全平台（Bash） | `./build.sh v1.1.0 ./dist` |
| 全平台（PowerShell） | `.\build.ps1 -Version v1.1.0 -OutputDir ./dist` |

交叉编译生成六个文件，命名为 `snap-vault-<去掉 v 的版本号>-<系统>-<架构>`，Windows 另加 `.exe`。
