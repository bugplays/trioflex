import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { saveUserConfig } from '../server/lib/config.mjs';
import { appendRunStatRecord, buildWorkstationStats, mergeIntervalsSeconds } from '../server/lib/stats.mjs';
import { TrioStore } from '../server/lib/store.mjs';

test('mergeIntervalsSeconds 正确合并重叠并发区间计算真实墙钟忙时', () => {
  const base = Date.parse('2026-11-27T18:00:00Z');
  // 0~60s 和 30~120s 重叠 -> 合并后 120s；再加上 200~260s (60s) -> 共 180s
  const sec = mergeIntervalsSeconds([
    [base, base + 60_000],
    [base + 30_000, base + 120_000],
    [base + 200_000, base + 260_000],
  ]);
  assert.equal(sec, 180);
});

test('buildWorkstationStats 汇总并发倍率、机器/AI 分工、热门项目与每日趋势', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-stats-test-'));
  try {
    saveUserConfig({ timezone: 'America/Edmonton' }, { dataDir: dir });
    const store = new TrioStore(dir);
    const nowMs = Date.parse('2026-11-27T20:00:00-06:00');
    appendRunStatRecord(dir, {
      id: 'run_1',
      tabId: 'tab_1',
      provider: 'claude',
      machine: 'studio',
      cwd: '/tmp/taox/code',
      startedAt: '2026-11-27T19:00:00-06:00',
      finishedAt: '2026-11-27T19:10:00-06:00',
      toolsCount: 12,
      status: 'completed',
    });
    appendRunStatRecord(dir, {
      id: 'run_2',
      tabId: 'tab_2',
      provider: 'gemini',
      machine: 'mini',
      cwd: '/tmp/trioflex/code',
      startedAt: '2026-11-27T19:05:00-06:00',
      finishedAt: '2026-11-27T19:15:00-06:00',
      toolsCount: 8,
      status: 'completed',
    });

    const stats = buildWorkstationStats(store, { range: 'today', nowMs });
    assert.equal(stats.summary.turns, 2);
    assert.equal(stats.summary.activeSessions, 2);
    assert.equal(stats.summary.userActiveSec, 390); // 19:00 -> 19:05 (5m) + 90s = 390s
    assert.equal(stats.summary.aiTotalSec, 1200); // 10m + 10m = 20m
    assert.equal(stats.summary.wallBusySec, 900); // 19:00~19:15 = 15m
    assert.equal(stats.summary.concurrencyBoost, 1.33);
    assert.equal(stats.summary.totalTools, 20);
    assert.match(stats.generatedAtLocal, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.equal(stats.byMachine.length, 2);
    assert.equal(stats.byProvider.length, 2);
    assert.equal(stats.topProjects[0].key, 'taox');
    assert.equal(stats.streakDays, 1);

    // 同一天即使本地已有 >= 10 条记录（例如仅在 Trioflex 跑了 12 轮），只要 ACC 全量（40 轮）更完整，
    // 仍应自动选用 ACC 全量且不与本地 12 轮重复叠加（避免丢失终端/其他机器的工作量）
    for (let i = 0; i < 12; i++) {
      appendRunStatRecord(dir, {
        id: `run_partial_yesterday_${i}`,
        tabId: 'tab_1',
        provider: 'claude',
        machine: 'studio',
        cwd: '/tmp/taox/code',
        startedAt: `2026-11-26T15:${String(i * 2).padStart(2, '0')}:00-06:00`,
        finishedAt: `2026-11-26T15:${String(i * 2 + 1).padStart(2, '0')}:00-06:00`,
        toolsCount: 2,
        status: 'completed',
      });
    }

    // 写入 acc-history.json 验证历史天补齐与连胜天数合并（不与同一天零星本地记录重复叠加）
    fs.writeFileSync(
      path.join(dir, 'acc-history.json'),
      JSON.stringify({
        source: 'acc',
        rows: [
          {
            day: '2026-11-26',
            machine: 'studio',
            provider: 'claude',
            project: 'jotbean',
            turns: 40,
            aiDurationSec: 3600,
            wallBusySec: 2400,
            userActiveSec: 1600,
            toolsCount: 180,
          },
        ],
      }),
      'utf8',
    );
    const stats7d = buildWorkstationStats(store, { range: '7d', nowMs });
    assert.equal(stats7d.summary.turns, 42);
    assert.equal(stats7d.streakDays, 2);
    assert.equal(stats7d.topProjects[0].key, 'jotbean');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
