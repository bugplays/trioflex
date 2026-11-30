# TrioFlex — Any AI, Side by Side.

*最多三栏并排，每栏任选 AI。把多家 AI 编程助手捏在一个指挥台里，电脑和手机随时接得上。*

[English](./README.md) · [企业赞助与合作](./SPONSORS.md)

**TrioFlex** 是一个轻量、本地优先的多 AI 协作工作台（零第三方运行时依赖的 Node.js 后端 + 清爽 Web 界面，并配套官方免费 macOS / iOS 客户端）。直连你已登录会员的官方命令行（**Claude Code**、**Gemini `agy`**、**Codex**）以及任意 **OpenAI 兼容模型**（Ollama、DeepSeek、Grok、OpenRouter 等），不经过第三方代理、不另付 API 加价。

> **Open Core 开源模式**：TrioFlex 核心（`server/` + `web/`）**100% 开源**，任何人都可审计本地文件读取、SSH 通信与凭据处理逻辑；官方签名公证的 **macOS** 与 **iOS** 原生客户端通过官方渠道**免费下载**。

![TrioFlex 三栏多 AI 协作工作台](./assets/trioflex-workspace-en.png)

---

## 核心亮点

- **装 1 家 AI 就能开箱即用，按需扩展到 3 栏**：首次零配置启动自动检测本机已装 CLI，只展开可用栏位；随时可一键扩展到 2～3 栏并排，支持拖动调宽、调换顺序及 `⌘1 / ⌘2 / ⌘3 / ⌘0` 快捷键。
- **「🔔 待处理」统一聚合抽屉**：把权限待审批（支持在抽屉里一键「同意一次 / 本会话放行 / 拒绝」）、报错或疑似卡住、刚跑完待验收的任务，以及 **Later** 备忘全部收口到一处，出门拿手机几十秒就能清完。
- **结构化「项目交接」跨栏转发**：选中任意回复右键转发，一键选择 **`🔍 请复查`、`🔧 按意见改`、`➡ 接着做`、`📋 仅原文`**，自动带上项目名、目录和上下文，同项目标签页自动置顶（只填输入框、绝不误发）。
- **多机协同 & 后台不断线**：在一个界面里同时指挥本机与任意台远程 SSH 主机（Mac Studio、Linux GPU 服务器等）；任务跑在独立后台进程，关浏览器或重启服务都不会中断。
- **开发项目 & 纯聊天双模式**：绑定代码目录直接改代码跑测试，或开启「纯聊天」模式只对话不动文件；支持引用回复、多书签锚点定位和消息排队插队。
- **跨机器文件与图片只读预览**：聊天里的 `file://` 路径自动折叠成芯片，点击直接预览代码、PDF、目录或高清缩放图片（严格 `realpath` 边界校验，屏蔽敏感目录）。
- **战绩仪表盘 & 隐私脱敏分享图**：统计每日 AI 工时、并行加速倍率与 30 天趋势，一键导出高清 PNG 战绩图（项目名自动打码）。
- **远程访问口令（本机自动免密）**：仅监听 `127.0.0.1` 及可选 Tailscale 内网；在「设置」中填入远程口令后，本机继续免密，手机或远程设备输入一次记住 30 天（`HttpOnly` Cookie）。

---

## 快速开始

### 环境要求
- **macOS** 或 **Linux**
- **Node.js 24+**（零第三方运行时依赖）
- 至少安装并登录了以下**任意一个**官方 CLI（或接入 Ollama / OpenAI 兼容接口）：
  - Claude Code：`npm install -g @anthropic-ai/claude-code`
  - Codex CLI：`npm install -g @openai/codex`
  - Gemini（`agy` / Antigravity CLI）

### 启动工作台
```bash
git clone https://github.com/gaoshaoxing/trioflex.git
cd trioflex
npm start
```
浏览器打开 **http://127.0.0.1:3456**，点右上角 **「设置」** 即可查看已检测到的 CLI、切换中英文、添加 Ollama / DeepSeek 等自定义模型、配置远程 SSH 机器或设置远程访问口令。

### 官方免费原生客户端
- **macOS 桌面端（1.5 MB 通用版）**：[直接下载苹果签名公证版 `Trioflex-v1.0.0-macOS-universal.dmg`](https://github.com/gaoshaoxing/trioflex/releases/download/v1.0.0/Trioflex-v1.0.0-macOS-universal.dmg)（同时支持 M 系列与 Intel，自带本地引擎双击即用）。
- **iOS 移动端**：iPhone / iPad 原生随身指挥台，支持远程审批与消息提醒（TestFlight 内测即将开放）。

---

## 测试与隐私巡检

```bash
# 运行全部单元测试与集成测试
npm test

# 运行公开发布前隐私与安全规范扫描
npm run audit:privacy
```

---

## 企业赞助与合作

TrioFlex 坚持**免费下载使用**。如果你的团队正在用 TrioFlex 提升研发效率，或希望触达高频使用多 AI 编程工作流的开发者群体，欢迎查看 **[SPONSORS.md](./SPONSORS.md)**。

---

## 开源协议

核心代码（`server/` + `web/`）：[MIT](./LICENSE)
