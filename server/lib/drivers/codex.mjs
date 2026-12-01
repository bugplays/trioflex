import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import {
  RunLogTailer,
  launchDetachedRun,
  readRunCommands,
} from '../detached-process.mjs';
import { spawnOnMachine } from '../env.mjs';

async function withCodexAppServer(machine, query, { dataDir, timeoutMs = 15_000, command = 'codex' } = {}) {
  const { child } = spawnOnMachine(machine, '/tmp', command, ['app-server'], { dataDir });
  const lines = createInterface({ input: child.stdout });
  let nextId = 1;
  let pending;
  let failure;

  const fail = (error) => {
    failure ??= error;
    pending?.reject(failure);
    pending = null;
  };
  const timer = setTimeout(() => fail(new Error('Codex app-server 查询超时')), timeoutMs);
  const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
  const request = (method, params) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    const id = nextId++;
    pending = { id, resolve, reject };
    send({ id, method, params });
  });

  child.stderr.resume();
  child.stdin.on('error', fail);
  child.on('error', fail);
  child.on('close', () => fail(new Error('Codex app-server 提前退出')));
  lines.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!pending || message?.id !== pending.id) return;
    const { resolve, reject } = pending;
    pending = null;
    if (message.error) reject(new Error(message.error.message || 'Codex app-server 查询失败'));
    else resolve(message.result);
  });

  try {
    await request('initialize', { clientInfo: { name: 'trioflex', title: 'TrioFlex', version: '1.0.0' } });
    send({ method: 'initialized' });
    return await query(request);
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    child.kill('SIGTERM');
  }
}

export function codexRpcOnce(machine, method, params, timeoutMs) {
  return withCodexAppServer(machine, (request) => request(method, params), { timeoutMs });
}

export function listCodexModels(machine, { dataDir } = {}) {
  return withCodexAppServer(machine, async (request) => {
    const models = new Map();
    const seenCursors = new Set();
    let cursor = null;
    do {
      const page = await request('model/list', { limit: 100, includeHidden: false, cursor });
      if (!Array.isArray(page?.data)) throw new Error('Codex app-server 未返回模型列表');
      for (const item of page.data) {
        const id = typeof item?.model === 'string' ? item.model.trim() : '';
        if (!id || id === 'default' || item.hidden || models.has(id)) continue;
        const label = typeof item.displayName === 'string' ? item.displayName.trim() : '';
        models.set(id, { id, label: label || id });
      }
      cursor = page.nextCursor;
      if (cursor && seenCursors.has(cursor)) throw new Error('Codex app-server 重复返回模型分页游标');
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return [...models.values()];
  }, { dataDir, command: process.env.TRIO_CODEX_BIN || 'codex' });
}

/**
 * 解析 Codex app-server 单条通知，转换为统一的 Trio 渲染事件
 */
export function parseCodexNotification(msg) {
  if (!msg || !msg.method) return null;
  const p = msg.params || {};
  switch (msg.method) {
    case 'turn/started':
      return { kind: 'turn_started', turnId: p.turn?.id || null };
    case 'item/agentMessage/delta':
      return typeof p.delta === 'string' && p.delta ? { kind: 'text_delta', text: p.delta } : null;
    case 'item/started': {
      const item = p.item || {};
      if (item.type === 'commandExecution' || item.type === 'fileChange' || item.type === 'mcpToolCall') {
        return {
          kind: 'tool',
          id: item.id || `codex_${Date.now()}`,
          name:
            item.type === 'commandExecution'
              ? 'shell'
              : item.type === 'fileChange'
                ? 'edit_file'
                : item.tool || 'mcp_tool',
          status: 'running',
          input: item.command || item.changes || item.arguments || null,
        };
      }
      return null;
    }
    case 'item/commandExecution/outputDelta':
      return {
        kind: 'tool_output_delta',
        id: p.itemId,
        delta: p.delta || '',
      };
    case 'item/completed': {
      const item = p.item || {};
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        return { kind: 'assistant_snapshot', text: item.text };
      }
      if (item.type === 'commandExecution' || item.type === 'fileChange' || item.type === 'mcpToolCall') {
        return {
          kind: 'tool_result',
          id: item.id,
          status: item.status === 'failed' || item.exitCode > 0 ? 'error' : 'done',
          output: (item.aggregatedOutput || item.stderr || item.stdout || '').slice(0, 800),
        };
      }
      return null;
    }
    case 'turn/completed':
      return {
        kind: 'turn_completed',
        status: p.turn?.status || 'completed',
        error: p.turn?.error?.message || null,
      };
    case 'error':
      return {
        kind: 'error',
        error: p.error?.message || p.message || 'Codex 运行出错',
      };
    default:
      return null;
  }
}

