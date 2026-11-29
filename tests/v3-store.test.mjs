import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ActivityWatcher } from '../server/lib/activity-watcher.mjs';
import { RunManager, buildPromptWithReplyTo, sanitizeReplyTo } from '../server/lib/run-manager.mjs';
import { TrioStore } from '../server/lib/store.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'trio-store-test-'));
}

test('TrioStore 初始化、创建/切换/排序/关闭/恢复 Tab 并跨重启持久化', () => {
  const dir = makeTmpDir();
  try {
    const store = new TrioStore(dir);
    assert.deepEqual(store.getState().columnOrder, ['claude', 'gemini', 'codex']);

    const t1 = store.createTab({
      provider: 'gemini',
      title: 'demo-a',
      machine: 'mini',
      projectPath: '/tmp/trioflex-demo/app-a/code',
    });
    const t2 = store.createTab({
      provider: 'gemini',
      title: 'demo-b',
      machine: 'mini',
      projectPath: '/tmp/trioflex-demo/app-b/code',
    });
    assert.equal(store.getState().activeTabs.gemini, t2.id);

    // 拖拽排序
    store.reorderTabs('gemini', [t2.id, t1.id]);
    assert.deepEqual(
      store.getState().tabs.gemini.map((t) => t.id),
      [t2.id, t1.id],
    );

    // 绑定会话 + 写对话记录
    store.bindSession(t1.id, 'conv_abc12345');
    store.appendMessage(t1.id, { role: 'user', text: 'hello' });
    store.appendMessage(t1.id, { role: 'assistant', text: 'world', status: 'completed' });

    // 关闭后可找回且保留历史
    store.closeTab(t1.id);
    assert.equal(store.getState().tabs.gemini.length, 1);
    assert.equal(store.getState().closedTabs.gemini.length, 1);

    const restored = store.restoreTab(t1.id);
    assert.equal(restored.sessionId, 'conv_abc12345');
    assert.equal(store.getTranscript(t1.id).length, 2);

    // 重建实例验证磁盘持久化完整恢复
    const store2 = new TrioStore(dir);
    assert.equal(store2.getState().tabs.gemini.length, 2);
    assert.equal(store2.getTranscript(t1.id)[1].text, 'world');

    // 布局宽度归一化与防全隐藏保护
    store2.updateLayout({ widths: [20, 30, 50], hiddenColumns: ['claude', 'gemini', 'codex'] });
    assert.deepEqual(store2.getState().widths, [20, 30, 50]);
    assert.deepEqual(store2.getState().hiddenColumns, []); // 不允许 3 栏全隐藏
    store2.updateLayout({ hiddenColumns: ['claude'] });
    assert.deepEqual(store2.getState().hiddenColumns, ['claude']);

    // 按机器视图切换、三台机器（含 macbook 本机）布局持久化与激活 Tab 维护
    assert.equal(store2.getState().viewMode, 'provider');
    store2.updateLayout({
      viewMode: 'machine',
      machineColumnOrder: ['mini', 'studio', 'macbook'],
      machineWidths: [30, 40, 30],
      machineHiddenColumns: ['studio', 'mini', 'macbook'], // 不允许全部隐藏
    });
    assert.equal(store2.getState().viewMode, 'machine');
    assert.deepEqual(store2.getState().machineColumnOrder, ['mini', 'studio', 'macbook']);
    assert.deepEqual(store2.getState().machineWidths, [30, 40, 30]);
    assert.deepEqual(store2.getState().machineHiddenColumns, []);

    store2.setActiveMachineTab('mini', t2.id);
    assert.equal(store2.getState().activeMachineTabs.mini, t2.id);

    // 按机器视图跨模型拖动排序并持久化 + 支持 macbook 本机 Tab
    const t3 = store2.createTab({
      provider: 'codex',
      title: 'codex-on-mini',
      machine: 'mini',
      projectPath: '/tmp/trioflex-demo/app-c/code',
    });
    const t4 = store2.createTab({
      provider: 'gemini',
      title: 'trioflex-local',
      machine: 'macbook',
      projectPath: '/tmp/trioflex-demo/trioflex/code',
    });
    assert.equal(store2.getState().activeMachineTabs.macbook, t4.id);
    store2.reorderMachineTabs('mini', [t3.id, t1.id, t2.id]);
    assert.deepEqual(store2.getState().machineTabOrder.mini, [t3.id, t1.id, t2.id]);

    // 单选「已处理」进度标记持久化与切换/取消
    store2.updateTab(t2.id, { processedMessageId: 'msg_1' });
    assert.equal(store2.findTab(t2.id).tab.processedMessageId, 'msg_1');
    store2.updateTab(t2.id, { processedMessageId: 'msg_2' });
    assert.equal(store2.findTab(t2.id).tab.processedMessageId, 'msg_2');

    const store3 = new TrioStore(dir);
    assert.equal(store3.getState().viewMode, 'machine');
    assert.deepEqual(store3.getState().machineColumnOrder, ['mini', 'studio', 'macbook']);
    assert.equal(store3.getState().activeMachineTabs.mini, t3.id);
    assert.equal(store3.getState().activeMachineTabs.macbook, t4.id);
    assert.deepEqual(store3.getState().machineTabOrder.mini, [t3.id, t1.id, t2.id]);
    assert.equal(store3.findTab(t2.id).tab.processedMessageId, 'msg_2');

    store3.updateTab(t2.id, { processedMessageId: null });
    assert.equal(store3.findTab(t2.id).tab.processedMessageId, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RunManager 队列入队、取消与插队转向（原生 steer 与抢占）', async () => {
  const dir = makeTmpDir();
  try {
    const store = new TrioStore(dir);
    const rm = new RunManager(store);
    const tab = store.createTab({
      provider: 'codex',
      title: 'queue-test',
      machine: 'mini',
      projectPath: '/tmp',
    });

    // 模拟正在运行的任务（支持原生 steer）
    let steeredPrompt = null;
    rm.activeRuns.set(tab.id, {
      runId: 'run_mock',
      tabId: tab.id,
      provider: 'codex',
      assistantMessageId: 'msg_a',
      text: '',
      tools: [],
      approvals: new Map(),
      startedAt: new Date().toISOString(),
      controller: {
        stop() {},
        async steer({ prompt }) {
          steeredPrompt = prompt;
          return true;
        },
      },
    });

    const q1 = rm.startTurn(tab.id, { prompt: '第二条消息' });
    const q2 = rm.startTurn(tab.id, { prompt: '第三条消息' });
    assert.equal(q1.queued, true);
    assert.equal(q2.queued, true);
    assert.equal(rm.getQueue(tab.id).length, 2);

    // 取消第二条
    assert.equal(rm.removeQueuedItem(tab.id, q1.item.id), true);
    assert.equal(rm.getQueue(tab.id).length, 1);

    // 第三条走原生 steer 插队
    const steerRes = await rm.steerQueuedItem(tab.id, q2.item.id);
    assert.equal(steerRes.ok, true);
    assert.equal(steerRes.mode, 'native_steer');
    assert.equal(steeredPrompt, '第三条消息');
    assert.equal(rm.getQueue(tab.id).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ActivityWatcher 感知后台文件增长进入活跃态并在静默后广播完成', async () => {
  const dir = makeTmpDir();
  try {
    const store = new TrioStore(dir);
    const rm = new RunManager(store);
    const events = [];
    rm.broadcast = (name, payload) => events.push({ name, payload });

    const tab = store.createTab({
      provider: 'gemini',
      title: 'bg-watch',
      machine: 'mini',
      projectPath: '/tmp',
      sessionId: 'nonexistent_session_for_unit_test',
    });

    const watcher = new ActivityWatcher({ store, runManager: rm, settleMs: 1000 });
    const t0 = 1_700_000_000_000;
    // 首次采样（较旧文件）不触发活跃
    await watcher.evaluateTabStat(tab, { mtimeMs: t0 - 60_000, size: 100 }, t0);
    assert.equal(watcher.getExternalRunningIds().length, 0);

    // 文件大小增长 -> 触发 externalRunning
    await watcher.evaluateTabStat(tab, { mtimeMs: t0 + 1000, size: 250 }, t0 + 1000);
    assert.deepEqual(watcher.getExternalRunningIds(), [tab.id]);
    assert.equal(events[events.length - 1].payload.active, true);

    // 静默超过 settleMs -> 退出活跃态并广播 completed
    await watcher.evaluateTabStat(tab, { mtimeMs: t0 + 1000, size: 250 }, t0 + 3000);
    assert.equal(watcher.getExternalRunningIds().length, 0);
    assert.equal(events[events.length - 1].payload.completed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TrioStore 支持纯聊天（Chat）模式免填项目目录并跨重启持久化', () => {
  const dir = makeTmpDir();
  try {
    const store = new TrioStore(dir);
    const chatTab = store.createTab({
      provider: 'claude',
      machine: 'studio',
      mode: 'chat',
    });
    assert.equal(chatTab.mode, 'chat');
    assert.equal(chatTab.projectPath, '');
    assert.equal(chatTab.title, '纯聊天');

    assert.throws(
      () =>
        store.createTab({
          provider: 'claude',
          machine: 'studio',
          mode: 'project',
          projectPath: '',
        }),
      /projectPath is required/,
    );

    const store2 = new TrioStore(dir);
    const reloaded = store2.findTab(chatTab.id);
    assert.equal(reloaded.tab.mode, 'chat');
    assert.equal(reloaded.tab.projectPath, '');
    assert.equal(reloaded.tab.title, '纯聊天');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('引用回复（replyTo）校验与发给 AI 的上下文拼接', () => {
  assert.equal(sanitizeReplyTo({ messageId: 'm1', excerpt: '   ' }), null);
  const clean = sanitizeReplyTo({ messageId: 'msg_123', role: 'assistant', excerpt: '方案 A：钱包充值买号' });
  assert.deepEqual(clean, { messageId: 'msg_123', role: 'assistant', excerpt: '方案 A：钱包充值买号' });

  const combined = buildPromptWithReplyTo('就按 6 / 30 / 68 三档做', clean);
  assert.match(combined, /\[引用回复你之前回复的一条消息/);
  assert.match(combined, /> 方案 A：钱包充值买号/);
  assert.match(combined, /就按 6 \/ 30 \/ 68 三档做/);
  assert.equal(buildPromptWithReplyTo('普通消息', null), '普通消息');
});
