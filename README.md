# SnapVault

将多台电脑上的游戏截图归档到自己的服务器，在一个 Web 画廊里浏览、筛选和下载。每台设备独立同步，客户端不会自动下载其他设备的截图。

[![Go Version](https://img.shields.io/badge/Go-1.26+-00ADD8?style=flat&logo=go)](https://golang.org)
[![Node.js](https://img.shields.io/badge/Node.js-20+-339933?style=flat&logo=node.js)](https://nodejs.org)
[![PM2](https://img.shields.io/badge/PM2-Ready-2B037A?style=flat&logo=pm2)](https://pm2.keymetrics.io/)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[下载客户端](https://github.com/aiChenK/snap-vault/releases) · [客户端配置](client/README.md) · [服务端部署](server/README.md) · [更新日志](CHANGELOG.md)

## 核心功能

- **增量同步**时，客户端先比对版本摘要，确认截图未变或仅按时间追加时，跳过完整清单下载。
- **本地处理**支持 JPG、PNG、WebP 和 GIF。客户端移除 EXIF 并生成缩略图，服务端负责存储和分发。
- **Web 画廊**支持按设备、日期和标签筛选截图，也可放大查看、下载或批量删除。
- **识别插件**可在浏览器中批量添加标签，识别结果支持手动修正。

```text
Windows / macOS / Linux 客户端 ── 同步 ──▶ Node.js 服务端 ◀── 浏览和管理 ── Web 画廊
                                          └── 按设备存储截图、缩略图和清单
```

## 同步前须知

- 客户端上传前会将截图**有损转码为 JPEG**（质量 85），GIF 只取首帧。画廊下载的是转码后的图片，如需保留源文件，请单独备份。
- **删除会双向同步**。下次同步时，本地删除的截图会移入服务端回收站，画廊删除的截图会在对应设备上移入回收站。不同设备请使用不同的机器名。更换截图目录前，先用 [`-dry-run` 预览变更](client/README.md#同步与删除)。

## 快速开始

### 1. 部署服务端

在装有 Node.js 20+ 的服务器上首次部署时，从仓库根目录执行以下命令。已有部署请保留原来的 `.env`。

```bash
cd server
npm install -g pm2
npm ci --omit=dev
cp .env.example .env
```

编辑 `.env`，将 `API_KEY` 换成强随机密钥。远程访问时，请先[配置 HTTPS 反向代理](server/README.md#反向代理与鉴权)，限制后端端口仅供代理访问。

```bash
npm run pm2:start
```

使用默认端口时，运行 `curl http://127.0.0.1:3000/health`，返回结果中有 `"status":"ok"` 即表示服务已启动。

### 2. 运行客户端

1. 从 [Releases](https://github.com/aiChenK/snap-vault/releases) 下载对应系统和架构的可执行文件。Windows x64 用户选择以 `windows-amd64.exe` 结尾的文件。
2. Windows 用户双击运行。macOS 和 Linux 用户可将文件重命名为 `snap-vault`，在文件所在目录执行 `chmod +x snap-vault`，再运行 `./snap-vault`。
3. 按提示输入服务端地址（如 `https://gallery.example.com`）、API 密钥、截图目录和机器名。向导会保存 `config.json` 并开始首次同步。

以后在同一工作目录下，每运行一次客户端就同步一次。

### 3. 打开画廊

在浏览器打开服务端地址，点击右上角「API 密钥」，输入与客户端相同的密钥并点击「保存并连接」。选择刚配置的设备，确认能看到上传的截图。

打开大图后点击「标签」即可添加或修改标签。需要批量识别时，将受信任的插件解压到 `server/plugins/<插件标识>/`，重启服务后在画廊多选截图运行。

## 升级与详细文档

产品与服务端共用版本号。每次正式发布都附带六个客户端可执行文件和 `checksums.txt`。如果发布说明沿用了已安装的客户端版本，无需重复下载。

| 需要做什么 | 参考文档 |
| --- | --- |
| 调整同步参数、缩略图画质或自行编译 | [客户端指南](client/README.md) |
| 设置开机自启、管理缓存或清理设备数据 | [服务端指南](server/README.md) |
| 查询截图、上传文件或处理限流 | [API 说明](server/README.md#api-说明) |
| 筛选标签、安装或编写插件 | [画廊标签与识别插件](server/README.md#画廊标签与识别插件) |
| 查看版本变化与升级注意事项 | [更新日志](CHANGELOG.md) |

## 许可证

[MIT](LICENSE)
