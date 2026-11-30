# TrioFlex — Any AI, Side by Side.

*Up to three panels. Any AI in each. One unified command center for local & remote AI coding agents.*

[简体中文](./README_zh.md) · [Sponsor TrioFlex](./SPONSORS.md)

**TrioFlex** is a lightweight, local-first multi-AI workbench (zero-dependency Node.js backend + clean web UI, plus official free macOS & iOS apps). Run **Claude Code**, **Gemini (`agy`)**, **Codex**, and any **OpenAI-compatible model** (Ollama, DeepSeek, Grok, OpenRouter, etc.) side by side on the same project — using your existing CLI memberships with zero proxy servers and zero extra API markup.

> **Open Core Model**: The entire TrioFlex Core (`server/` + `web/`) is **100% open source** so anyone can audit how it reads local files, connects over SSH, and handles credentials. Official notarized **macOS** and **iOS** companion apps are distributed free of charge through official releases.

![TrioFlex 3-Panel Multi-AI Workspace](./assets/trioflex-workspace-en.png)

---

## Why TrioFlex?

- **Start with 1 AI, Scale to 3 Panels**: Automatically detects installed local CLIs on first launch — start immediately even if you only have 1 CLI installed, and expand up to 3 resizable panels (`⌘1 / ⌘2 / ⌘3 / ⌘0`) whenever you need a second or third AI.
- **Unified Inbox (`🔔 待处理` / Action Center)**: Aggregates pending tool approvals (approve/deny directly in one click), failed/stalled runs, unread completed tasks, and your **Later** checklist in a single slide-over drawer — review and unblock everything in seconds from desktop or mobile.
- **Structured Project Handoff**: Forward any message or snippet across panels with one-click templates (**Review**, **Apply Fixes**, **Continue Work**, or **Raw**). Automatically attaches project name, path, and context while pinning same-project tabs to the top (fills input without auto-sending).
- **Multi-Machine & Detached Execution**: Manage AI sessions on your local Mac plus any number of remote SSH machines (e.g., Mac Studio, Linux GPU server). Tasks run in detached background runners so closing your browser or restarting the server never kills running work.
- **Coding Projects & Pure Chat Modes**: Bind tabs to local/remote project directories for full coding, or open a **Pure Chat** tab (read-only, no directory bound) for quick brainstorming.
- **Cross-Machine File & Image Preview**: Click any `file://` path chip in AI replies to inspect text/code, PDFs, directories, or zoomable images across machines — protected by strict `realpath` boundary checks.
- **Workstation Stats & Shareable Card**: Track AI turns, concurrency speedup, active hours, and 30-day trends, and export high-res PNG share cards with automatic project-name masking.
- **Built for Safe Remote Access**: Binds only to `127.0.0.1` (and optional Tailscale IPv4). Set an optional **Remote Access Passcode** in Settings: local `127.0.0.1` stays passwordless while remote devices unlock once into a 30-day `HttpOnly` session cookie.

---

## Quick Start

### Prerequisites
- **macOS** or **Linux**
- **Node.js 24+** (zero third-party runtime npm dependencies)
- At least **one** official AI CLI installed and signed in (or a local Ollama / OpenAI-compatible API):
  - Claude Code: `npm install -g @anthropic-ai/claude-code`
  - Codex CLI: `npm install -g @openai/codex`
  - Gemini CLI (`agy` / Antigravity CLI)

### Run Locally
```bash
git clone https://github.com/gaoshaoxing/trioflex.git
cd trioflex
npm start
```
Open **http://127.0.0.1:3456** in your browser. Click **Settings** in the top-right corner to inspect detected CLIs, switch language (`English` / `简体中文`), add custom models (Ollama / DeepSeek / OpenRouter), configure remote SSH machines, or set an optional remote access passcode.

### Official Free Companion Apps
- **macOS Desktop App (1.5 MB Universal)**: [Download signed & notarized `Trioflex-v1.0.0-macOS-universal.dmg`](https://github.com/gaoshaoxing/trioflex/releases/download/v1.0.0/Trioflex-v1.0.0-macOS-universal.dmg) (Apple Silicon & Intel, includes embedded local engine).
- **iOS Companion App**: Native iPhone/iPad app for on-the-go approvals, notifications, and handoffs (TestFlight opening soon).

---

## Security & Privacy

- **Zero Cloud Relay**: All transcripts, stats, uploads, and settings stay locally in `~/.trioflex-data/`.
- **Strict File Sandbox**: Local and remote file previews verify `realpath` against allowlisted roots and block sensitive directories (`.ssh`, `.aws`, `.gnupg`, `.env`, etc.) before reading.
- **Remote Passcode**: Loopback stays frictionless; remote HTTP/SSE access can be gated by passcode (`accessToken` in `config.json` or `TRIO_ACCESS_TOKEN`).

---

## Development & Testing

```bash
# Run full unit & integration test suite
npm test

# Run pre-publish privacy & hygiene audit
npm run audit:privacy
```

---

## Sponsors & Commercial Support

TrioFlex is **free to download and use**. If TrioFlex saves your team hours every week or you'd like to reach developers running multi-AI coding workflows daily, see **[SPONSORS.md](./SPONSORS.md)** for sponsorship tiers and contact info.

---

## License

Core (`server/` + `web/`): [MIT](./LICENSE)
