import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RunLogTailer,
  launchDetachedRun,
  readRunCommands,
} from '../detached-process.mjs';
import { isLocalMachine, sendInterruptOnMachine, spawnOnMachine } from '../env.mjs';
import { buildPromptWithAttachments } from './claude.mjs';

/**
 * 解析单行 Gemini `agy --output-format stream-json` 输出为统一 Trio 事件数组
 */
export function parseGeminiStreamLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return [];
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const out = [];
  const cid =
    obj.conversation_id ||
    obj.step_update?.conversation_id ||
    obj.result?.conversation_id ||
    null;
  if (cid) {
    out.push({ kind: 'session', sessionId: cid });
  }

  if (obj.event === 'step_update' && obj.step_update) {
    const step = obj.step_update;
    if (typeof step.text_delta === 'string' && step.text_delta.length > 0) {
      out.push({ kind: 'text_delta', text: step.text_delta });
    }
    if (step.step_type === 'tool') {
      const id = `agy_step_${step.step_index}`;
      const name = step.tool_name || step.tool_info?.name || 'tool';
      if (step.state === 'ACTIVE') {
        out.push({
          kind: 'tool',
          id,
          name,
          status: 'running',
          input: step.tool_info?.parameters || null,
        });
      } else {
        out.push({
          kind: 'tool_result',
          id,
          name,
          status: step.state === 'ERROR' ? 'error' : 'done',
          durationSec: step.duration_seconds,
          output: step.tool_info?.summary || step.tool_info?.result || '',
        });
      }
    }
    return out;
  }

  if (obj.event === 'result' && obj.result) {
    out.push({
      kind: 'result',
      status: obj.result.status,
      isError: obj.result.status && obj.result.status !== 'SUCCESS',
      text: typeof obj.result.response === 'string' ? obj.result.response : '',
      usage: obj.result.usage || null,
    });
  }

  return out;
}

export function extractSilentGeminiFailure(stderr = '') {
  const clean = String(stderr || '').trim();
  if (!clean) return null;
  const permMatch = clean.match(/tool required the ["']([^"']+)["'] permission/i);
  if (permMatch || /auto-denied|no output produced/i.test(clean)) {
    const toolName = permMatch ? permMatch[1] : '某项工具';
    return `Gemini 在后台模式调用「${toolName}」时因缺少写权限被自动拦截（已中止且未输出回复）。可点下方「继续」重试，或在对应机器的 ~/.gemini/settings.json 放行该权限。\n原始提示：${clean.slice(0, 320)}`;
  }
  return null;
}

export async function listGeminiModels(machine, { dataDir } = {}) {
  const output = await new Promise((resolve, reject) => {
    const command = process.env.TRIO_GEMINI_BIN || 'agy';
    const { child } = spawnOnMachine(machine, '/tmp', command, ['models'], { dataDir, stdinMode: 'ignore' });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.resume();

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Antigravity CLI 查询模型列表超时'));
    }, 15_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error('Antigravity CLI 未能列出模型'));
    });
  });

  const models = new Map();
  for (const line of output.split(/\r?\n/)) {
    const match = line.trim().match(/^([\w][\w./:-]*)(?:\t+| {2,})(\S.*)$/);
    if (!match) continue;
    const [, id, label] = match;
    if (id !== 'default' && !models.has(id)) models.set(id, { id, label });
  }
  if (!models.size && output) throw new Error('无法解析 Antigravity CLI 模型列表');
  return [...models.values()];
}

export function buildGeminiArgs({ mode = 'project', model = null, sessionId = null, prompt = '' } = {}) {
  const isChat = mode === 'chat';
  const args = ['--output-format', 'stream-json', '--print-timeout', '30m'];
  if (isChat) {
    args.push('--mode', 'plan');
  }
  if (model && model !== 'default') {
    args.push('--model', model);
  }
  if (sessionId) {
    args.push('--conversation', sessionId);
  }
  const effectivePrompt =
    isChat && !sessionId
      ? `[纯聊天模式：未绑定项目目录，请直接回答问题，不要修改文件或执行命令]\n\n${prompt}`
      : prompt;
  args.push('-p', effectivePrompt);
  return args;
}

