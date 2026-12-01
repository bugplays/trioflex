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
import { isLocalMachine, sendInterruptOnMachine, spawnOnMachine } from '../env.mjs';
import { updateClaudeRateLimitFromEvent } from '../quotas.mjs';

/**
 * 解析单行 Claude `stream-json` 输出为统一的 Trio 事件数组
 */
export function parseClaudeStreamLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return [];
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const out = [];
  if (obj.session_id) {
    out.push({ kind: 'session', sessionId: obj.session_id });
  }

  const type = obj.type;
  if (type === 'rate_limit_event') {
    out.push({ kind: 'rate_limit', raw: obj });
    return out;
  }

  // Claude 双向权限审批请求（--permission-prompt-tool stdio）
  if (type === 'control_request' && obj.request?.subtype === 'can_use_tool') {
    const req = obj.request;
    const input = req.input && typeof req.input === 'object' ? req.input : {};
    const toolName = req.tool_name || req.display_name || 'Tool';
    const command =
      typeof input.command === 'string' && input.command
        ? input.command
        : typeof input.file_path === 'string' && input.file_path
          ? `${toolName}: ${input.file_path}`
          : JSON.stringify(input).slice(0, 260);
    out.push({
      kind: 'approval_request',
      requestId: obj.request_id,
      toolName,
      input,
      permissionSuggestions: Array.isArray(req.permission_suggestions) ? req.permission_suggestions : [],
      title: `Claude 请求使用 ${toolName}`,
      command,
      reason: req.description || req.decision_reason || '需要你的批准才能继续执行',
    });
    return out;
  }

  if (type === 'control_request' && obj.request_id) {
    out.push({
      kind: 'unknown_control_request',
      requestId: obj.request_id,
      subtype: obj.request?.subtype || 'unknown',
    });
    return out;
  }

  if (type === 'stream_event' && obj.event) {
    const ev = obj.event;
    if (ev.type === 'content_block_delta') {
      if (ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
        out.push({ kind: 'text_delta', text: ev.delta.text });
      } else if (ev.delta?.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') {
        out.push({ kind: 'thinking_delta', text: ev.delta.thinking });
      }
    }
    return out;
  }

  if (type === 'assistant' && Array.isArray(obj.message?.content)) {
    for (const block of obj.message.content) {
      if (block.type === 'tool_use') {
        out.push({
          kind: 'tool',
          id: block.id || `tool_${Date.now()}`,
          name: block.name || 'tool',
          status: 'running',
          input: block.input,
        });
      } else if (block.type === 'text' && block.text) {
        out.push({ kind: 'assistant_snapshot', text: block.text });
      }
    }
    return out;
  }

  if (type === 'user' && Array.isArray(obj.message?.content)) {
    for (const block of obj.message.content) {
      if (block.type === 'tool_result') {
        const preview =
          typeof block.content === 'string'
            ? block.content.slice(0, 600)
            : JSON.stringify(block.content || '').slice(0, 600);
        out.push({
          kind: 'tool_result',
          id: block.tool_use_id,
          status: block.is_error ? 'error' : 'done',
          output: preview,
        });
      }
    }
    return out;
  }

  if (type === 'result') {
    out.push({
      kind: 'result',
      isError: Boolean(obj.is_error),
      text: typeof obj.result === 'string' ? obj.result : '',
      usage: obj.usage || null,
    });
  }

  return out;
}

export function buildPromptWithAttachments(prompt, attachments = []) {
  if (!attachments.length) return prompt;
  const lines = attachments.map((a) => {
    const isImg =
      a.isImage !== undefined
        ? Boolean(a.isImage)
        : /\.(png|jpe?g|webp|gif|bmp|heic)$/i.test(a.originalName || a.filename || '');
    const kind = isImg ? '图片附件' : '文件附件';
    return `- ${a.targetPath}（${kind}：${a.originalName || a.filename}）`;
  });
  return `${prompt}\n\n[用户附带了以下本地文件/图片，请使用读文件或看图工具查看后再回答]\n${lines.join('\n')}`;
}

export const CHAT_MODE_SYSTEM_PROMPT =
  '当前为纯聊天（Chat）模式，未绑定任何代码项目目录。请直接以对话方式回答用户问题，不要读写或修改本地代码文件，也不要执行终端命令。';

