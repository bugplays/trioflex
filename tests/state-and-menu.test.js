import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeWindowBounds, DEFAULT_WINDOW_BOUNDS } from '../extension/src/shared/window-bounds.js';
import { STATE_KEY, LEGACY_STATE_KEY, loadAppState, saveAppState } from '../extension/src/shared/state.js';
import { addTab, recordTabNavigation } from '../extension/src/shared/tabs.js';
import {
  CONTEXT_MENU_ROOT_ID,
  buildForwardMenuItems,
  parseForwardMenuItemId
} from '../extension/src/shared/forward-menu.js';

function createMemoryStorage(initial = {}) {
  const store = { ...initial };
  return {
    async get(keys) {
      if (typeof keys === 'string') return { [keys]: store[keys] };
      const out = {};
      for (const k of keys) out[k] = store[k];
      return out;
    },
    async set(obj) {
      Object.assign(store, obj);
    },
    dump() {
      return store;
    }
  };
}

test('窗口位置和大小校验', () => {
  assert.deepEqual(sanitizeWindowBounds(null), DEFAULT_WINDOW_BOUNDS);
  assert.deepEqual(
    sanitizeWindowBounds({ width: 300, height: 200, left: -100, top: 40 }),
    { width: 800, height: 500, left: -100, top: 40 }
  );
  // 异常坐标忽略 left/top
  const bad = sanitizeWindowBounds({ width: 1400, height: 850, left: 99999, top: -99999 });
  assert.deepEqual(bad, { width: 1400, height: 850 });
});

test('状态保存与重新加载恢复完整数据', async () => {
  const storage = createMemoryStorage();
  let { state } = await loadAppState(storage);

  state.layout.columnOrder = ['claude', 'chatgpt', 'gemini'];
  state.layout.columnWidths = { claude: 0.4, chatgpt: 0.35, gemini: 0.25 };
  const added = addTab(state.panes, 'claude', { name: 'TAOX', startUrl: 'https://claude.ai/project/p1' });
  state.panes = recordTabNavigation(added.panes, 'claude', added.tab.id, {
    url: 'https://claude.ai/chat/abcdef1234',
    title: '架构讨论 | Claude',
    now: 1700000000000
  });

  await saveAppState(storage, state);
  const reloaded = await loadAppState(storage);

  assert.deepEqual(reloaded.state.layout.columnOrder, ['claude', 'chatgpt', 'gemini']);
  assert.equal(reloaded.state.panes.claude.tabs.length, 2);
  assert.equal(reloaded.state.panes.claude.tabs[1].name, 'TAOX');
  assert.equal(reloaded.state.panes.claude.tabs[1].sessions[0].title, '架构讨论');
});

test('从旧版 multai.state 平滑迁移', async () => {
  const storage = createMemoryStorage({
    [LEGACY_STATE_KEY]: {
      crew: ['claude', 'gemini', 'grok'],
      promptCollapsed: false
    }
  });
  const { state, migrated } = await loadAppState(storage);
  assert.equal(migrated, true);
  assert.deepEqual(state.layout.columnOrder, ['claude', 'gemini', 'chatgpt']);
  assert.deepEqual(state.layout.hiddenPanes, ['chatgpt']);
  assert.equal(state.promptCollapsed, false);
  assert.ok(storage.dump()[STATE_KEY]);
});

test('右键转发菜单树生成与 menuItemId 解析', async () => {
  const storage = createMemoryStorage();
  const { state } = await loadAppState(storage);
  const added = addTab(state.panes, 'claude', { name: 'TAOX' });
  const items = buildForwardMenuItems(added.panes, ['chatgpt', 'claude', 'gemini'], true);

  assert.equal(items[0].id, CONTEXT_MENU_ROOT_ID);
  assert.equal(items[0].visible, true);

  const tabItem = items.find(i => i.title === 'TAOX');
  assert.ok(tabItem);
  assert.deepEqual(parseForwardMenuItemId(tabItem.id), {
    providerId: 'claude',
    tabId: added.tab.id
  });
  assert.equal(parseForwardMenuItemId('unrelated-id'), null);
});