function isCodexImageAttachment(att) {
  if (!att) return false;
  if (typeof att.isImage === 'boolean') return att.isImage;
  if (typeof att.mimeType === 'string' && att.mimeType.startsWith('image/')) return true;
  return /\.(png|jpe?g|webp|gif|bmp|heic)$/i.test(att.targetPath || att.filename || '');
}

function buildCodexTurnInput(text, attachments = []) {
  const valid = (attachments || []).filter((a) => a?.targetPath);
  const images = [];
  const files = [];
  for (const att of valid) {
    if (isCodexImageAttachment(att)) images.push(att);
    else files.push(att);
  }
  let finalText = text || '';
  if (files.length) {
    const lines = files.map((f) => `- ${f.targetPath}（文件附件：${f.originalName || f.filename || 'file'}）`);
    finalText = `${finalText ? `${finalText}\n\n` : ''}[用户附带了以下本地文件，请直接读取分析]\n${lines.join('\n')}`;
  }
  const input = [{ type: 'text', text: finalText }];
  for (const img of images) {
    input.push({ type: 'localImage', path: img.targetPath });
  }
  return input;
}

export function formatCodexApprovalRequest(req) {
  const p = req.params || {};
  const isFile = req.method === 'item/fileChange/requestApproval' || req.method === 'applyPatchApproval';
  return {
    rpcId: req.id,
    method: req.method,
    kind: isFile ? 'file_change' : 'command',
    title: isFile ? 'Codex 请求修改文件权限' : 'Codex 请求执行命令权限',
    command: p.command || null,
    cwd: p.cwd || p.grantRoot || null,
    reason: p.reason || null,
  };
}

function inspectCodexCommands(runDir) {
  const cmds = readRunCommands(runDir);
  const answeredRpcIds = new Set();
  let maxRpcId = 0;
  let turnStartSent = false;
  let stopped = false;

  for (const c of cmds) {
    if (c.type === 'signal') {
      stopped = true;
    } else if (c.type === 'stdin' && typeof c.data === 'string') {
      for (const ln of c.data.split(/\r?\n/)) {
        const t = ln.trim();
        if (!t) continue;
        try {
          const obj = JSON.parse(t);
          if (typeof obj.id === 'number' && obj.id > maxRpcId) {
            maxRpcId = obj.id;
          }
          if (obj.id !== undefined && obj.result !== undefined && obj.method === undefined) {
            answeredRpcIds.add(obj.id);
          }
          if (obj.method === 'turn/start') {
            turnStartSent = true;
          }
          if (obj.method === 'turn/interrupt') {
            stopped = true;
          }
        } catch {}
      }
    }
  }
  return { answeredRpcIds, maxRpcId, turnStartSent, stopped };
}