export function buildClaudeArgs({ mode = 'project', model = null, sessionId = null, hasAttachments = false } = {}) {
  const isChat = mode === 'chat';
  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool',
    'stdio',
    '--permission-mode',
    isChat ? 'plan' : 'acceptEdits',
  ];
  if (isChat) {
    if (hasAttachments) {
      args.push('--tools', 'Read');
    } else {
      args.push('--tools', '');
    }
    args.push('--append-system-prompt', CHAT_MODE_SYSTEM_PROMPT);
  }
  if (model && model !== 'default') {
    args.push('--model', model);
  }
  if (sessionId) {
    args.push('--resume', sessionId);
  }
  return args;
}

export function listClaudeModels(machine, { dataDir } = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence', '--setting-sources', 'user',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--settings', '{"disableAllHooks":true}',
    ];
    const { child } = spawnOnMachine(machine, '/tmp', process.env.TRIO_CLAUDE_BIN || 'claude', args, { dataDir });
    const lines = createInterface({ input: child.stdout });
    const requestId = 'list-models';
    let settled = false;
    const finish = (error, models) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      child.kill('SIGTERM');
      if (error) {
        reject(error);
      } else {
        resolve(models);
      }
    };
    const timer = setTimeout(() => finish(new Error('Claude Code model list timed out')), 10_000);

    child.stderr.resume();
    child.stdin.on('error', () => finish(new Error('Could not query Claude Code models')));
    child.on('error', (error) => finish(error));
    child.on('close', () => finish(new Error('Claude Code exited before returning models')));
    lines.on('line', (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      const response = event?.response;
      if (event?.type !== 'control_response' || response?.request_id !== requestId) return;
      const options = response.response?.models;
      if (response.subtype !== 'success' || !Array.isArray(options)) {
        finish(new Error('Claude Code did not return a model list'));
        return;
      }
      const models = new Map();
      for (const option of options) {
        const id = typeof option?.value === 'string' ? option.value.trim() : '';
        if (!id || id === 'default' || models.has(id)) continue;
        const label = typeof option.displayName === 'string' ? option.displayName.trim() : '';
        models.set(id, { id, label: label || id });
      }
      finish(null, [...models.values()]);
    });

    // Initialize without sending a user message or creating a saved session.
    child.stdin.write(JSON.stringify({
      type: 'control_request', request_id: requestId, request: { subtype: 'initialize' },
    }) + '\n');
  });
}

function inspectClaudeCommands(runDir) {
  const cmds = readRunCommands(runDir);
  const answeredRequestIds = new Set();
  let stdinEnded = false;
  let stopped = false;

  for (const c of cmds) {
    if (c.type === 'stdin_end') {
      stdinEnded = true;
    } else if (c.type === 'signal') {
      stopped = true;
    } else if (c.type === 'stdin' && typeof c.data === 'string') {
      for (const ln of c.data.split(/\r?\n/)) {
        const t = ln.trim();
        if (!t) continue;
        try {
          const obj = JSON.parse(t);
          if (obj.type === 'control_response' && obj.response?.request_id) {
            answeredRequestIds.add(obj.response.request_id);
          }
        } catch {}
      }
    }
  }
  return { answeredRequestIds, stdinEnded, stopped };
}

