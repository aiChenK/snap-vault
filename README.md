# SnapVault (`snap-vault`)

> 专为玩家打造的轻量级多机游戏截图同步、归档与自托管 Web 画廊系统。

[![Go Version](https://img.shields.io/badge/Go-1.26+-00ADD8?style=flat&logo=go)](https://golang.org)
[![Node.js](https://img.shields.io/badge/Node.js-20+-339933?style=flat&logo=node.js)](https://nodejs.org)
[![PM2](https://img.shields.io/badge/PM2-Ready-2B037A?style=flat&logo=pm2)](https://pm2.keymetrics.io/)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## 💡 为什么需要 SnapVault？

很多游戏玩家在台式机、笔记本或便携掌机上游玩游戏，习惯按下截屏键记录精彩瞬间。然而常规网盘同步存在难以忍受的痛点：
1. **“幽灵文件复活”**：你在主机 A 整理或删除了某张截图，由于网盘的双向比对缺陷，主机 B 开机后又将旧图重新上传复活。
2. **算力浪费与隐私泄露**：原图动辄数兆甚至几十兆，包含经纬度与硬件型号等 EXIF 隐私，服务端生成缩略图更是严重拖慢廉价自建 VPS。
3. **低效全量比对**：截图累计成千上万张后，每次同步都要下载数十兆的服务端清单 JSON，耗时严重。

**SnapVault 采用颠覆性的 Fast-Path 协议与算力下沉架构**：
- **分支 B 快速追加 (Fast-Path)**：已有截图的版本摘要一致，且新增截图的修改时间均晚于服务端最新时间时，跳过完整清单拉取，直接转码并发上传。
- **分支 C 双向删除同步与安全熔断**：本地删除会把服务端截图移入回收站，服务端删除会把同版本的本地截图移入系统回收站（不支持时回退到 `.snapvault-trash/`）。客户端确认后，服务端清理墓碑及回收文件。任一方向待删除超过总数的 20% 且超过 30 张时触发熔断。
- **纯 Go 零依赖算力下沉**：客户端在本地完成多格式解码、自动剥离 EXIF 隐私信息并预生成高质量缩略图（Catmull-Rom 双三次插值滤波，默认 512px，彻底解决高分屏模糊，并支持配置文件与命令行自由调节等级）。
- **原生深色 Web 画廊**：零外部构建单页（Vanilla JS/CSS），支持页码分页、多设备切换、大图灯箱（键盘/滚轮缩放/双击）、原图下载与在线删除。

---

## 🏛️ 系统架构

```
+-------------------------------------------------------------+
|                     Windows Client (Go)                     |
|                                                             |
|  [Scanner] ──> [Fast-Path Detector] ──> [Image Processor]   |
|  (扫描过滤)     (分支A/B/C 状态机)       (解码/去EXIF/缩略图) |
|                         │                       │           |
|                         ▼                       ▼           |
|                 [API Client (HTTP/Multipart)]               |
+─────────────────────────┼───────────────────────────────────+
                          │  REST API (X-API-Key)
                          ▼
+-------------------------------------------------------------+
|                   Server (Node.js/Express)                  |
|                                                             |
|  [Auth/Check] ──> [/api/check & /api/manifest]              |
|        │                                                    |
|  [File Engine] ──> [/api/upload & /api/file]                |
|        │          └── 原子写入 /data/uploads/{m}/{Y}/{M}/{D}|
|  [Manifest Engine]──> 维护 /data/manifests/{machine}.json   |
|        │                                                    |
|  [Web Gallery] ──> 静态图库 (/img, /thumb, /api/list)       |
+-------------------------------------------------------------+
```

---

## 🚀 快速开始

### 1. 部署服务端 (Server)

#### 生产部署：基于 PM2 进程守护

SnapVault 服务端基于 Node.js/Express，生产环境推荐使用 **PM2** 进行进程管理与开机自启守护。

##### 步骤 1：准备运行环境
确保服务器已安装 Node.js 20+，并全局安装 PM2：
```bash
# 全局安装 PM2
npm install -g pm2
```

##### 步骤 2：配置环境变量与安装依赖
```bash
# 进入服务端目录
cd server

# 复制环境变量模板
cp .env.example .env

# 编辑 .env 文件，修改端口与强随机 API 密钥
# PORT=3000
# API_KEY=your-secure-custom-api-key
# DATA_DIR=./data
nano .env

# 安装生产环境依赖
npm install --only=production
```

##### 步骤 3：使用 PM2 启动服务
服务端内置了开箱即用的 `ecosystem.config.js` 配置文件：
```bash
# 方式 A：通过 PM2 配置文件启动（推荐，单实例 fork 模式保证 Manifest 串行原子写）
pm2 start ecosystem.config.js
# 或使用 npm script
npm run pm2:start

# 方式 B：直接通过命令行启动
NODE_ENV=production pm2 start src/index.js --name snap-vault
```

##### 步骤 4：配置开机自启
```bash
# 保存当前 PM2 进程列表
pm2 save

# 生成并配置系统开机自启服务（按终端提示执行生成的命令）
pm2 startup
```

##### 常用 PM2 运维命令一览
```bash
pm2 status                  # 查看服务运行状态与内存占用
pm2 logs snap-vault         # 查看实时应用日志 (或 npm run pm2:logs)
pm2 reload snap-vault       # 平滑重载服务 (或 npm run pm2:reload)
pm2 restart snap-vault      # 重启服务 (或 npm run pm2:restart)
pm2 stop snap-vault         # 停止服务 (或 npm run pm2:stop)
```

远程访问时，用 HTTPS 反向代理把图库域名转发到 SnapVault 的端口，限制后端端口仅供反代访问。浏览器打开 `https://gallery.example.com`，在页面右上角填入 `API_KEY`。开发环境可用本机 HTTP，空密钥会跳过鉴权，非空占位值仍作为密钥使用。生产模式在这两种情况下均拒绝启动。

有反代时，在 `.env` 的 `TRUST_PROXY` 中填入实际可信的代理 IP 或 CIDR，以逗号分隔。直连时留空。边界代理应覆盖客户端传入的转发地址，后续可信代理再追加上一跳。每 15 分钟按来源 IP 分别计算额度，鉴权失败 30 次、授权上传 10,000 次、其他授权 API 600 次。

反代访问日志只记录不含查询串的路径。升级时清除反代中的旧媒体缓存，并轮换曾出现在日志或共享链接里的密钥。画廊用请求头获取媒体，旧脚本和直链仍兼容已有的 `?key=` 和 `?apiKey=` 参数。

上传仍使用一个原图和一个可选缩略图。每个文件沿用 `MAX_FILE_SIZE`（默认 50 MiB），单请求总上限为两份文件上限加 64 KiB。表单可发送 `machine`、`key`、`origName`、`origSize`、`origMtime`，每个文本值最多 4 KiB。超过大小或字段数量上限时返回 413。服务端同时接收最多 8 个上传，请求体总预留额度取 128 MiB 和单请求上限中的较大值。达到并发或总额度时返回 429。没有 Content-Length 的请求按单请求上限预留，因此分块传输或高并发的旧客户端更容易触发限额。

#### 画廊标签与识别插件

打开截图大图，点「标签」即可新建类别、填写值、纠正结果或删除标签。每张图的同一类别只有一个生效值。在独立的「标签筛选」区打开「标签管理」，勾选要显示的类别。勾选设置保存在当前浏览器，同时筛选多个类别会取交集。

#### 列表 API 的日期与分页

`GET /api/list` 可传 Unix 秒参数 `startMtime`（含）和 `endMtime`（不含），支持只传一侧。画廊用浏览器本地日期计算边界。旧 `date/startDate/endDate` 参数仍按 UTC 日期筛选，不能与 Unix 秒参数混用。

传入 `cursorVersion=2` 可按任意支持的排序完整遍历稳定图库。第一页省略 `cursor`，下一页传回 `nextCursor`，并保持排序及筛选条件一致。`hasMore: false` 表示遍历结束。若游标位置已删除或查询条件变化，从第一页重新开始。页码分页继续使用 `page`。旧数字游标仅按时间降序划界，同秒记录可能跳过，升级后从第一页切换新版游标可完整遍历。

在标签下拉框输入部分名称后，按 Enter 或点击「搜索包含…的截图」，即可查看该类别中标签值包含关键词的所有截图。点击完整标签，或用 ↑、↓ 选中后按 Enter，可精确筛选该值。点击右侧的「×」可单独清空该类别，点击面板上的「清空筛选」可重置所有标签筛选。

管理员可以把识别插件解压到 `server/plugins/<插件标识>/`，重启服务后，插件操作会出现在画廊的多选工具条。选中截图再运行，识别在当前浏览器中完成。低置信度候选可在大图「标签」里确认。修改标签后会保留人工选择。已有成功的插件识别结果时，可以点击「恢复自动识别」重新采用该结果。移除插件目录后重启，已有标签仍可查看、编辑和筛选。

**编写插件**

插件目录名是稳定标识，可使用小写字母、数字和连字符。目录包含 `plugin.json` 和 `public/index.mjs`。每个插件负责一个类别，同一实例的插件类别应各不相同。下面的配置声明了工具条按钮和算法版本。

```json
{ "category": "场景", "action": "识别场景", "version": 1 }
```

入口模块导出 `async function analyze(blob)`。参数为原图的 `Blob`。插件可以通过相对导入加载自己的脚本，并用 `new URL('./资源文件', import.meta.url)` 定位模型。仅 `public/` 目录作为浏览器静态资源提供。插件在画廊同源运行，管理员应只安装受信任的代码。

需要加载模型的插件也可以导出 `prepare(reportProgress)`。画廊会在处理第一张图之前等待准备完成。插件可以调用 `reportProgress('正在加载识别模型…')` 更新弹窗提示。

| 返回值 | 画廊行为 |
| --- | --- |
| `{ status: "ok", value: "城镇" }` | 保存识别值，人工选择优先 |
| `{ status: "low_conf", value: "城镇" }` | 显示候选，确认后可筛选 |
| `{ status: "no_match" }` | 记为已处理 |
| 抛出异常 | 记录错误，同一版本累计失败三次后停止默认重试 |

算法或模型更新时递增正整数 `version`。默认批量操作会处理首次识别、版本变化和可重试的失败项。「全部重新识别」会处理本次选中的每张图。

#### 服务端数据维护：清理指定计算机数据

当某台设备不再使用或需要重置时，可清理该计算机的原图、缩略图、回收站和清单。运行下列 CLI 命令实际删除前，请停止对同一 `DATA_DIR` 的写入。服务运行期间可通过 `DELETE /api/machine` 清理，由服务端协调同机上传与删除。

清理会在首次删除媒体前记录状态。如果此后清理中断，设备仍会出现在设备列表中，桌面同步会收到 HTTP 409 并停止。重新执行整机清理，完成后即可再次同步。

同名截图更换版本时，画廊会读取最新清单中的媒体链接，旧链接只适用于原记录的有效期。同一 Key 有墓碑时，上传返回 HTTP 409，客户端确认旧墓碑后可以上传新版本。历史回收站文件无法确认归属时会保留，请按服务端日志中的路径核对。

```bash
# 进入服务端目录
cd server

# 1. 查看当前已有的计算机及其存储占用统计
npm run clean -- --list

# 2. 试运行模式预览指定计算机将要释放的文件与空间 (不实际删除)
npm run clean -- -m <计算机名称> --dry-run

# 3. 交互式清理 (会列出待删文件数并提示二次确认 y/N)
npm run clean -- -m <计算机名称>

# 4. 自动化/非交互式静默清理 (-y 跳过确认)
npm run clean -- -m <计算机名称> -y
```

> **提示**：除了 CLI 命令外，服务端亦提供带有 API Key 鉴权的 REST 接口：`DELETE /api/machine?machine=<计算机名称>`。

---

### 2. 使用客户端 (Client)

#### 开箱即用首次运行引导 (Onboarding Wizard)
1. 从 [Releases](../../releases) 下载对应平台的二进制（文件名含版本号，如 Windows x64 为 `snap-vault-1.0.0-windows-amd64.exe`；也可参照 [client/README.md](client/README.md) 自行编译），直接放到截图目录中（或任意路径）。
2. **双击运行**，客户端会自动弹出交互引导：
   ```text
   ==================================================
         欢迎使用 SnapVault 游戏截图同步客户端       
   检测到本地尚未配置 config.json，现在开始首次引导设置
   ==================================================
   1. 请输入服务端 API 地址 (例如 https://gallery.example.com): https://gallery.example.com
   2. 请输入 API 密钥 (API Key): your-custom-secret-key-123
   3. 请输入截图本地目录路径 [直接回车使用当前目录: D:\Games\Screenshots]: (直接按回车)
   4. 请输入计算机名称 (用于多设备隔离存储) [直接回车使用: desktop-e4b2]: (直接按回车)
   --------------------------------------------------
   ✓ 配置已成功保存至 config.json！
   ✓ 即刻自动开启首次无缝同步流程...
   ==================================================
   ```
3. 配置自动保存为同目录的 `config.json`，以后双击即可静默同步！

#### 命令行调用模式
```bash
snap-vault -server "https://gallery.example.com" -key "your-key" -machine "pc-desktop" -dir "D:/Screenshots"
```

---

## 📄 开源许可 (License)

本项目基于 [MIT](LICENSE) 许可证开源发布。