function createGeminiController({
  runDir,
  machine,
  runnerPid = null,
  isRemote = false,
  startedAt = null,
  isReattach = false,
  callbacks,
}) {
  const prevCommands = isReattach ? readRunCommands(runDir) : [];
  let remotePid = null;
  let stderr = '';
  let stopped = prevCommands.some((c) => c.type === 'signal');
  let receivedDelta = false;
  let finalResultText = '';
  let seenResult = false;
  let seenResultIsError = false;
  let seenResultStatus = null;
  let finished = false;
  let stopKillTimer = null;

  const finishOnce = (payload) => {
    if (finished) return;
    finished = true;
    if (stopKillTimer) {
      clearTimeout(stopKillTimer);
      stopKillTimer = null;
    }
    callbacks.onDone?.(payload);
  };

  const tailer = new RunLogTailer({
    runDir,
    runnerPid,
    startedAt,
    startupGraceMs: isReattach ? 0 : 3000,
    onStdoutLine: (line, { isReplay }) => {
      const events = parseGeminiStreamLine(line);
      for (const ev of events) {
        if (ev.kind === 'session') {
          callbacks.onSessionId?.(ev.sessionId, { isReplay });
        } else if (ev.kind === 'text_delta') {
          receivedDelta = true;
          callbacks.onTextDelta?.(ev.text, { isReplay });
        } else if (ev.kind === 'tool') {
          callbacks.onTool?.(ev, { isReplay });
        } else if (ev.kind === 'tool_result') {
          callbacks.onToolResult?.(ev, { isReplay });
        } else if (ev.kind === 'result') {
          seenResult = true;
          seenResultIsError = Boolean(ev.isError);
          seenResultStatus = ev.status || null;
          finalResultText = ev.text;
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
      if (!receivedDelta && finalResultText) {
        callbacks.onTextDelta?.(finalResultText, { isReplay: false });
      }
      if (exitInfo?.error) {
        finishOnce({ status: 'error', error: `无法启动 Gemini agy CLI：${exitInfo.error}` });
        return;
      }
      if (stopped) {
        finishOnce({ status: 'interrupted' });
        return;
      }
      if (exitInfo?.code !== 0) {
        const baseMsg = (
          finalResultText ||
          stderr ||
          `agy 异常退出 (code ${exitInfo?.code ?? exitInfo?.signal ?? 'unknown'})`
        ).trim();
        const msg = exitInfo?.code === 255 ? `远程 SSH 连接已断开（${baseMsg}）` : baseMsg;
        finishOnce({ status: 'error', error: msg });
        return;
      }
      if (seenResultIsError) {
        finishOnce({
          status: 'error',
          error: (finalResultText || stderr || `Gemini 执行失败 (${seenResultStatus || 'ERROR'})`).trim(),
        });
        return;
      }
      const hasText = receivedDelta || Boolean(String(finalResultText || '').trim());
      if (!hasText) {
        const silentErr = extractSilentGeminiFailure(stderr);
        if (silentErr) {
          finishOnce({ status: 'error', error: silentErr });
          return;
        }
        if (!seenResult) {
          finishOnce({
            status: 'error',
            error: (stderr || 'Gemini 进程提前退出且未返回最终结果，请重试或点「继续」').trim(),
          });
          return;
        }
      }
      finishOnce({ status: 'completed', finalText: finalResultText || undefined });
    },
    onLost: () => {
      if (finished) return;
      if (!receivedDelta && finalResultText) {
        callbacks.onTextDelta?.(finalResultText, { isReplay: false });
      }
      if (seenResult) {
        if (seenResultIsError) {
        finishOnce({
          status: 'error',
          error: (finalResultText || stderr || `Gemini 执行失败 (${seenResultStatus || 'ERROR'})`).trim(),
        });
        return;
      }
      const hasText = receivedDelta || Boolean(String(finalResultText || '').trim());
      if (!hasText) {
        const silentErr = extractSilentGeminiFailure(stderr);
        if (silentErr) {
          finishOnce({ status: 'error', error: silentErr });
          return;
        }
        if (!seenResult) {
          finishOnce({
            status: 'error',
            error: (stderr || 'Gemini 进程提前退出且未返回最终结果，请重试或点「继续」').trim(),
          });
          return;
        }
      }
      finishOnce({ status: 'completed', finalText: finalResultText || undefined });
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
    callbacks.onReplayComplete?.();
  }

  tailer.startLive();

  return {
    runnerPid,
    isRemote,
    detach() {
      if (stopKillTimer) {
        clearTimeout(stopKillTimer);
        stopKillTimer = null;
      }
      tailer.detach();
    },
    stop() {
      stopped = true;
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
  };
}

export function startGeminiRun({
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
  const effectiveRunDir = runDir || fs.mkdtempSync(path.join(os.tmpdir(), 'trio-gemini-'));
  const fullPrompt = buildPromptWithAttachments(prompt, attachments);
  const args = buildGeminiArgs({ mode, model, sessionId, prompt: fullPrompt });

  const { runnerPid, isRemote } = launchDetachedRun({
    runDir: effectiveRunDir,
    machine,
    cwd,
    cmd: process.env.TRIO_GEMINI_BIN || 'agy',
    args,
    stdinMode: 'ignore',
  });

  return createGeminiController({
    runDir: effectiveRunDir,
    machine,
    runnerPid,
    isRemote,
    startedAt,
    isReattach: false,
    callbacks,
  });
}

export function attachGeminiRun({ runDir, machine, meta = {}, callbacks }) {
  return createGeminiController({
    runDir,
    machine,
    runnerPid: meta.runnerPid || null,
    isRemote: Boolean(meta.isRemote),
    startedAt: meta.startedAt || null,
    isReattach: true,
    callbacks,
  });
}