function createClaudeController({
  runDir,
  machine,
  runnerPid = null,
  isRemote = false,
  startedAt = null,
  isReattach = false,
  callbacks,
}) {
  const cmdHistory = isReattach
    ? inspectClaudeCommands(runDir)
    : { answeredRequestIds: new Set(), stdinEnded: false, stopped: false };

  const openApprovals = new Map(); // approvalId -> { requestId, input, permissionSuggestions }
  const unansweredUnknownControls = [];
  let remotePid = null;
  let stderr = '';
  let stopped = cmdHistory.stopped;
  let stdinEnded = cmdHistory.stdinEnded;
  let receivedDelta = false;
  let lastSnapshot = '';
  let finalResultText = '';
  let resultIsError = false;
  let seenResult = false;
  let finished = false;
  let stopKillTimer = null;
  let resultCloseTimer = null;

  const clearTimers = () => {
    if (stopKillTimer) {
      clearTimeout(stopKillTimer);
      stopKillTimer = null;
    }
    if (resultCloseTimer) {
      clearTimeout(resultCloseTimer);
      resultCloseTimer = null;
    }
  };

  const finishOnce = (payload) => {
    if (finished) return;
    finished = true;
    clearTimers();
    callbacks.onDone?.(payload);
  };

  let tailer;

  const sendUnknownControlError = (ev) => {
    // 避免未实现的 control_request 让 Claude CLI 一直阻塞等待 stdin
    const payload = {
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: ev.requestId,
        error: `TrioFlex 暂不支持控制请求: ${ev.subtype}`,
      },
    };
    tailer.sendStdin(`${JSON.stringify(payload)}\n`);
  };

  const scheduleResultCloseTimer = () => {
    if (resultCloseTimer || finished) return;
    // 防止 Claude/SSH 在输出 result 后迟迟不退出导致界面卡死在「运行中」
    resultCloseTimer = setTimeout(() => {
      resultCloseTimer = null;
      if (finished) return;
      tailer.forceTerminate('SIGTERM');
      tailer.detach();
      const fallbackText = !receivedDelta ? finalResultText || lastSnapshot : '';
      if (fallbackText) {
        callbacks.onTextDelta?.(fallbackText, { isReplay: false });
      }
      if (stopped) {
        finishOnce({ status: 'interrupted' });
      } else if (resultIsError) {
        finishOnce({ status: 'error', error: (finalResultText || lastSnapshot || stderr || 'Claude 执行出错').trim() });
      } else {
        finishOnce({ status: 'completed', finalText: finalResultText || undefined });
      }
    }, 5_000);
    resultCloseTimer.unref?.();
  };

  tailer = new RunLogTailer({
    runDir,
    runnerPid,
    startedAt,
    startupGraceMs: isReattach ? 0 : 3000,
    onStdoutLine: (line, { isReplay }) => {
      const events = parseClaudeStreamLine(line);
      for (const ev of events) {
        if (ev.kind === 'session') {
          callbacks.onSessionId?.(ev.sessionId, { isReplay });
        } else if (ev.kind === 'rate_limit') {
          if (!isReplay) {
            const updated = updateClaudeRateLimitFromEvent(ev.raw);
            if (updated) {
              callbacks.onQuotaUpdated?.('claude', updated);
            }
          }
        } else if (ev.kind === 'approval_request') {
          if (isReplay && cmdHistory.answeredRequestIds.has(ev.requestId)) {
            continue;
          }
          const approvalId = `capr_${crypto.randomBytes(4).toString('hex')}`;
          openApprovals.set(approvalId, {
            requestId: ev.requestId,
            input: ev.input,
            permissionSuggestions: ev.permissionSuggestions,
          });
          callbacks.onApprovalRequest?.(
            {
              approvalId,
              kind: ev.toolName === 'Bash' ? 'command' : 'tool',
              title: ev.title,
              command: ev.command,
              reason: ev.reason,
            },
            { isReplay },
          );
        } else if (ev.kind === 'unknown_control_request') {
          if (isReplay) {
            if (!cmdHistory.answeredRequestIds.has(ev.requestId)) {
              unansweredUnknownControls.push(ev);
            }
          } else {
            sendUnknownControlError(ev);
          }
        } else if (ev.kind === 'text_delta') {
          receivedDelta = true;
          callbacks.onTextDelta?.(ev.text, { isReplay });
        } else if (ev.kind === 'tool') {
          callbacks.onTool?.(ev, { isReplay });
        } else if (ev.kind === 'tool_result') {
          callbacks.onToolResult?.(ev, { isReplay });
        } else if (ev.kind === 'assistant_snapshot') {
          lastSnapshot = ev.text;
        } else if (ev.kind === 'result') {
          seenResult = true;
          finalResultText = ev.text;
          resultIsError = Boolean(ev.isError);
          if (!isReplay) {
            if (!stdinEnded) {
              stdinEnded = true;
              tailer.sendStdinEnd();
            }
            scheduleResultCloseTimer();
          }
        }
      }
    },
    onStderrChunk: (chunk) => {
      const m = chunk.match(/__TRIO_REMOTE_PID__=(\d+)/);
      if (m) remotePid = Number(m[1]);
      stderr += chunk.replace(/__TRIO_REMOTE_PID__=\d+\r?\n?/g, '');
    },
    onExit: (exitInfo) => {
      if (finished) return;
      const fallbackText = !receivedDelta ? finalResultText || lastSnapshot : '';
      if (fallbackText) {
        callbacks.onTextDelta?.(fallbackText, { isReplay: false });
      }
      if (exitInfo?.error) {
        finishOnce({ status: 'error', error: `无法启动 Claude CLI：${exitInfo.error}` });
        return;
      }
      if (stopped) {
        finishOnce({ status: 'interrupted' });
        return;
      }
      if (resultIsError) {
        const msg = (
          finalResultText ||
          lastSnapshot ||
          stderr ||
          `Claude 执行出错 (code ${exitInfo?.code ?? exitInfo?.signal ?? 'unknown'})`
        ).trim();
        finishOnce({ status: 'error', error: msg });
        return;
      }
      if (exitInfo?.code !== 0) {
        const baseMsg = (
          finalResultText ||
          lastSnapshot ||
          stderr ||
          `进程异常退出 (code ${exitInfo?.code ?? exitInfo?.signal ?? 'unknown'})`
        ).trim();
        const msg = exitInfo?.code === 255 ? `远程 SSH 连接已断开（${baseMsg}）` : baseMsg;
        finishOnce({ status: 'error', error: msg });
        return;
      }
      finishOnce({ status: 'completed', finalText: finalResultText || undefined });
    },
    onLost: () => {
      if (finished) return;
      const fallbackText = !receivedDelta ? finalResultText || lastSnapshot : '';
      if (fallbackText) {
        callbacks.onTextDelta?.(fallbackText, { isReplay: false });
      }
      if (seenResult) {
        if (resultIsError) {
          finishOnce({ status: 'error', error: (finalResultText || lastSnapshot || stderr || 'Claude 执行出错').trim() });
        } else {
          finishOnce({ status: 'completed', finalText: finalResultText || undefined });
        }
        return;
      }
      finishOnce({
        status: 'interrupted',
        interruptedByRestart: isReattach,
        interruptReason: isReattach ? '服务重启，会话中断' : '会话进程意外退出',
      });
    },
  });

  if (isReattach) {
    tailer.replayExisting();
    if (seenResult && !stdinEnded) {
      stdinEnded = true;
      tailer.sendStdinEnd();
    }
    callbacks.onReplayComplete?.();
  }

  tailer.startLive();

  if (isReattach && !finished) {
    if (!seenResult && unansweredUnknownControls.length > 0) {
      for (const ev of unansweredUnknownControls) {
        sendUnknownControlError(ev);
      }
    }
    if (seenResult) {
      scheduleResultCloseTimer();
    }
  }

  return {
    runnerPid,
    isRemote,
    detach() {
      clearTimers();
      tailer.detach();
    },
    stop() {
      stopped = true;
      if (!stdinEnded) {
        stdinEnded = true;
        tailer.sendStdinEnd();
      }
      if (!isLocalMachine(machine) && remotePid) {
        sendInterruptOnMachine(machine, null, remotePid);
      } else {
        tailer.sendSignal('SIGINT');
      }
      if (stopKillTimer) clearTimeout(stopKillTimer);
      stopKillTimer = setTimeout(() => {
        tailer.forceTerminate('SIGTERM');
      }, 3000);
      stopKillTimer.unref?.();
    },
    resolveApproval(approvalId, decision) {
      const entry = openApprovals.get(approvalId);
      if (!entry) return false;
      openApprovals.delete(approvalId);
      const isAllow = decision === 'accept' || decision === 'acceptForSession';
      const inner = isAllow
        ? {
            behavior: 'allow',
            updatedInput: entry.input || {},
            ...(decision === 'acceptForSession' && entry.permissionSuggestions?.length
              ? { updatedPermissions: entry.permissionSuggestions }
              : {}),
          }
        : {
            behavior: 'deny',
            message: '用户在 TrioFlex 工作台中拒绝了此操作',
          };
      const payload = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: entry.requestId,
          response: inner,
        },
      };
      return tailer.sendStdin(`${JSON.stringify(payload)}\n`);
    },
  };
}

