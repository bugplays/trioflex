import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, readJsonSafe } from './detached-process.mjs';
import { getProvider } from './providers.mjs';
import { appendRunStatRecord } from './stats.mjs';

const DEFAULT_RESUME_PROMPT =
  '上次会话因 Trioflex 服务重启中断了，请先检查当前进展，接着继续完成刚才未完成的任务。';

export function sanitizeReplyTo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const excerpt = String(raw.excerpt || '').trim().slice(0, 600);
  if (!excerpt) return null;
  const messageId = raw.messageId ? String(raw.messageId).trim().slice(0, 80) : null;
  const role = raw.role === 'user' ? 'user' : 'assistant';
  return { messageId, role, excerpt };
}

export function buildPromptWithReplyTo(prompt, replyTo) {
  const clean = sanitizeReplyTo(replyTo);
  if (!clean) return prompt;
  const quoted = clean.excerpt
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
  const who = clean.role === 'user' ? '我之前发过的一条消息' : '你之前回复的一条消息';
  return `[引用回复${who}，请基于这段上文继续处理]\n${quoted}\n\n我的新回复：\n${prompt}`;
}

/**
 * 统一运行管理器：
 * - 维护所有正在后台运行的 Tab 任务（切 Tab / 关浏览器 / 合上盖子 / Trioflex 服务重启均不中断）
 * - 每个会话回合输出落盘到 <dataDir>/runs/<runId>/，服务重启后自动重连存活进程继续流式读取
 * - 若会话进程在重启时确实已丢失，自动标明「服务重启，会话中断」并支持一键续接
 * - 支持每个 Tab 的待发送消息队列与「立即插队转向」
 * - 广播 SSE 事件给所有在线浏览器客户端 & 管理审批队列
 */
export class RunManager {
  constructor(store) {
    this.store = store;
    this.runsDir = path.join(store.dataDir, 'runs');
    this.queuesFile = path.join(this.runsDir, 'queues.json');
    fs.mkdirSync(this.runsDir, { recursive: true, mode: 0o700 });
    this.activeRuns = new Map(); // tabId -> runContext
    this.queues = new Map(); // tabId -> QueueItem[]
    this.sseClients = new Set(); // Set<ServerResponse>
  }

  addSseClient(res) {
    this.sseClients.add(res);
    res.on('close', () => {
      this.sseClients.delete(res);
    });
  }

