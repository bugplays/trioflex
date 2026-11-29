import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PROVIDER_ORDER,
  MIN_PANE_WIDTH,
  createDefaultLayout,
  normalizeLayout,
  getVisiblePanes,
  toggleMaximize,
  toggleMaximizeByIndex,
  hidePane,
  showPane,
  restoreAllPanes,
  reorderColumns,
  computePanePixelWidths,
  resizeAdjacentPanes
} from '../extension/src/shared/layout.js';

test('默认布局包含三栏且等宽', () => {
  const layout = createDefaultLayout();
  assert.deepEqual(layout.columnOrder, ['chatgpt', 'claude', 'gemini']);
  assert.deepEqual(getVisiblePanes(layout), ['chatgpt', 'claude', 'gemini']);
  assert.equal(layout.maximizedPane, null);
  assert.deepEqual(layout.hiddenPanes, []);
});

test('归一化布局自动补全缺失栏并防止全部隐藏', () => {
  const norm = normalizeLayout({
    columnOrder: ['gemini', 'unknown', 'claude'],
    columnWidths: { chatgpt: 2, claude: 2, gemini: 6 },
    hiddenPanes: ['chatgpt', 'claude', 'gemini'],
    maximizedPane: 'invalid'
  });
  assert.deepEqual(norm.columnOrder, ['gemini', 'claude', 'chatgpt']);
  assert.equal(norm.maximizedPane, null);
  assert.equal(norm.hiddenPanes.length, 2);
  assert.deepEqual(getVisiblePanes(norm), ['gemini']);
  const sum = Object.values(norm.columnWidths).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-6);
});

test('最大化、快捷键按序切换与恢复三栏', () => {
  let layout = createDefaultLayout();
  layout = toggleMaximizeByIndex(layout, 1); // claude
  assert.equal(layout.maximizedPane, 'claude');
  assert.deepEqual(getVisiblePanes(layout), ['claude']);

  // 再按一次恢复
  layout = toggleMaximizeByIndex(layout, 1);
  assert.equal(layout.maximizedPane, null);
  assert.deepEqual(getVisiblePanes(layout), DEFAULT_PROVIDER_ORDER);

  // 隐藏后再恢复三栏
  layout = hidePane(layout, 'chatgpt');
  layout = toggleMaximize(layout, 'gemini');
  layout = restoreAllPanes(layout);
  assert.deepEqual(getVisiblePanes(layout), DEFAULT_PROVIDER_ORDER);
});

test('不能隐藏最后一栏，且显示栏位会取消隐藏', () => {
  let layout = createDefaultLayout();
  layout = hidePane(layout, 'chatgpt');
  layout = hidePane(layout, 'claude');
  assert.deepEqual(getVisiblePanes(layout), ['gemini']);

  const unchanged = hidePane(layout, 'gemini');
  assert.deepEqual(getVisiblePanes(unchanged), ['gemini']);

  layout = showPane(layout, 'claude');
  assert.deepEqual(getVisiblePanes(layout), ['claude', 'gemini']);
});

test('拖拽调换三栏顺序与拖动分隔线遵守最小宽度', () => {
  let layout = createDefaultLayout();
  layout = reorderColumns(layout, 'gemini', 'chatgpt');
  assert.deepEqual(layout.columnOrder, ['gemini', 'chatgpt', 'claude']);

  const px = computePanePixelWidths(layout, 1212, 6, MIN_PANE_WIDTH);
  assert.equal(px.gemini + px.chatgpt + px.claude, 1200);

  // 尝试把左栏拖到小于最小宽度
  layout = resizeAdjacentPanes(layout, 'gemini', 'chatgpt', 100, 700, MIN_PANE_WIDTH);
  const pxAfter = computePanePixelWidths(layout, 1212, 6, MIN_PANE_WIDTH);
  assert.ok(pxAfter.gemini >= MIN_PANE_WIDTH);
  assert.ok(pxAfter.chatgpt >= MIN_PANE_WIDTH);
  assert.equal(pxAfter.gemini + pxAfter.chatgpt + pxAfter.claude, 1200);
});