function createCodexController({
  runDir,
  runnerPid = null,
  isRemote = false,
  startedAt = null,
  initialSessionId = null,
  isReattach = false,
  callbacks,
  onStartHandshake = null,
}) {
  const cmdHistory = isReattach
    ? inspectCodexCommands(runDir)
    : { answeredRpcIds: new Set(), maxRpcId: 0, turnStartSent: false, stopped: false };

  let nextId = isReattach ? Math.max(cmdHistory.maxRpcId + 10, 100) : 1;
  const pending = new Map();
  const openApprovals = new Map(); // approvalId -> { rpcId, method }
  let threadId = initialSessionId || null;
  let turnId = null;
  let stderr = '';
  let finished = false;
  let receivedDelta = false;
  let lastSnapshot = '';
  let replayTerminalPayload = null;
  let terminateTimer = null;
  let stopGuardTimer = null;

  let tailer;

  const rejectAllPending = (reason) => {
    for (const [id, p] of pending.entries()) {
      pending.delete(id);
      try {
        p.reject(new Error(reason));
      } catch {}
    }
  };

  const finish = (payload, { terminateProcess = true } = {}) => {
    if (finished) return;
    finished = true;
    if (stopGuardTimer) {
      clearTimeout(stopGuardTimer);
      stopGuardTimer = null;
    }
    rejectAllPending('Codex 回合已结束');
    tailer?.detach();
    if (terminateProcess && tailer) {
      tailer.sendStdinEnd();
      terminateTimer = setTimeout(() => {
        tailer.forceTerminate('SIGTERM');
      }, 300);
      terminateTimer.unref?.();
    }
    callbacks.onDone?.(payload);
  };

  const sendRaw = (obj) => {
    if (finished || !tailer) return;
    tailer.sendStdin(`${JSON.stringify(obj)}\n`);
  };

  const request = (method, params = undefined, timeoutMs = 45_000) => {
    const id = nextId++;
    const payload = params === undefined ? { id, method } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Codex RPC 超时: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      sendRaw(payload);
    });
  };

  tailer = new RunLogTailer({
    runDir,
    runnerPid,
    startedAt,
    startupGraceMs: isReattach ? 0 : 3000,
    onStdoutLine: (line, { isReplay }) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      // 服务端发来的双向请求（权限审批等）
      if (msg.id !== undefined && msg.method !== undefined) {
        if (
          msg.method === 'item/commandExecution/requestApproval' ||
          msg.method === 'item/fileChange/requestApproval' ||
          msg.method === 'execCommandApproval' ||
          msg.method === 'applyPatchApproval'
        ) {
          if (isReplay && cmdHistory.answeredRpcIds.has(msg.id)) {
            return;
          }
          const approvalId = `apr_${crypto.randomBytes(4).toString('hex')}`;
          const detail = formatCodexApprovalRequest(msg);
          openApprovals.set(approvalId, { rpcId: msg.id, method: msg.method });
          callbacks.onApprovalRequest?.({ approvalId, ...detail }, { isReplay });
        } else if (!isReplay) {
          // 其他未处理请求安全回空，不阻塞进程
          sendRaw({ id: msg.id, result: {} });
        }
        return;
      }

      // Response
      if (msg.id !== undefined) {
        if (msg.result?.thread?.id) {
          threadId = msg.result.thread.id;
          if (isReplay) {
            callbacks.onSessionId?.(threadId, { isReplay: true });
          }
        }
        if (msg.result?.turn?.id) {
          turnId = msg.result.turn.id;
        }
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
        return;
      }

      // Notification
      const ev = parseCodexNotification(msg);
      if (!ev) return;
      if (ev.kind === 'turn_started' && ev.turnId) {
        turnId = ev.turnId;
      } else if (ev.kind === 'text_delta') {
        receivedDelta = true;
        callbacks.onTextDelta?.(ev.text, { isReplay });
      } else if (ev.kind === 'assistant_snapshot') {
        lastSnapshot = ev.text;
      } else if (ev.kind === 'tool') {
        callbacks.onTool?.(ev, { isReplay });
      } else if (ev.kind === 'tool_output_delta') {
        callbacks.onToolOutputDelta?.(ev, { isReplay });
      } else if (ev.kind === 'tool_result') {
        callbacks.onToolResult?.(ev, { isReplay });
      } else if (ev.kind === 'turn_completed') {
        if (!receivedDelta && lastSnapshot) {
          callbacks.onTextDelta?.(lastSnapshot, { isReplay });
        }
        const payload =
          ev.status === 'interrupted'
            ? { status: 'interrupted' }
            : ev.status === 'failed'
              ? { status: 'error', error: ev.error || 'Codex 回合执行失败' }
              : { status: 'completed', finalText: lastSnapshot || undefined };
        if (isReplay) {
          replayTerminalPayload = payload;
        } else {
          finish(payload);
        }
      } else if (ev.kind === 'error') {
        const payload = { status: 'error', error: ev.error };
        if (isReplay) {
          replayTerminalPayload = payload;
        } else {
          finish(payload);
        }
      }
    },
    onStderrChunk: (chunk) => {
      stderr += chunk.replace(/__TRIO_REMOTE_PID__=\d+\r?\n?/g, '');
    },
    onExit: (exitInfo) => {
      if (finished) return;
      if (exitInfo?.error) {
        finish({ status: 'error', error: `无法启动 codex app-server：${exitInfo.error}` }, { terminateProcess: false });
        return;
      }
      if (cmdHistory.stopped) {
        finish({ status: 'interrupted' }, { terminateProcess: false });
        return;
      }
      const baseMsg = stderr.trim() || `codex app-server 提前退出 (code ${exitInfo?.code ?? exitInfo?.signal ?? 'unknown'})`;
      const errorMsg = exitInfo?.code === 255 ? `远程 SSH 连接已断开（${baseMsg}）` : baseMsg;
      finish(
        {
          status: 'error',
          error: errorMsg,
        },
        { terminateProcess: false },
      );
    },
    onLost: () => {
      if (finished) return;
      if (!receivedDelta && lastSnapshot) {
        callbacks.onTextDelta?.(lastSnapshot, { isReplay: false });
      }
      finish(
        {
          status: 'interrupted',
          interruptedByRestart: isReattach,
          interruptReason: isReattach ? '服务重启，会话中断' : '会话进程意外退出',
        },
        { terminateProcess: false },
      );
    },
  });

  if (isReattach) {
    tailer.replayExisting();
    callbacks.onReplayComplete?.();
    if (replayTerminalPayload) {
      finish(replayTerminalPayload, { terminateProcess: true });
    } else {
      const st = tailer.checkStatusOnce();
      if (st === 'running') {
        if (!cmdHistory.turnStartSent) {
          // 服务在握手尚未发出 turn/start 的极短窗口内重启，收掉半成品进程并标为中断以支持一键续接
          finish(
            {
              status: 'interrupted',
              interruptedByRestart: true,
              interruptReason: '服务重启，会话中断',
            },
            { terminateProcess: true },
          );
        } else {
          tailer.startLive();
          // 若重启前已发出过停止请求，重新挂上 6 秒兜底超时防止永久卡在运行中
          if (cmdHistory.stopped && !stopGuardTimer) {
            stopGuardTimer = setTimeout(() => {
              finish({ status: 'interrupted' });
            }, 6000);
            stopGuardTimer.unref?.();
          }
        }
      }
    }
  } else {
    tailer.startLive();
    onStartHandshake?.({
      request,
      sendRaw,
      finish,
      getThreadId: () => threadId,
      setThreadId: (id) => {
        threadId = id;
      },
      setTurnId: (id) => {
        turnId = id;
      },
    });
  }

  return {
    runnerPid,
    isRemote,
    detach() {
      if (stopGuardTimer) {
        clearTimeout(stopGuardTimer);
        stopGuardTimer = null;
      }
      if (terminateTimer) {
        clearTimeout(terminateTimer);
        terminateTimer = null;
      }
      rejectAllPending('服务正在关闭，已脱离监听');
      tailer.detach();
    },
    stop() {
      if (threadId && turnId && !finished) {
        if (!stopGuardTimer) {
          // 兜底：若 turn/interrupt 成功返回但远端迟迟不发 turn/completed，6 秒后强制收尾避免界面卡死在运行中
          stopGuardTimer = setTimeout(() => {
            finish({ status: 'interrupted' });
          }, 6000);
          stopGuardTimer.unref?.();
        }
        request('turn/interrupt', { threadId, turnId }, 5000).catch(() => {
          finish({ status: 'interrupted' });
        });
      } else {
        finish({ status: 'interrupted' });
      }
    },
    async steer({ prompt: steerPrompt, attachments: steerAttachments = [] }) {
      if (!threadId || !turnId || finished) return false;
      const input = buildCodexTurnInput(steerPrompt, steerAttachments);
      try {
        await request('turn/steer', { threadId, expectedTurnId: turnId, input }, 10_000);
        return true;
      } catch {
        return false;
      }
    },
    resolveApproval(approvalId, decision) {
      const entry = openApprovals.get(approvalId);
      if (!entry) return false;
      openApprovals.delete(approvalId);
      const isV1 = entry.method === 'execCommandApproval' || entry.method === 'applyPatchApproval';
      if (isV1) {
        const v1Decision = decision === 'accept' || decision === 'acceptForSession' ? 'approved' : 'denied';
        sendRaw({ id: entry.rpcId, result: { decision: v1Decision } });
      } else {
        const valid = ['accept', 'acceptForSession', 'decline', 'cancel'].includes(decision) ? decision : 'decline';
        sendRaw({ id: entry.rpcId, result: { decision: valid } });
      }
      return true;
    },
  };
}

