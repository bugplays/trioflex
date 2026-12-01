import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  atomicWriteJson,
  buildDetachedCommandSpec,
  isPidAlive,
  launchDetachedRun,
  readExitInfo,
} from '../server/lib/detached-process.mjs';
import { detectLocalMachine } from '../server/lib/env.mjs';
import { RunManager } from '../server/lib/run-manager.mjs';
import { TrioStore } from '../server/lib/store.mjs';

function makeTmpDir(prefix = 'trio-survival-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutableScript(dir, name, jsBody) {
  const fp = path.join(dir, name);
  const content = `#!${process.execPath}\n${jsBody}\n`;
  fs.writeFileSync(fp, content, { encoding: 'utf8', mode: 0o755 });
  return fp;
}

async function waitFor(predicate, { timeoutMs = 6000, intervalMs = 40, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时: ${label}`);
}

test('后台执行前报告失效的工作目录', async () => {
  const dir = makeTmpDir();
  try {
    const cwd = path.join(dir, 'missing');
    launchDetachedRun({ runDir: dir, machine: detectLocalMachine(), cwd, cmd: process.execPath, args: ['--version'] });
    const result = await waitFor(() => readExitInfo(dir), { label: 'runner exit' });
    assert.equal(result.error, `无法访问工作目录：${cwd}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install-studio-agent.sh 生成的 launchd plist 包含 AbandonProcessGroup=true', (t) => {
  const scriptPath = path.resolve(process.cwd(), 'scripts/install-studio-agent.sh');
  if (!fs.existsSync(scriptPath)) {
    t.skip('open-core repo does not ship private Studio launchd script');
    return;
  }
  const content = fs.readFileSync(scriptPath, 'utf8');
  assert.match(content, /<key>AbandonProcessGroup<\/key>\s*<true\/>/);
});

test('远端 ssh 规格由本机 detached runner 托管且不在 spec.json 落盘敏感环境变量', () => {
  const local = detectLocalMachine();
  const remote = local === 'studio' ? 'mini' : 'studio';
  const spec = buildDetachedCommandSpec(remote, '/tmp/trioflex-demo', 'claude', ['-p'], {
    stdinMode: 'pipe',
    envExtra: { FOO: 'bar' },
  });
  assert.equal(spec.isRemote, true);
  assert.equal(spec.cmd, 'ssh');
  assert.ok(spec.args.includes('ServerAliveInterval=15'));
  assert.ok(spec.args.includes('ServerAliveCountMax=3'));
  assert.ok(spec.args.includes('TCPKeepAlive=yes'));
  assert.ok(spec.args[spec.args.length - 1].includes('__TRIO_REMOTE_PID__=$$'));
  assert.equal(spec.env, undefined);
});