export function startClaudeRun({
  runDir,
  machine,
  cwd,
  mode = 'project',
  model,
  sessionId,
  prompt,
  attachments = [],
  startedAt = new Date().toISOString(),
  callbacks,
}) {
  const effectiveRunDir = runDir || fs.mkdtempSync(path.join(os.tmpdir(), 'trio-claude-'));
  const fullPrompt = buildPromptWithAttachments(prompt, attachments);
  const args = buildClaudeArgs({
    mode,
    model,
    sessionId,
    hasAttachments: attachments.length > 0,
  });

  const initialMsg = {
    type: 'user',
    message: { role: 'user', content: fullPrompt },
  };
  const { runnerPid, isRemote } = launchDetachedRun({
    runDir: effectiveRunDir,
    machine,
    cwd,
    cmd: process.env.TRIO_CLAUDE_BIN || 'claude',
    args,
    stdinMode: 'pipe',
    initialCommands: [{ type: 'stdin', data: `${JSON.stringify(initialMsg)}\n` }],
  });

  return createClaudeController({
    runDir: effectiveRunDir,
    machine,
    runnerPid,
    isRemote,
    startedAt,
    isReattach: false,
    callbacks,
  });
}

export function attachClaudeRun({ runDir, machine, meta = {}, callbacks }) {
  return createClaudeController({
    runDir,
    machine,
    runnerPid: meta.runnerPid || null,
    isRemote: Boolean(meta.isRemote),
    startedAt: meta.startedAt || null,
    isReattach: true,
    callbacks,
  });
}