/**
 * 启动一次 Codex app-server 回合（支持 thread/start、thread/resume、双向审批、turn/interrupt、原生 localImage）
 */
export function startCodexRun({
  runDir,
  machine,
  cwd,
  mode = 'project',
  model,
  sessionId,
  prompt,
  attachments = [],
  approvalPolicy = 'on-request',
  startedAt = new Date().toISOString(),
  callbacks,
}) {
  const isChat = mode === 'chat';
  const selectedModel = model === 'default' ? null : model;
  const effectiveApprovalPolicy = isChat ? 'never' : approvalPolicy;
  const effectiveSandbox = isChat ? 'read-only' : 'workspace-write';
  const effectiveRunDir = runDir || fs.mkdtempSync(path.join(os.tmpdir(), 'trio-codex-'));
  const { runnerPid, isRemote } = launchDetachedRun({
    runDir: effectiveRunDir,
    machine,
    cwd,
    cmd: process.env.TRIO_CODEX_BIN || 'codex',
    args: ['app-server'],
    stdinMode: 'pipe',
  });

  return createCodexController({
    runDir: effectiveRunDir,
    runnerPid,
    isRemote,
    startedAt,
    initialSessionId: sessionId || null,
    isReattach: false,
    callbacks,
    onStartHandshake: ({ request, sendRaw, finish, getThreadId, setThreadId, setTurnId }) => {
      (async () => {
        try {
          await request('initialize', {
            clientInfo: { name: 'trioflex', title: 'TrioFlex Workspace', version: '1.0.0' },
          });
          sendRaw({ method: 'initialized' });

          let tid = getThreadId();
          const isFirstTurn = !tid;
          if (tid) {
            const res = await request('thread/resume', {
              threadId: tid,
              cwd,
              ...(selectedModel ? { model: selectedModel } : {}),
              approvalPolicy: effectiveApprovalPolicy,
              sandbox: effectiveSandbox,
            });
            tid = res?.thread?.id || tid;
          } else {
            const res = await request('thread/start', {
              cwd,
              ...(selectedModel ? { model: selectedModel } : {}),
              approvalPolicy: effectiveApprovalPolicy,
              sandbox: effectiveSandbox,
            });
            tid = res?.thread?.id;
          }
          if (tid) {
            setThreadId(tid);
            callbacks.onSessionId?.(tid, { isReplay: false });
          }

          const effectivePrompt =
            isChat && isFirstTurn
              ? `[纯聊天模式：未绑定项目目录，请直接回答问题，不要修改文件或执行命令]\n\n${prompt}`
              : prompt;
          const input = buildCodexTurnInput(effectivePrompt, attachments);
          const turnRes = await request('turn/start', { threadId: tid, input });
          if (turnRes?.turn?.id) {
            setTurnId(turnRes.turn.id);
          }
        } catch (err) {
          finish({ status: 'error', error: err.message });
        }
      })();
    },
  });
}

export function attachCodexRun({ runDir, meta = {}, callbacks }) {
  return createCodexController({
    runDir,
    runnerPid: meta.runnerPid || null,
    isRemote: Boolean(meta.isRemote),
    startedAt: meta.startedAt || null,
    initialSessionId: meta.sessionId || null,
    isReattach: true,
    callbacks,
  });
}
