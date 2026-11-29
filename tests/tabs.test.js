import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultPanesState,
  addTab,
  selectTab,
  renameTab,
  setTabStartUrl,
  closeTab,
  reopenClosedTab,
  reorderTabs,
  recordTabNavigation,
  updateTabSessionTitle,
  getActiveTab,
  getTabTargetUrl,
  findTab
} from '../extension/src/shared/tabs.js';

function makeIdGen() {
  let n = 0;
  return () => `t_${++n}`;
}

test('Tab 增删改、关闭找回与拖动排序', () => {
  const idGen = makeIdGen();
  let panes = createDefaultPanesState(idGen, 1000);
  const defaultClaude = getActiveTab(panes, 'claude');
  assert.equal(defaultClaude.name, '默认');

  // 新增项目 Tab（外站 URL 会被安全回退到默认首页）
  const r1 = addTab(panes, 'claude', { name: 'TAOX', startUrl: 'https://claude.ai/project/abc' }, idGen, 2000);
  panes = r1.panes;
  assert.equal(r1.tab.startUrl, 'https://claude.ai/project/abc');
  assert.equal(panes.claude.activeTabId, r1.tab.id);

  const r2 = addTab(panes, 'claude', { name: '外站测试', startUrl: 'https://evil.example.com/' }, idGen, 3000);
  panes = r2.panes;
  assert.equal(r2.tab.startUrl, 'https://claude.ai/new');

  // 重命名
  panes = renameTab(panes, 'claude', r2.tab.id, 'JotBean');
  assert.equal(findTab(panes, 'claude', r2.tab.id).name, 'JotBean');

  // 拖动排序
  panes = reorderTabs(panes, 'claude', r2.tab.id, defaultClaude.id);
  assert.deepEqual(
    panes.claude.tabs.map(t => t.name),
    ['JotBean', '默认', 'TAOX']
  );

  // 关闭不删记录，能找回
  const closedRes = closeTab(panes, 'claude', r1.tab.id, idGen, 4000);
  panes = closedRes.panes;
  assert.equal(panes.claude.tabs.length, 2);
  assert.equal(panes.claude.closedTabs.length, 1);
  assert.equal(panes.claude.closedTabs[0].name, 'TAOX');

  const reopenRes = reopenClosedTab(panes, 'claude', r1.tab.id);
  panes = reopenRes.panes;
  assert.equal(panes.claude.tabs.length, 3);
  assert.equal(panes.claude.closedTabs.length, 0);
  assert.equal(panes.claude.activeTabId, r1.tab.id);
});

test('关闭最后一个 Tab 时自动补一个默认 Tab', () => {
  const idGen = makeIdGen();
  let panes = createDefaultPanesState(idGen, 1000);
  const only = getActiveTab(panes, 'gemini');
  const res = closeTab(panes, 'gemini', only.id, idGen, 2000);
  panes = res.panes;
  assert.equal(panes.gemini.tabs.length, 1);
  assert.notEqual(panes.gemini.tabs[0].id, only.id);
  assert.equal(panes.gemini.closedTabs.length, 1);
});

test('记录会话导航、延迟更新标题与点 Tab 打开最近会话', () => {
  const idGen = makeIdGen();
  let panes = createDefaultPanesState(idGen, 1000);
  const tab = getActiveTab(panes, 'chatgpt');

  // 刚打开会话时标题还没出来
  panes = recordTabNavigation(panes, 'chatgpt', tab.id, {
    url: 'https://chatgpt.com/c/1111aaaa',
    title: 'ChatGPT',
    now: 5000
  });
  let updated = findTab(panes, 'chatgpt', tab.id);
  assert.equal(updated.sessions.length, 1);
  assert.equal(updated.sessions[0].title, '未命名会话');
  assert.equal(getTabTargetUrl('chatgpt', updated), 'https://chatgpt.com/c/1111aaaa');

  // 标题延迟更新
  panes = updateTabSessionTitle(panes, 'chatgpt', tab.id, {
    url: 'https://chatgpt.com/c/1111aaaa',
    title: '第二版需求讨论 - ChatGPT'
  });
  updated = findTab(panes, 'chatgpt', tab.id);
  assert.equal(updated.sessions[0].title, '第二版需求讨论');

  // 设当前页为起始页
  panes = setTabStartUrl(panes, 'chatgpt', tab.id, 'https://chatgpt.com/g/g-p-demo/project');
  updated = findTab(panes, 'chatgpt', tab.id);
  assert.equal(updated.startUrl, 'https://chatgpt.com/g/g-p-demo/project');

  // 切换到新会话后，最近会话排在最前
  panes = recordTabNavigation(panes, 'chatgpt', tab.id, {
    url: 'https://chatgpt.com/c/2222bbbb',
    title: '新会话 | ChatGPT',
    now: 9000
  });
  updated = findTab(panes, 'chatgpt', tab.id);
  assert.equal(updated.sessions.length, 2);
  assert.equal(updated.sessions[0].url, 'https://chatgpt.com/c/2222bbbb');
  assert.equal(getTabTargetUrl('chatgpt', updated), 'https://chatgpt.com/c/2222bbbb');
});

test('selectTab 切换到有效 Tab', () => {
  const idGen = makeIdGen();
  let panes = createDefaultPanesState(idGen, 1000);
  const first = getActiveTab(panes, 'chatgpt');
  const added = addTab(panes, 'chatgpt', { name: '二号' }, idGen, 2000);
  panes = selectTab(added.panes, 'chatgpt', first.id);
  assert.equal(panes.chatgpt.activeTabId, first.id);
});
