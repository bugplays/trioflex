import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_ACTIVE_IFRAMES_PER_PANE, touchLru, removeFromLru } from '../extension/src/shared/lru.js';

test('每栏默认最多保留最近 3 个活跃 iframe', () => {
  assert.equal(MAX_ACTIVE_IFRAMES_PER_PANE, 3);

  let lru = [];
  let res = touchLru(lru, 't1');
  assert.deepEqual(res, { nextList: ['t1'], evicted: [] });
  lru = res.nextList;

  res = touchLru(lru, 't2');
  lru = res.nextList;
  res = touchLru(lru, 't3');
  lru = res.nextList;
  assert.deepEqual(lru, ['t3', 't2', 't1']);

  // 访问 t1，t1 置顶，不淘汰
  res = touchLru(lru, 't1');
  assert.deepEqual(res, { nextList: ['t1', 't3', 't2'], evicted: [] });
  lru = res.nextList;

  // 新增第 4 个，淘汰最久的 t2
  res = touchLru(lru, 't4');
  assert.deepEqual(res, { nextList: ['t4', 't1', 't3'], evicted: ['t2'] });

  // 移除 t1
  assert.deepEqual(removeFromLru(res.nextList, 't1'), ['t4', 't3']);
});
