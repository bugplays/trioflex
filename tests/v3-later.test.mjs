import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TrioStore, splitLaterText } from '../server/lib/store.mjs';

test('TrioStore Later 稍后处理列表支持新增、完成、恢复、删除并跨重启持久化', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-later-test-'));
  try {
    const store = new TrioStore(dir);
    assert.deepEqual(store.listLaterItems(), []);

    const item = store.addLaterItem({
      text: 'P0-3 多国家号码扩展调研',
      sourceTabId: 'tab_demo',
      sourceTitle: 'taox',
      sourceProvider: 'gemini',
      sourceMachine: 'studio',
    });
    assert.equal(item.done, false);
    assert.equal(item.sourceTitle, 'taox');
    assert.equal(store.listLaterItems().length, 1);

    const updated = store.updateLaterItem(item.id, { done: true });
    assert.equal(updated.done, true);
    assert.ok(updated.doneAt);

    // 模拟重启重新加载
    const store2 = new TrioStore(dir);
    assert.equal(store2.listLaterItems().length, 1);
    assert.equal(store2.listLaterItems()[0].done, true);

    assert.equal(store2.deleteLaterItem(item.id), true);
    assert.equal(store2.listLaterItems().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('splitLaterText 与 splitLaterItem 自动跳过开场白并原地拆成多条独立待办', () => {
  const sample = [
    '太好了，验证全部跑通！',
    '你接下来想先推进哪一块：',
    '1. iOS App 端：把未接来电和黑名单做到 App 里',
    '2. P0-3 多国家号码扩展：先核实 Telnyx 英国号码',
    '3. 继续清积压 PR：把 PR #116 和 PR #117 合并上线',
    '4. 直接进 P1：自定义保号语音提示',
  ].join('\n');

  const parts = splitLaterText(sample);
  assert.equal(parts.length, 4);
  assert.ok(parts[0].startsWith('iOS App 端'));
  assert.ok(parts[3].startsWith('直接进 P1'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-later-split-'));
  try {
    const store = new TrioStore(dir);
    const big = store.addLaterItem({
      text: sample,
      sourceTabId: 'tab_taox',
      sourceTitle: 'taox',
      sourceProvider: 'gemini',
      sourceMachine: 'studio',
    });
    const created = store.splitLaterItem(big.id);
    assert.equal(created.length, 4);
    assert.equal(store.listLaterItems().length, 4);
    assert.equal(store.listLaterItems()[0].sourceTitle, 'taox');
    assert.equal(store.listLaterItems()[0].sourceTabId, 'tab_taox');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