test('Claude 脱离进程跨服务重启存活：重连后可继续读取输出并完成双向审批', async () => {
  const tmpDir = makeTmpDir();
  const binDir = path.join(tmpDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const argsLog = path.join(tmpDir, 'claude-args.json');

  const mockClaude = writeExecutableScript(
    binDir,
    'mock-claude',
    `
    const fs = require('node:fs');
    const readline = require('node:readline');
    fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
    const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.type === 'user') {
        emit({ type: 'system', session_id: 'claude_sess_survive_01' });
        emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '重启前输出，' } } });
        emit({
          type: 'control_request',
          request_id: 'req_bash_01',
          request: {
            subtype: 'can_use_tool',
            tool_name: 'Bash',
            input: { command: 'echo ok' },
            description: '测试跨重启审批',
          },
        });
      } else if (msg.type === 'control_response' && msg.response?.request_id === 'req_bash_01') {
        emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '重启后审批通过并完成。' } } });
        emit({ type: 'result', result: '重启前输出，重启后审批通过并完成。', is_error: false });
      }
    });
    rl.on('close', () => process.exit(0));
    `,
  );

  const prevBin = process.env.TRIO_CLAUDE_BIN;
  process.env.TRIO_CLAUDE_BIN = mockClaude;

  let rm1;
  let rm2;
  try {
    const localMachine = detectLocalMachine();
    const store1 = new TrioStore(tmpDir, { cleanupStaleOnInit: false });
    rm1 = new RunManager(store1);
    const tab = store1.createTab({
      provider: 'claude',
      title: 'claude-survival',
      machine: localMachine,
      projectPath: tmpDir,
    });

    const { runId } = rm1.startTurn(tab.id, { prompt: '执行一个需要审批的长任务' });

    // 等待收到重启前输出和审批请求
    await waitFor(
      () => {
        const snap = rm1.getActiveRunSnapshot(tab.id);
        return snap && snap.text.includes('重启前输出') && snap.approvals.length === 1;
      },
      { label: 'Claude 初始输出与审批请求' },
    );

    const runnerPid = rm1.activeRuns.get(tab.id).controller.runnerPid;
    assert.ok(isPidAlive(runnerPid), 'detached runner 应该正在运行');

    // 模拟 Trioflex 主服务关闭/重启：只 detach，不杀子进程
    rm1.detachAll();
    assert.equal(rm1.activeRuns.size, 0);
    assert.ok(isPidAlive(runnerPid), '主服务关闭后 detached runner 必须继续存活');

    // 启动全新的 Store 和 RunManager 模拟新服务进程起来
    const store2 = new TrioStore(tmpDir, { cleanupStaleOnInit: false });
    rm2 = new RunManager(store2);
    const summary = rm2.recoverRuns();
    assert.deepEqual(summary.reattached, [runId]);

    // 新服务必须恢复之前的文本、sessionId 和未回答的审批请求
    const snap2 = rm2.getActiveRunSnapshot(tab.id);
    assert.ok(snap2 && snap2.running);
    assert.equal(snap2.reattached, true);
    assert.equal(snap2.text, '重启前输出，');
    assert.equal(snap2.approvals.length, 1);
    assert.equal(store2.findTab(tab.id).tab.sessionId, 'claude_sess_survive_01');

    // 通过新服务批准该权限请求，验证命令能经 commands.jsonl 送到存活的旧进程
    const ok = rm2.resolveApproval(tab.id, snap2.approvals[0].approvalId, 'accept');
    assert.equal(ok, true);

    await waitFor(() => !rm2.activeRuns.has(tab.id), { label: 'Claude 审批后完成' });

    const msgs = store2.getTranscript(tab.id);
    const last = msgs[msgs.length - 1];
    assert.equal(last.status, 'completed');
    assert.equal(last.text, '重启前输出，重启后审批通过并完成。');
  } finally {
    rm1?.detachAll();
    rm2?.detachAll();
    if (prevBin === undefined) delete process.env.TRIO_CLAUDE_BIN;
    else process.env.TRIO_CLAUDE_BIN = prevBin;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Gemini 脱离进程在服务重启窗口期间跑完：新服务启动后完整接管结果', async () => {
  const tmpDir = makeTmpDir();
  const binDir = path.join(tmpDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });

  const mockGemini = writeExecutableScript(
    binDir,
    'mock-agy',
    `
    const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    emit({ event: 'step_update', step_update: { conversation_id: 'gem_conv_window_01', text_delta: '阶段1；' } });
    setTimeout(() => {
      emit({ event: 'step_update', step_update: { conversation_id: 'gem_conv_window_01', text_delta: '阶段2（重启期间完成）' } });
      emit({ event: 'result', result: { conversation_id: 'gem_conv_window_01', status: 'SUCCESS', response: '阶段1；阶段2（重启期间完成）' } });
      process.exit(0);
    }, 350);
    `,
  );

  const prevBin = process.env.TRIO_GEMINI_BIN;
  process.env.TRIO_GEMINI_BIN = mockGemini;

  let rm1;
  let rm2;
  try {
    const localMachine = detectLocalMachine();
    const store1 = new TrioStore(tmpDir, { cleanupStaleOnInit: false });
    rm1 = new RunManager(store1);
    const tab = store1.createTab({
      provider: 'gemini',
      title: 'gemini-window',
      machine: localMachine,
      projectPath: tmpDir,
    });

    const { runId } = rm1.startTurn(tab.id, { prompt: '后台跑完' });
    const runDir = path.join(tmpDir, 'runs', runId);

    // 收到阶段 1 后立即模拟服务停机
    await waitFor(() => rm1.getActiveRunSnapshot(tab.id)?.text?.includes('阶段1'), {
      label: 'Gemini 阶段 1 输出',
    });
    rm1.detachAll();

    // 等待子进程在“服务停机期间”自然跑完并写出 exit.json
    await waitFor(() => readExitInfo(runDir)?.code === 0, { label: 'Gemini 停机期间退出' });

    // 新服务启动恢复
    const store2 = new TrioStore(tmpDir, { cleanupStaleOnInit: false });
    rm2 = new RunManager(store2);
    const summary = rm2.recoverRuns();
    assert.deepEqual(summary.completed, [runId]);
    assert.equal(rm2.activeRuns.has(tab.id), false);
    assert.equal(store2.findTab(tab.id).tab.sessionId, 'gem_conv_window_01');

    const msgs = store2.getTranscript(tab.id);
    const last = msgs[msgs.length - 1];
    assert.equal(last.status, 'completed');
    assert.equal(last.text, '阶段1；阶段2（重启期间完成）');
  } finally {
    rm1?.detachAll();
    rm2?.detachAll();
    if (prevBin === undefined) delete process.env.TRIO_GEMINI_BIN;
    else process.env.TRIO_GEMINI_BIN = prevBin;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Codex app-server 脱离进程跨服务重启存活并支持重启后 turn/steer 续流完成', async () => {
  const tmpDir = makeTmpDir();
  const binDir = path.join(tmpDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });

  const mockCodex = writeExecutableScript(
    binDir,
    'mock-codex',
    `
    const readline = require('node:readline');
    const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        emit({ id: msg.id, result: { ok: true } });
      } else if (msg.method === 'thread/start') {
        if ('model' in msg.params) {
          emit({ id: msg.id, error: { message: 'Expected Codex to select its own default model' } });
          return;
        }
        emit({ id: msg.id, result: { thread: { id: 'thr_survive_99' } } });
      } else if (msg.method === 'turn/start') {
        emit({ id: msg.id, result: { turn: { id: 'turn_survive_01' } } });
        emit({ method: 'turn/started', params: { turn: { id: 'turn_survive_01' } } });
        emit({ method: 'item/agentMessage/delta', params: { delta: 'Codex 前半段，' } });
      } else if (msg.method === 'turn/steer') {
        emit({ id: msg.id, result: { ok: true } });
        emit({ method: 'item/agentMessage/delta', params: { delta: '重启后插话完成。' } });
        emit({ method: 'turn/completed', params: { turn: { id: 'turn_survive_01', status: 'completed' } } });
      }
    });
    rl.on('close', () => process.exit(0));
    `,
  );

  const prevBin = process.env.TRIO_CODEX_BIN;
  process.env.TRIO_CODEX_BIN = mockCodex;

  let rm1;
  let rm2;
  try {
    const localMachine = detectLocalMachine();
    const store1 = new TrioStore(tmpDir, { cleanupStaleOnInit: false });
    rm1 = new RunManager(store1);
    const tab = store1.createTab({
      provider: 'codex',
      title: 'codex-survival',
      machine: localMachine,
      projectPath: tmpDir,
    });

    const { runId } = rm1.startTurn(tab.id, { prompt: '开始 Codex 任务' });
    await waitFor(() => rm1.getActiveRunSnapshot(tab.id)?.text?.includes('Codex 前半段'), {
      label: 'Codex 初始输出',
    });

    // 服务重启
    rm1.detachAll();

    const store2 = new TrioStore(tmpDir, { cleanupStaleOnInit: false });
    rm2 = new RunManager(store2);
    const summary = rm2.recoverRuns();
    assert.deepEqual(summary.reattached, [runId]);
    assert.equal(store2.findTab(tab.id).tab.sessionId, 'thr_survive_99');

    // 在新服务里排队并原生 steer，验证双向 RPC 仍然打通
    const queued = rm2.startTurn(tab.id, { prompt: '改一下方向' });
    assert.equal(queued.queued, true);
    const steerRes = await rm2.steerQueuedItem(tab.id, queued.item.id);
    assert.equal(steerRes.ok, true);
    assert.equal(steerRes.mode, 'native_steer');

    await waitFor(() => !rm2.activeRuns.has(tab.id), { label: 'Codex 完成' });
    await waitFor(() => Boolean(readExitInfo(path.join(tmpDir, 'runs', runId))), {
      label: 'Codex 托管器写出 exit.json',
    });
    const msgs = store2.getTranscript(tab.id);
    const assistantMsg = msgs.find((m) => m.role === 'assistant');
    assert.equal(assistantMsg.status, 'completed');
    assert.equal(assistantMsg.text, 'Codex 前半段，重启后插话完成。');
  } finally {
    rm1?.detachAll();
    rm2?.detachAll();
    if (prevBin === undefined) delete process.env.TRIO_CODEX_BIN;
    else process.env.TRIO_CODEX_BIN = prevBin;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('会话进程在重启时确实已死：标明「服务重启，会话中断」并可通过 --resume 一键接着聊', async () => {
  const tmpDir = makeTmpDir();
  const binDir = path.join(tmpDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const capturedArgsFile = path.join(tmpDir, 'resume-args.json');

  const mockClaude = writeExecutableScript(
    binDir,
    'mock-claude-resume',
    `
    const fs = require('node:fs');
    const readline = require('node:readline');
    fs.writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify(process.argv.slice(2)));
    const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.type === 'user') {
        emit({ type: 'system', session_id: 'sess_dead_recover_42' });
        emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '已通过 resume 接上继续完成' } } });
        emit({ type: 'result', result: '已通过 resume 接上继续完成', is_error: false });
      }
    });
    rl.on('close', () => process.exit(0));
    `,
  );

  const prevBin = process.env.TRIO_CLAUDE_BIN;
  process.env.TRIO_CLAUDE_BIN = mockClaude;

  let rm2;
  try {
    const localMachine = detectLocalMachine();
    const store1 = new TrioStore(tmpDir, { cleanupStaleOnInit: false });
    const tab = store1.createTab({
      provider: 'claude',
      title: 'dead-session',
      machine: localMachine,
      projectPath: tmpDir,
    });
    const userMsg = store1.appendMessage(tab.id, { role: 'user', text: '帮我重构一下模块' });
    const assistantMsg = store1.appendMessage(tab.id, {
      role: 'assistant',
      text: '',
      tools: [],
      status: 'running',
      model: 'sonnet',
    });

    // 构造一个已死进程留下的 run 目录（没有 exit.json，且 runnerPid 不存在）
    const runId = 'run_dead_01';
    const runDir = path.join(tmpDir, 'runs', runId);
    fs.mkdirSync(runDir, { recursive: true });
    atomicWriteJson(path.join(runDir, 'meta.json'), {
      runId,
      tabId: tab.id,
      provider: 'claude',
      machine: localMachine,
      cwd: tmpDir,
      model: 'sonnet',
      sessionId: null,
      userMessageId: userMsg.id,
      assistantMessageId: assistantMsg.id,
      startedAt: new Date(Date.now() - 10_000).toISOString(),
      runnerPid: 999999,
      isRemote: false,
      status: 'running',
    });
    atomicWriteJson(path.join(runDir, 'pid.json'), {
      runnerPid: 999999,
      childPid: 999998,
      startedAt: new Date(Date.now() - 10_000).toISOString(),
    });
    fs.writeFileSync(
      path.join(runDir, 'stdout.log'),
      `${JSON.stringify({ type: 'system', session_id: 'sess_dead_recover_42' })}\n` +
        `${JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '做到一半时意外断了' } } })}\n`,
    );
    fs.writeFileSync(path.join(runDir, 'stderr.log'), '');
    fs.writeFileSync(path.join(runDir, 'commands.jsonl'), '');

    // 新服务启动恢复
    const store2 = new TrioStore(tmpDir, { cleanupStaleOnInit: false });
    rm2 = new RunManager(store2);
    const summary = rm2.recoverRuns();
    assert.deepEqual(summary.interrupted, [runId]);
    assert.equal(rm2.activeRuns.has(tab.id), false);

    // 即使之前 state.json 还没来得及写 sessionId，也能从 stdout.log 救回来
    assert.equal(store2.findTab(tab.id).tab.sessionId, 'sess_dead_recover_42');

    const msgsAfterRecover = store2.getTranscript(tab.id);
    const interruptedMsg = msgsAfterRecover.find((m) => m.id === assistantMsg.id);
    assert.equal(interruptedMsg.status, 'interrupted');
    assert.equal(interruptedMsg.interruptedByRestart, true);
    assert.equal(interruptedMsg.interruptReason, '服务重启，会话中断');
    assert.equal(interruptedMsg.text, '做到一半时意外断了');

    // 一键续聊：必须自动携带 --resume sess_dead_recover_42
    const resumeRes = rm2.resumeInterruptedTab(tab.id);
    assert.equal(resumeRes.resumedSessionId, 'sess_dead_recover_42');

    await waitFor(() => !rm2.activeRuns.has(tab.id), { label: '一键续聊完成' });

    const passedArgs = JSON.parse(fs.readFileSync(capturedArgsFile, 'utf8'));
    const idx = passedArgs.indexOf('--resume');
    assert.ok(idx >= 0, '应该传递 --resume 参数');
    assert.equal(passedArgs[idx + 1], 'sess_dead_recover_42');

    const finalMsgs = store2.getTranscript(tab.id);
    assert.equal(finalMsgs.find((m) => m.id === assistantMsg.id).resumed, true);
    const resumedAssistant = finalMsgs[finalMsgs.length - 1];
    assert.equal(resumedAssistant.status, 'completed');
    assert.equal(resumedAssistant.text, '已通过 resume 接上继续完成');
  } finally {
    rm2?.detachAll();
    if (prevBin === undefined) delete process.env.TRIO_CLAUDE_BIN;
    else process.env.TRIO_CLAUDE_BIN = prevBin;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('无 runs 记录的旧版遗留 running 消息与排队消息在重启后正确标记并恢复', async () => {
  const tmpDir = makeTmpDir();
  const binDir = path.join(tmpDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const promptLog = path.join(tmpDir, 'gemini-prompt.json');

  const mockGemini = writeExecutableScript(
    binDir,
    'mock-agy-retry',
    `
    const fs = require('node:fs');
    fs.appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    emit({ event: 'step_update', step_update: { conversation_id: 'gem_new_01', text_delta: '已重发完成' } });
    emit({ event: 'result', result: { conversation_id: 'gem_new_01', status: 'SUCCESS', response: '已重发完成' } });
    process.exit(0);
    `,
  );

  const prevBin = process.env.TRIO_GEMINI_BIN;
  process.env.TRIO_GEMINI_BIN = mockGemini;

  let rm2;
  try {
    const localMachine = detectLocalMachine();
    const store1 = new TrioStore(tmpDir, { cleanupStaleOnInit: false });
    const rm1 = new RunManager(store1);
    const tab = store1.createTab({
      provider: 'gemini',
      title: 'legacy-stale',
      machine: localMachine,
      projectPath: tmpDir,
    });
    store1.appendMessage(tab.id, { role: 'user', text: '帮我检查一下日志' });
    const staleMsg = store1.appendMessage(tab.id, {
      role: 'assistant',
      text: '',
      tools: [],
      status: 'running',
    });
    rm1.enqueueMessage(tab.id, { prompt: '排队中的下一条' });
    rm1.detachAll();

    const store2 = new TrioStore(tmpDir, { cleanupStaleOnInit: false });
    rm2 = new RunManager(store2);
    rm2.recoverRuns();

    // 排队消息跨重启保留
    assert.equal(rm2.getQueue(tab.id).length, 1);
    assert.equal(rm2.getQueue(tab.id)[0].prompt, '排队中的下一条');

    // 旧版 running 消息被正确标为「服务重启，会话中断」
    const msgs = store2.getTranscript(tab.id);
    const updated = msgs.find((m) => m.id === staleMsg.id);
    assert.equal(updated.status, 'interrupted');
    assert.equal(updated.interruptedByRestart, true);
    assert.equal(updated.interruptReason, '服务重启，会话中断');

    // 尚未生成 sessionId 时，一键续聊应自动重发上一条用户指令，完成后自动续跑跨重启保留的排队消息
    const res = rm2.resumeInterruptedTab(tab.id);
    assert.equal(res.resumedSessionId, null);
    await waitFor(
      () => !rm2.activeRuns.has(tab.id) && rm2.getQueue(tab.id).length === 0 && fs.existsSync(promptLog) && fs.readFileSync(promptLog, 'utf8').trim().split('\n').length >= 2,
      { label: '无 sessionId 一键重发并自动出队完成' },
    );

    const calls = fs
      .readFileSync(promptLog, 'utf8')
      .trim()
      .split('\n')
      .map((ln) => JSON.parse(ln));
    const pIdx0 = calls[0].indexOf('-p');
    assert.ok(pIdx0 >= 0);
    assert.equal(calls[0][pIdx0 + 1], '帮我检查一下日志');
    const pIdx1 = calls[1].indexOf('-p');
    assert.ok(pIdx1 >= 0);
    assert.equal(calls[1][pIdx1 + 1], '排队中的下一条');
  } finally {
    rm2?.detachAll();
    if (prevBin === undefined) delete process.env.TRIO_GEMINI_BIN;
    else process.env.TRIO_GEMINI_BIN = prevBin;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Claude 脱离进程正确处理 unknown_control_request、广播 quota_updated 与纯聊天模式参数', async () => {
  const tmpDir = makeTmpDir();
  const binDir = path.join(tmpDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const argsLog = path.join(tmpDir, 'claude-chat-args.json');

  const mockClaude = writeExecutableScript(
    binDir,
    'mock-claude-ctrl',
    `
    const fs = require('node:fs');
    const readline = require('node:readline');
    fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
    const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.type === 'user') {
        emit({ type: 'system', session_id: 'claude_chat_01' });
        emit({
          type: 'rate_limit_event',
          rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.25, resetsAt: 1795676400 },
        });
        emit({
          type: 'control_request',
          request_id: 'req_hook_99',
          request: { subtype: 'hook_callback' },
        });
      } else if (msg.type === 'control_response' && msg.response?.request_id === 'req_hook_99' && msg.response?.subtype === 'error') {
        emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '未卡死且正常完成' } } });
        emit({ type: 'result', result: '未卡死且正常完成', is_error: false });
      }
    });
    rl.on('close', () => process.exit(0));
    `,
  );

  const prevBin = process.env.TRIO_CLAUDE_BIN;
  process.env.TRIO_CLAUDE_BIN = mockClaude;

  let rm;
  try {
    const localMachine = detectLocalMachine();
    const store = new TrioStore(tmpDir, { cleanupStaleOnInit: false });
    rm = new RunManager(store);
    const sseEvents = [];
    rm.addSseClient({
      write(chunk) {
        sseEvents.push(chunk);
      },
      on() {},
    });

    const tab = store.createTab({
      provider: 'claude',
      mode: 'chat',
      title: '纯聊天',
      machine: localMachine,
    });

    rm.startTurn(tab.id, { prompt: '你好' });
    await waitFor(() => !rm.activeRuns.has(tab.id), { label: 'Claude chat + unknown_control_request 完成' });

    const passedArgs = JSON.parse(fs.readFileSync(argsLog, 'utf8'));
    assert.equal(passedArgs[passedArgs.indexOf('--permission-mode') + 1], 'plan');
    assert.equal(passedArgs[passedArgs.indexOf('--tools') + 1], '');
    assert.ok(sseEvents.some((c) => c.includes('event: quota_updated')));

    const msgs = store.getTranscript(tab.id);
    const last = msgs[msgs.length - 1];
    assert.equal(last.status, 'completed');
    assert.equal(last.text, '未卡死且正常完成');
  } finally {
    rm?.detachAll();
    if (prevBin === undefined) delete process.env.TRIO_CLAUDE_BIN;
    else process.env.TRIO_CLAUDE_BIN = prevBin;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