  broadcast(eventName, payload) {
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(chunk);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  getQueue(tabId) {
    return this.queues.get(tabId) || [];
  }

  _persistQueues() {
    try {
      const obj = {};
      for (const [tabId, list] of this.queues.entries()) {
        if (Array.isArray(list) && list.length > 0) {
          obj[tabId] = list;
        }
      }
      atomicWriteJson(this.queuesFile, obj);
    } catch {}
  }

  _loadPersistedQueues() {
    const raw = readJsonSafe(this.queuesFile);
    if (!raw || typeof raw !== 'object') return;
    for (const [tabId, list] of Object.entries(raw)) {
      if (!Array.isArray(list) || list.length === 0) continue;
      const found = this.store.findTab(tabId);
      if (found && !found.closed) {
        this.queues.set(tabId, list);
      }
    }
  }

  _setQueue(tabId, list) {
    if (!list.length) {
      this.queues.delete(tabId);
    } else {
      this.queues.set(tabId, list);
    }
    this._persistQueues();
    this.broadcast('queue_updated', { tabId, queue: list });
  }

  _runDir(runId) {
    const safe = String(runId).replace(/[^a-zA-Z0-9_-]/g, '');
    return path.join(this.runsDir, safe);
  }

  _writeRunMeta(runDir, meta) {
    try {
      atomicWriteJson(path.join(runDir, 'meta.json'), meta);
    } catch {}
  }

  _updateRunMeta(runDir, patch) {
    try {
      const metaPath = path.join(runDir, 'meta.json');
      const existing = readJsonSafe(metaPath);
      if (!existing) return;
      atomicWriteJson(metaPath, { ...existing, ...patch });
    } catch {}
  }

  getActiveRunSnapshot(tabId) {
    const run = this.activeRuns.get(tabId);
    const queue = this.getQueue(tabId);
    if (!run && !queue.length) return null;
    if (!run) {
      return { running: false, tabId, queue };
    }
    return {
      running: true,
      runId: run.runId,
      tabId: run.tabId,
      assistantMessageId: run.assistantMessageId,
      text: run.text,
      tools: run.tools,
      approvals: [...run.approvals.values()],
      queue,
      startedAt: run.startedAt,
      lastActivityAt: run.lastActivityAt || run.startedAt,
      reattached: Boolean(run.reattached),
    };
  }

  getRunningSummary() {
    const out = {};
    for (const [tabId, run] of this.activeRuns.entries()) {
      out[tabId] = {
        runId: run.runId,
        pendingApprovals: run.approvals.size,
        queueLength: this.getQueue(tabId).length,
        startedAt: run.startedAt,
        lastActivityAt: run.lastActivityAt || run.startedAt,
        reattached: Boolean(run.reattached),
      };
    }
    return out;
  }

  enqueueMessage(tabId, { prompt, attachments = [], model = null, replyTo = null }) {
    const cleanReplyTo = sanitizeReplyTo(replyTo);
    const item = {
      id: `q_${crypto.randomBytes(4).toString('hex')}`,
      prompt,
      attachments,
      model,
      ...(cleanReplyTo ? { replyTo: cleanReplyTo } : {}),
      createdAt: new Date().toISOString(),
    };
    const next = [...this.getQueue(tabId), item];
    this._setQueue(tabId, next);
    return { queued: true, item, queue: next };
  }

  removeQueuedItem(tabId, itemId) {
    const current = this.getQueue(tabId);
    const next = current.filter((x) => x.id !== itemId);
    if (next.length === current.length) return false;
    this._setQueue(tabId, next);
    return true;
  }

  async steerQueuedItem(tabId, itemId) {
    if (!this.steeringItems) this.steeringItems = new Set();
    const lockKey = `${tabId}:${itemId}`;
    if (this.steeringItems.has(lockKey)) {
      return { ok: false, error: '该条消息正在插队处理中' };
    }
    const initial = this.getQueue(tabId);
    const targetItem = initial.find((x) => x.id === itemId);
    if (!targetItem) return { ok: false, error: '未找到该排队消息' };

    this.steeringItems.add(lockKey);
    try {
      const removeById = () => this.getQueue(tabId).filter((x) => x.id !== itemId);
      const run = this.activeRuns.get(tabId);

      // 如果当前已经不在跑了，直接发出去
      if (!run) {
        this._setQueue(tabId, removeById());
        const started = this.startTurn(tabId, targetItem);
        return { ok: true, mode: 'started', ...started };
      }

      // Codex 优先尝试原生 turn/steer（无缝插入当前正在跑的回合）
      if (typeof run.controller?.steer === 'function') {
        const steered = await run.controller.steer({
          prompt: buildPromptWithReplyTo(targetItem.prompt, targetItem.replyTo),
          attachments: targetItem.attachments || [],
        });
        if (steered) {
          this._setQueue(tabId, removeById());
          const cleanReplyTo = sanitizeReplyTo(targetItem.replyTo);
          const steeredMsg = this.store.appendMessage(tabId, {
            role: 'user',
            text: targetItem.prompt,
            steered: true,
            ...(cleanReplyTo ? { replyTo: cleanReplyTo } : {}),
            attachments: (targetItem.attachments || []).map((a) => ({
              id: a.id,
              filename: a.filename,
              originalName: a.originalName,
              mimeType: a.mimeType,
              isImage: a.isImage,
              previewUrl: a.previewUrl,
              targetPath: a.targetPath,
            })),
          });
          this.broadcast('user_steered', {
            tabId,
            provider: run.provider,
            runId: run.runId,
            message: steeredMsg,
          });
          return { ok: true, mode: 'native_steer' };
        }
        // 等待期间如果原回合已结束且该消息已被自动出队，不再重新塞回队列
        if (!this.getQueue(tabId).some((x) => x.id === itemId)) {
          return { ok: true, mode: 'already_dequeued' };
        }
        if (this.activeRuns.get(tabId) !== run) {
          this._setQueue(tabId, removeById());
          const started = this.startTurn(tabId, targetItem);
          return { ok: true, mode: 'started', ...started };
        }
      }

      // Claude / Gemini 或不支持原生 steer 时：插到最新队列队首并中止当前轮，onDone 后立即执行它
      const nextQueue = [targetItem, ...removeById()];
      this._setQueue(tabId, nextQueue);
      run.suppressAutoDequeue = false;
      run.preempting = true;
      run.controller?.stop?.();
      return { ok: true, mode: 'preempt' };
    } finally {
      this.steeringItems.delete(lockKey);
    }
  }

  _createRunCallbacks({ run, tabId, provider, assistantMessageId, runDir }) {
    const { runId } = run;
    return {
      onSessionId: (sessionId, meta = {}) => {
        const updatedTab = this.store.bindSession(tabId, sessionId);
        this._updateRunMeta(runDir, { sessionId });
        if (updatedTab && !meta.isReplay) {
          this.broadcast('tab_updated', { tab: updatedTab });
        }
      },
      onTextDelta: (delta, meta = {}) => {
        run.text += delta;
        if (!meta.isReplay) {
          run.lastActivityAt = new Date().toISOString();
          this.broadcast('text_delta', {
            tabId,
            runId,
            messageId: assistantMessageId,
            delta,
            lastActivityAt: run.lastActivityAt,
          });
        }
      },
      onTool: (tool, meta = {}) => {
        const existing = run.tools.find((t) => t.id === tool.id);
        if (existing) {
          Object.assign(existing, tool);
        } else {
          run.tools.push({
            id: tool.id,
            name: tool.name,
            status: tool.status || 'running',
            input: tool.input || null,
            output: '',
            startedAt: Date.now(),
          });
        }
        if (!meta.isReplay) {
          run.lastActivityAt = new Date().toISOString();
          this.broadcast('tool_update', {
            tabId,
            runId,
            messageId: assistantMessageId,
            tools: run.tools,
            lastActivityAt: run.lastActivityAt,
          });
        }
      },
      onToolOutputDelta: ({ id, delta }, meta = {}) => {
        const existing = run.tools.find((t) => t.id === id);
        if (existing && delta) {
          existing.output = `${existing.output || ''}${delta}`.slice(-1200);
          if (!meta.isReplay) {
            run.lastActivityAt = new Date().toISOString();
            this.broadcast('tool_update', {
              tabId,
              runId,
              messageId: assistantMessageId,
              tools: run.tools,
              lastActivityAt: run.lastActivityAt,
            });
          }
        }
      },
      onToolResult: (res, meta = {}) => {
        const existing = run.tools.find((t) => t.id === res.id);
        if (existing) {
          existing.status = res.status || 'done';
          if (res.output) existing.output = res.output;
          if (typeof res.durationSec === 'number') existing.durationSec = res.durationSec;
          else if (existing.startedAt && !meta.isReplay) {
            existing.durationSec = Number(((Date.now() - existing.startedAt) / 1000).toFixed(2));
          }
        } else {
          run.tools.push({
            id: res.id || `tool_${Date.now()}`,
            name: res.name || 'tool',
            status: res.status || 'done',
            output: res.output || '',
            durationSec: res.durationSec,
          });
        }
        if (!meta.isReplay) {
          run.lastActivityAt = new Date().toISOString();
          this.broadcast('tool_update', {
            tabId,
            runId,
            messageId: assistantMessageId,
            tools: run.tools,
            lastActivityAt: run.lastActivityAt,
          });
        }
      },
      onApprovalRequest: (approval, meta = {}) => {
        run.approvals.set(approval.approvalId, approval);
        if (!meta.isReplay) {
          run.lastActivityAt = new Date().toISOString();
          this.broadcast('approval_request', {
            tabId,
            runId,
            approval,
          });
        }
      },
      onQuotaUpdated: (quotaProvider, quota) => {
        this.broadcast('quota_updated', { provider: quotaProvider, quota });
      },
      onReplayComplete: () => {
        // 将已从日志文件回放出的中间文本/工具同步到 transcript，确保刷新页面或重连时立即可见
        this.store.updateMessage(tabId, assistantMessageId, {
          text: run.text,
          tools: run.tools,
          status: 'running',
        });
      },
      onDone: ({ status, error, finalText, interruptedByRestart = false, interruptReason = null }) => {
        if (this.activeRuns.get(tabId) === run) {
          this.activeRuns.delete(tabId);
        }
        const finalStatus = status || 'completed';
        const finishedAt = new Date().toISOString();
        const text = run.text || finalText || '';
        const msgPatch = {
          text,
          tools: run.tools,
          status: finalStatus,
          error: error || null,
          finishedAt,
        };
        if (interruptedByRestart) {
          msgPatch.interruptedByRestart = true;
          msgPatch.interruptReason = interruptReason || '服务重启，会话中断';
        }
        const saved = this.store.updateMessage(tabId, assistantMessageId, msgPatch);

        this._updateRunMeta(runDir, {
          status: finalStatus,
          error: error || null,
          interruptedByRestart: Boolean(interruptedByRestart),
          interruptReason: interruptReason || null,
          finishedAt,
        });

        const foundTab = this.store.findTab(tabId)?.tab;
        appendRunStatRecord(this.store.dataDir, {
          id: runId,
          tabId,
          provider,
          machine: foundTab?.machine || 'local',
          cwd: foundTab?.mode === 'chat' ? '/tmp' : foundTab?.projectPath || '',
          projectTitle: foundTab?.title || '',
          startedAt: run.startedAt,
          finishedAt,
          toolsCount: (run.tools || []).length,
          status: finalStatus,
        });

        const queued = this.getQueue(tabId);
        const shouldContinue = queued.length > 0 && !run.suppressAutoDequeue && !interruptedByRestart;

        this.broadcast('run_done', {
          tabId,
          provider,
          runId,
          message: saved,
          status: finalStatus,
          error: error || null,
          interruptedByRestart: Boolean(interruptedByRestart),
          interruptReason: interruptReason || null,
          hasMoreQueued: shouldContinue,
        });

        if (shouldContinue) {
          const [nextItem, ...rest] = queued;
          this._setQueue(tabId, rest);
          setImmediate(() => {
            try {
              this.startTurn(tabId, nextItem);
            } catch (err) {
              console.error('自动出队发送失败:', err);
            }
          });
        }
      },
    };
  }

  startTurn(tabId, { prompt, attachments = [], model = null, replyTo = null }) {
    const found = this.store.findTab(tabId);
    if (!found || found.closed) {
      throw new Error('项目 Tab 不存在或已关闭');
    }

    const cleanReplyTo = sanitizeReplyTo(replyTo);

    // 如果正在运行，自动排入队列逐条处理
    if (this.activeRuns.has(tabId)) {
      return this.enqueueMessage(tabId, { prompt, attachments, model, replyTo: cleanReplyTo });
    }

    const tab = found.tab;
    const effectiveModel = model || tab.model;
    if (effectiveModel && effectiveModel !== tab.model) {
      this.store.updateTab(tabId, { model: effectiveModel });
    }

    const userMsg = this.store.appendMessage(tabId, {
      role: 'user',
      text: prompt,
      ...(cleanReplyTo ? { replyTo: cleanReplyTo } : {}),
      attachments: attachments.map((a) => ({
        id: a.id,
        filename: a.filename,
        originalName: a.originalName,
        mimeType: a.mimeType,
        isImage: a.isImage,
        previewUrl: a.previewUrl,
        targetPath: a.targetPath,
      })),
    });

    const assistantMsg = this.store.appendMessage(tabId, {
      role: 'assistant',
      text: '',
      tools: [],
      status: 'running',
      model: effectiveModel,
    });

    const runId = `run_${crypto.randomBytes(5).toString('hex')}`;
    const runDir = this._runDir(runId);
    const startedAt = new Date().toISOString();

    const run = {
      runId,
      runDir,
      tabId,
      provider: tab.provider,
      assistantMessageId: assistantMsg.id,
      text: '',
      tools: [],
      approvals: new Map(),
      startedAt,
      controller: null,
      suppressAutoDequeue: false,
      preempting: false,
      reattached: false,
    };

    const isChatMode = tab.mode === 'chat';
    const effectiveCwd = isChatMode ? '/tmp' : tab.projectPath;
    const meta = {
      runId,
      tabId,
      provider: tab.provider,
      machine: tab.machine,
      mode: isChatMode ? 'chat' : 'project',
      cwd: effectiveCwd,
      model: effectiveModel,
      sessionId: tab.sessionId || null,
      userMessageId: userMsg.id,
      assistantMessageId: assistantMsg.id,
      startedAt,
      runnerPid: null,
      isRemote: false,
      status: 'running',
    };
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    this._writeRunMeta(runDir, meta);

    this.activeRuns.set(tabId, run);

    this.broadcast('run_started', {
      tabId,
      provider: tab.provider,
      runId,
      userMessage: userMsg,
      assistantMessage: assistantMsg,
    });

    const callbacks = this._createRunCallbacks({
      run,
      tabId,
      provider: tab.provider,
      assistantMessageId: assistantMsg.id,
      runDir,
    });

    const historyMessages =
      tab.provider === 'custom'
        ? this.store
            .getTranscript(tabId)
            .filter((m) => m.id !== userMsg.id && m.id !== assistantMsg.id)
        : [];
    const effectivePrompt = buildPromptWithReplyTo(prompt, cleanReplyTo);
    const opts = {
      runDir,
      machine: tab.machine,
      cwd: effectiveCwd,
      mode: isChatMode || tab.provider === 'custom' ? 'chat' : 'project',
      model: effectiveModel,
      sessionId: tab.sessionId,
      prompt: effectivePrompt,
      attachments,
      historyMessages,
      dataDir: this.store.dataDir,
      startedAt,
      callbacks,
    };

    try {
      const providerDef = getProvider(tab.provider);
      if (!providerDef) {
        throw new Error(`Unsupported provider: ${tab.provider}`);
      }
      run.controller = providerDef.startRun(opts);
      if (run.controller) {
        this._updateRunMeta(runDir, {
          runnerPid: run.controller.runnerPid || null,
          isRemote: Boolean(run.controller.isRemote),
        });
      }
    } catch (err) {
      callbacks.onDone({ status: 'error', error: err.message });
    }

    return { queued: false, runId, userMessage: userMsg, assistantMessage: assistantMsg };
  }

  /**
   * 服务启动时扫描 <dataDir>/runs/，自动重连仍在运行（或在重启窗口内刚结束）的会话进程；
   * 若进程确实已消失，则回放已落盘输出与 sessionId，并把对应消息标为「服务重启，会话中断」。
   */
  recoverRuns() {
    this._loadPersistedQueues();
    const summary = { reattached: [], completed: [], interrupted: [] };
    const liveAssistantMessageIds = new Set();

    let entries = [];
    try {
      entries = fs.readdirSync(this.runsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      this.store.cleanupStaleRunningMessages(liveAssistantMessageIds);
      return summary;
    }

    const candidates = [];
    for (const ent of entries) {
      const runDir = path.join(this.runsDir, ent.name);
      const meta = readJsonSafe(path.join(runDir, 'meta.json'));
      if (!meta || meta.status !== 'running') continue;
      candidates.push({ runDir, meta });
    }

    candidates.sort((a, b) => String(a.meta.startedAt || '').localeCompare(String(b.meta.startedAt || '')));

    for (const { runDir, meta } of candidates) {
      const found = this.store.findTab(meta.tabId);
      if (!found || found.closed) {
        this._updateRunMeta(runDir, { status: 'orphaned', finishedAt: new Date().toISOString() });
        continue;
      }

      if (this.activeRuns.has(meta.tabId)) {
        // 同一 Tab 只接管最新一条活跃运行
        this._updateRunMeta(runDir, { status: 'interrupted', finishedAt: new Date().toISOString() });
        continue;
      }

      const run = {
        runId: meta.runId,
        runDir,
        tabId: meta.tabId,
        provider: meta.provider,
        assistantMessageId: meta.assistantMessageId,
        text: '',
        tools: [],
        approvals: new Map(),
        startedAt: meta.startedAt || new Date().toISOString(),
        controller: null,
        suppressAutoDequeue: false,
        preempting: false,
        reattached: true,
      };
      this.activeRuns.set(meta.tabId, run);

      const callbacks = this._createRunCallbacks({
        run,
        tabId: meta.tabId,
        provider: meta.provider,
        assistantMessageId: meta.assistantMessageId,
        runDir,
      });

      const attachOpts = {
        runDir,
        machine: meta.machine || found.tab.machine,
        meta,
        callbacks,
      };

      try {
        const providerDef = getProvider(meta.provider);
        if (providerDef?.attachRun) {
          run.controller = providerDef.attachRun(attachOpts);
        } else {
          callbacks.onDone({
            status: 'interrupted',
            interruptedByRestart: true,
            interruptReason: '服务重启，会话中断',
          });
        }
      } catch (err) {
        callbacks.onDone({
          status: 'interrupted',
          error: err.message,
          interruptedByRestart: true,
          interruptReason: '服务重启，会话中断',
        });
      }

      if (this.activeRuns.get(meta.tabId) === run) {
        liveAssistantMessageIds.add(meta.assistantMessageId);
        summary.reattached.push(meta.runId);
      } else {
        const updatedMeta = readJsonSafe(path.join(runDir, 'meta.json'));
        if (updatedMeta?.status === 'completed') {
          summary.completed.push(meta.runId);
        } else {
          summary.interrupted.push(meta.runId);
        }
      }
    }

    // 兜底：清理历史遗留或无 runs/ 记录的孤立 running 消息，统一标为「服务重启，会话中断」
    this.store.cleanupStaleRunningMessages(liveAssistantMessageIds);
    this._pruneOldRunDirs();
    return summary;
  }

  _pruneOldRunDirs(maxAgeMs = 7 * 24 * 60 * 60 * 1000, maxKeep = 200) {
    try {
      const now = Date.now();
      const finished = [];
      for (const ent of fs.readdirSync(this.runsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const runDir = path.join(this.runsDir, ent.name);
        const meta = readJsonSafe(path.join(runDir, 'meta.json'));
        if (meta?.status === 'running') continue;
        const ts = Date.parse(meta?.finishedAt || meta?.startedAt || '') || fs.statSync(runDir).mtimeMs;
        finished.push({ runDir, ts });
      }
      finished.sort((a, b) => b.ts - a.ts);
      finished.forEach((item, idx) => {
        if (idx >= maxKeep || now - item.ts > maxAgeMs) {
          fs.rmSync(item.runDir, { recursive: true, force: true });
        }
      });
    } catch {}
  }

  /**
   * 对因服务重启中断的会话执行一键续聊（自动通过 claude --resume / agy --conversation / codex thread/resume 续接）
   */
  resumeInterruptedTab(tabId, { prompt = null } = {}) {
    const found = this.store.findTab(tabId);
    if (!found || found.closed) {
      const err = new Error('项目 Tab 不存在或已关闭');
      err.statusCode = 404;
      throw err;
    }
    if (this.activeRuns.has(tabId)) {
      const err = new Error('当前 Tab 正在运行，无需重复续接');
      err.statusCode = 409;
      throw err;
    }

    const tab = found.tab;
    const messages = this.store.getTranscript(tabId);
    let interruptedIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === 'assistant' && m.status === 'interrupted') {
        interruptedIdx = i;
        break;
      }
    }

    let prevUserMsg = null;
    if (interruptedIdx >= 0) {
      for (let i = interruptedIdx - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
          prevUserMsg = messages[i];
          break;
        }
      }
      this.store.updateMessage(tabId, messages[interruptedIdx].id, {
        resumed: true,
        resumedAt: new Date().toISOString(),
      });
    }

    const customPrompt = typeof prompt === 'string' ? prompt.trim() : '';
    const hasSession = Boolean(tab.sessionId);
    const effectivePrompt =
      customPrompt || (hasSession ? DEFAULT_RESUME_PROMPT : prevUserMsg?.text || DEFAULT_RESUME_PROMPT);
    const attachments = !customPrompt && !hasSession && Array.isArray(prevUserMsg?.attachments)
      ? prevUserMsg.attachments
      : [];

    const started = this.startTurn(tabId, {
      prompt: effectivePrompt,
      attachments,
      model: tab.model,
    });

    return {
      ...started,
      resumedSessionId: tab.sessionId || null,
    };
  }

  stopTurn(tabId) {
    const run = this.activeRuns.get(tabId);
    if (!run) return false;
    // 用户主动点停止时暂停自动继续出队（保留队列里的条目，让用户自行决定删或发）
    run.suppressAutoDequeue = true;
    run.controller?.stop?.();
    return true;
  }

  /**
   * 主服务关闭/重启时脱离所有文件监听与定时器，但保持已脱离的会话子进程继续运行
   */
  detachAll() {
    for (const run of this.activeRuns.values()) {
      try {
        run.controller?.detach?.();
      } catch {}
    }
    this.activeRuns.clear();
  }

  resolveApproval(tabId, approvalId, decision) {
    const run = this.activeRuns.get(tabId);
    if (!run || !run.controller?.resolveApproval) return false;
    const ok = run.controller.resolveApproval(approvalId, decision);
    if (ok) {
      run.approvals.delete(approvalId);
      this.broadcast('approval_resolved', { tabId, runId: run.runId, approvalId, decision });
    }
    return ok;
  }
}
