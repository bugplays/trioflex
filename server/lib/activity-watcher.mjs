import { runShellOnMachine, shellQuote } from './env.mjs';
import { loadSessionHistory } from './history.mjs';

/**
 * 后台外部活动感知器：
 * 定期轻量检查已打开且绑定 sessionId 的 Tab 对应的本机/远端会话文件是否有新写入。
 * - 若文件持续增长：标记为 externalRunning（前端 Tab 亮橙色呼吸）
 * - 若活跃后连续静默超过 settleMs：自动拉取最新历史记录并广播完成（前端亮绿灯提醒查看）
 */
export class ActivityWatcher {
  constructor({ store, runManager, intervalMs = 6000, settleMs = 18_000 } = {}) {
    this.store = store;
    this.runManager = runManager;
    this.intervalMs = intervalMs;
    this.settleMs = settleMs;
    this.timer = null;
    this.inFlight = false;
    this.snapshots = new Map(); // tabId -> { mtimeMs, size, lastChangedAt, active }
    this.externalRunning = new Set(); // tabId
  }

  getExternalRunningIds() {
    return [...this.externalRunning];
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick() {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const state = this.store.getState();
      const targetsByMachine = { studio: [], mini: [] };

      for (const provider of ['gemini', 'claude']) {
        for (const tab of state.tabs?.[provider] || []) {
          if (!tab.sessionId) continue;
          // Trio 自己正在跑的 Tab 由 RunManager 直接管理
          if (this.runManager.activeRuns.has(tab.id)) {
            if (this.externalRunning.delete(tab.id)) {
              this.runManager.broadcast('external_activity', { tabId: tab.id, active: false, completed: false });
            }
            continue;
          }
          if (targetsByMachine[tab.machine]) {
            targetsByMachine[tab.machine].push(tab);
          }
        }
      }

      await Promise.all(
        Object.entries(targetsByMachine)
          .filter(([, list]) => list.length > 0)
          .map(([machine, list]) => this._pollMachine(machine, list)),
      );
    } finally {
      this.inFlight = false;
    }
  }

  async _pollMachine(machine, tabs) {
    const payload = tabs.map((t) => ({
      tabId: t.id,
      provider: t.provider,
      sessionId: t.sessionId,
      cwd: t.mode === 'chat' ? '/tmp' : t.projectPath,
    }));

    const py = `
import json, os, re, sys
items = json.loads(sys.argv[1])
out = {}
for it in items:
    tid = it["tabId"]
    prov = it["provider"]
    sid = it["sessionId"]
    if not re.match(r"^[a-zA-Z0-9_-]+$", sid):
        continue
    fp = None
    if prov == "gemini":
        cand = os.path.expanduser(f"~/.gemini/antigravity-cli/brain/{sid}/.system_generated/logs/transcript.jsonl")
        if os.path.isfile(cand):
            fp = cand
    elif prov == "claude":
        cwd = it.get("cwd") or ""
        for p in [cwd, os.path.realpath(cwd) if cwd else ""]:
            if not p: continue
            enc = re.sub(r"[^a-zA-Z0-9-]", "-", p)
            cand = os.path.expanduser(f"~/.claude/projects/{enc}/{sid}.jsonl")
            if os.path.isfile(cand):
                fp = cand
                break
    if fp:
        st = os.stat(fp)
        out[tid] = {"mtimeMs": int(st.st_mtime * 1000), "size": st.st_size}
print(json.dumps(out))
`;
    const res = await runShellOnMachine(machine, `python3 -c ${shellQuote(py)} ${shellQuote(JSON.stringify(payload))}`, {
      timeoutMs: 8000,
    }).catch(() => ({ code: 1, stdout: '' }));

    if (res.code !== 0 || !res.stdout) return;
    let stats;
    try {
      stats = JSON.parse(res.stdout);
    } catch {
      return;
    }

    const now = Date.now();
    for (const tab of tabs) {
      const info = stats[tab.id];
      if (!info) continue;
      await this.evaluateTabStat(tab, info, now);
    }
  }

  async evaluateTabStat(tab, info, now = Date.now()) {
    const prev = this.snapshots.get(tab.id);
    if (!prev) {
      // 首次采样：若文件就在最近 12 秒内刚被改写过，立刻判定为后台运行中
      const recentlyModified = now - info.mtimeMs >= -5000 && now - info.mtimeMs <= 12_000;
      this.snapshots.set(tab.id, {
        mtimeMs: info.mtimeMs,
        size: info.size,
        lastChangedAt: recentlyModified ? now : 0,
        active: recentlyModified,
      });
      if (recentlyModified) {
        this.externalRunning.add(tab.id);
        this.runManager.broadcast('external_activity', {
          tabId: tab.id,
          provider: tab.provider,
          active: true,
        });
      }
      return;
    }

    const changed = info.size > prev.size || info.mtimeMs > prev.mtimeMs;
    if (changed) {
      prev.mtimeMs = info.mtimeMs;
      prev.size = info.size;
      prev.lastChangedAt = now;
      if (!prev.active) {
        prev.active = true;
        this.externalRunning.add(tab.id);
        this.runManager.broadcast('external_activity', {
          tabId: tab.id,
          provider: tab.provider,
          active: true,
        });
      }
      return;
    }

    // 之前活跃、现在连续静默超过 settleMs：认为后台任务告一段落，自动同步最新历史并亮绿灯
    if (prev.active && now - prev.lastChangedAt >= this.settleMs) {
      prev.active = false;
      this.externalRunning.delete(tab.id);
      let messages = null;
      try {
        // 如果此刻 Trioflex 已经接管运行，绝不覆盖正在流式生成的消息
        if (this.runManager.activeRuns.has(tab.id)) {
          return;
        }
        const hist = await loadSessionHistory({
          provider: tab.provider,
          machine: tab.machine,
          projectPath: tab.mode === 'chat' ? '/tmp' : tab.projectPath,
          sessionId: tab.sessionId,
        });
        // 异步拉取完成后再次确认，防止竞态覆盖 Trioflex 正在跑的会话或报错/中断气泡
        if (this.runManager.activeRuns.has(tab.id)) {
          return;
        }
        if (hist.length > 0) {
          const existing = this.store.getTranscript(tab.id) || [];
          const lastHist = hist[hist.length - 1];
          const lastExisting = existing[existing.length - 1];
          const wouldEraseAssistant =
            lastHist?.role === 'user' &&
            lastExisting?.role === 'assistant' &&
            existing.length >= hist.length;
          if (!wouldEraseAssistant) {
            this.store.saveTranscript(tab.id, hist);
            messages = hist;
          }
        }
      } catch {}
      this.runManager.broadcast('external_activity', {
        tabId: tab.id,
        provider: tab.provider,
        active: false,
        completed: true,
        messages,
      });
    }
  }
}
