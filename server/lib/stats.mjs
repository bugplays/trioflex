import fs from 'node:fs';
import path from 'node:path';
import { loadUserConfig } from './config.mjs';
import { readJsonSafe } from './detached-process.mjs';

const MAX_REASONABLE_TURN_SEC = 4 * 3600; // 单轮上限 4 小时，过滤休眠/异常脏数据

function resolveStatsTimeZone(tz) {
  const s = String(tz || '').trim();
  if (s && s !== 'auto') {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: s }).format(new Date());
      return s;
    } catch {}
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Edmonton';
  } catch {
    return 'America/Edmonton';
  }
}

function formatDayKey(tsMs, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(tsMs));
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {}
  return new Date(tsMs).toISOString().slice(0, 10);
}

function formatHourKey(tsMs, timeZone) {
  try {
    const h = Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone,
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(new Date(tsMs)),
    );
    if (Number.isInteger(h) && h >= 0 && h <= 23) return h;
  } catch {}
  return new Date(tsMs).getUTCHours();
}

function extractProjectName(cwd, fallbackTitle = '') {
  const s = String(cwd || '').trim();
  if (!s || s === '/tmp') return fallbackTitle || '纯聊天';
  const parts = s.replace(/\/+$/, '').split('/').filter(Boolean);
  if (parts.length >= 2 && parts[parts.length - 1] === 'code') {
    return parts[parts.length - 2];
  }
  return parts[parts.length - 1] || fallbackTitle || '未命名项目';
}

function formatLocalDateTime(tsMs, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(tsMs));
    const get = (t) => parts.find((p) => p.type === t)?.value || '';
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
  } catch {
    return new Date(tsMs).toISOString().slice(0, 16).replace('T', ' ');
  }
}

/**
 * 估算用户在工作台前的真实投入时长（秒）：
 * 相邻两次发送间隔 <= 5 分钟视为连续在屏幕前交互；
 * 超过 5 分钟说明 AI 在后台跑或你在忙别的，仅按单次阅读与发指令估算 90 秒。
 */
export function estimateUserActiveSeconds(timestampsMs = [], { gapLimitMs = 5 * 60_000, singleTurnSec = 90 } = {}) {
  const sorted = timestampsMs.filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  let totalSec = singleTurnSec;
  for (let i = 1; i < sorted.length; i++) {
    const delta = sorted[i] - sorted[i - 1];
    if (delta <= gapLimitMs) {
      totalSec += Math.round(delta / 1000);
    } else {
      totalSec += singleTurnSec;
    }
  }
  return totalSec;
}

/**
 * 合并重叠时间区间，计算真实的墙钟忙碌时长（秒）
 */
export function mergeIntervalsSeconds(intervals = []) {
  const clean = intervals
    .filter((iv) => Number.isFinite(iv[0]) && Number.isFinite(iv[1]) && iv[1] > iv[0])
    .sort((a, b) => a[0] - b[0]);
  if (!clean.length) return 0;
  let totalMs = 0;
  let [curStart, curEnd] = clean[0];
  for (let i = 1; i < clean.length; i++) {
    const [s, e] = clean[i];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      totalMs += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  totalMs += curEnd - curStart;
  return Math.round(totalMs / 1000);
}

export function appendRunStatRecord(dataDir, record) {
  if (!dataDir || !record) return;
  try {
    const statsFile = path.join(dataDir, 'stats.jsonl');
    const startedMs = Date.parse(record.startedAt || '');
    const finishedMs = Date.parse(record.finishedAt || '');
    const rawDur =
      Number.isFinite(startedMs) && Number.isFinite(finishedMs) && finishedMs >= startedMs
        ? Math.round((finishedMs - startedMs) / 1000)
        : 0;
    const durationSec = Math.max(0, Math.min(MAX_REASONABLE_TURN_SEC, rawDur));
    const entry = {
      id: String(record.id || `stat_${Date.now()}`),
      tabId: record.tabId || null,
      provider: record.provider || 'unknown',
      machine: record.machine || 'local',
      project: extractProjectName(record.cwd, record.projectTitle || ''),
      startedAt: record.startedAt || new Date().toISOString(),
      finishedAt: record.finishedAt || new Date().toISOString(),
      durationSec,
      toolsCount: Number(record.toolsCount) || 0,
      status: record.status || 'completed',
    };
    fs.mkdirSync(dataDir, { recursive: true });
    fs.appendFileSync(statsFile, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // 统计写入失败绝不影响主流程
  }
}

function loadAllStatRecords(store) {
  const dataDir = store.dataDir;
  const byId = new Map();
  const seenMsgKeys = new Set();

  // 1. 读取永久统计账本 stats.jsonl
  const statsFile = path.join(dataDir, 'stats.jsonl');
  if (fs.existsSync(statsFile)) {
    try {
      const lines = fs.readFileSync(statsFile, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        try {
          const rec = JSON.parse(t);
          if (rec?.id && rec.startedAt) {
            byId.set(rec.id, rec);
            if (rec.tabId && rec.startedAt) {
              seenMsgKeys.add(`${rec.tabId}:${String(rec.startedAt).slice(0, 16)}`);
            }
          }
        } catch {}
      }
    } catch {}
  }

  // 建立 tabId -> 元数据映射，方便补齐项目名/机器/平台
  const tabMetaMap = new Map();
  const state = store.getState?.() || {};
  for (const bucket of [state.tabs, state.closedTabs]) {
    if (!bucket) continue;
    for (const p of Object.keys(bucket)) {
      for (const tab of bucket[p] || []) {
        if (tab?.id) tabMetaMap.set(tab.id, tab);
      }
    }
  }

  // 2. 回填现有 runs/*/meta.json（尚未写入 stats.jsonl 的历史记录）
  const runsDir = path.join(dataDir, 'runs');
  if (fs.existsSync(runsDir)) {
    try {
      for (const ent of fs.readdirSync(runsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const meta = readJsonSafe(path.join(runsDir, ent.name, 'meta.json'));
        if (!meta?.runId || !meta.startedAt || !meta.finishedAt) continue;
        if (byId.has(meta.runId)) continue;
        const startedMs = Date.parse(meta.startedAt);
        const finishedMs = Date.parse(meta.finishedAt);
        if (!Number.isFinite(startedMs) || !Number.isFinite(finishedMs) || finishedMs < startedMs) continue;
        const durationSec = Math.min(MAX_REASONABLE_TURN_SEC, Math.round((finishedMs - startedMs) / 1000));
        const tab = tabMetaMap.get(meta.tabId);
        byId.set(meta.runId, {
          id: meta.runId,
          tabId: meta.tabId || null,
          provider: meta.provider || tab?.provider || 'unknown',
          machine: meta.machine || tab?.machine || 'local',
          project: extractProjectName(meta.cwd || tab?.projectPath, tab?.title || ''),
          startedAt: meta.startedAt,
          finishedAt: meta.finishedAt,
          durationSec,
          toolsCount: 0,
          status: meta.status || 'completed',
        });
        if (meta.tabId) {
          seenMsgKeys.add(`${meta.tabId}:${String(meta.startedAt).slice(0, 16)}`);
        }
      }
    } catch {}
  }

  // 3. 回填 transcripts/*.json 里带 createdAt + finishedAt 的助手回复（补充工具步数与更早期历史）
  const trDir = path.join(dataDir, 'transcripts');
  if (fs.existsSync(trDir)) {
    try {
      for (const file of fs.readdirSync(trDir)) {
        if (!file.endsWith('.json')) continue;
        const tabId = file.replace(/\.json$/, '');
        const tab = tabMetaMap.get(tabId);
        const msgs = readJsonSafe(path.join(trDir, file));
        if (!Array.isArray(msgs)) continue;
        for (const m of msgs) {
          if (m?.role !== 'assistant' || !m.createdAt || !m.finishedAt) continue;
          const key = `${tabId}:${String(m.createdAt).slice(0, 16)}`;
          if (seenMsgKeys.has(key)) {
            // 如果已有对应 run 记录但缺 toolsCount，顺手补上
            const toolLen = Array.isArray(m.tools) ? m.tools.length : 0;
            if (toolLen > 0) {
              for (const rec of byId.values()) {
                if (rec.tabId === tabId && String(rec.startedAt).slice(0, 16) === String(m.createdAt).slice(0, 16) && !rec.toolsCount) {
                  rec.toolsCount = toolLen;
                }
              }
            }
            continue;
          }
          const startedMs = Date.parse(m.createdAt);
          const finishedMs = Date.parse(m.finishedAt);
          if (!Number.isFinite(startedMs) || !Number.isFinite(finishedMs) || finishedMs < startedMs) continue;
          const durationSec = Math.min(MAX_REASONABLE_TURN_SEC, Math.round((finishedMs - startedMs) / 1000));
          const recId = `msg_${m.id || key}`;
          byId.set(recId, {
            id: recId,
            tabId,
            provider: tab?.provider || 'unknown',
            machine: tab?.machine || 'local',
            project: extractProjectName(tab?.projectPath, tab?.title || ''),
            startedAt: m.createdAt,
            finishedAt: m.finishedAt,
            durationSec,
            toolsCount: Array.isArray(m.tools) ? m.tools.length : 0,
            status: m.status || 'completed',
          });
          seenMsgKeys.add(key);
        }
      }
    } catch {}
  }

  return [...byId.values()];
}

function pickAchievementBadge(turns, aiTotalSec, concurrencyBoost) {
  if (turns <= 0) {
    return { icon: '☕', title: '整装待发', subtitle: '发出第一条指令，开启今日 AI 加速！' };
  }
  if (turns >= 60 || aiTotalSec >= 6 * 3600) {
    return {
      icon: '👑',
      title: '指挥官满载',
      subtitle: concurrencyBoost >= 1.5
        ? `多线并行加速 ${concurrencyBoost.toFixed(1)}x，一人顶一个研发小队！`
        : '全天火力拉满，产出惊人！',
    };
  }
  if (turns >= 25 || aiTotalSec >= 2 * 3600) {
    return {
      icon: '🚀',
      title: '多线狂飙',
      subtitle: concurrencyBoost >= 1.3
        ? `并行效率 ${concurrencyBoost.toFixed(1)}x，AI 军团正全速替你推进！`
        : '节奏极稳，AI 持续高强度产出中！',
    };
  }
  if (turns >= 8 || aiTotalSec >= 25 * 60) {
    return {
      icon: '⚡',
      title: '高效推进',
      subtitle: '状态火热，多个任务稳步落地。',
    };
  }
  return {
    icon: '🔥',
    title: '热身完毕',
    subtitle: '已经开张，随时继续派活给 AI 们！',
  };
}

function loadAccHistoryDays(dataDir) {
  const file = path.join(dataDir, 'acc-history.json');
  const raw = readJsonSafe(file);
  if (!raw || !Array.isArray(raw.rows)) return [];
  return raw.rows;
}

export function buildWorkstationStats(store, { range = '7d', nowMs = Date.now() } = {}) {
  const cfg = loadUserConfig({ dataDir: store.dataDir });
  const timeZone = resolveStatsTimeZone(cfg.timezone);
  const allRecords = loadAllStatRecords(store);
  const accRows = loadAccHistoryDays(store.dataDir);

  const todayKey = formatDayKey(nowMs, timeZone);

  // 统计本地 TrioFlex 每天的记录数与总时长，以及 ACC 每天的总轮数与总时长：
  // 对历史天（非今天），按天对比两份来源，谁更完整就选用谁（避免某天仅在 TrioFlex 跑了一小部分任务、却丢掉终端/其他机器在 ACC 里的全量记录），
  // 且同一天严格二选一，绝不叠加双算。
  const localDaySummary = new Map();
  for (const r of allRecords) {
    const ms = Date.parse(r.startedAt || '');
    if (!Number.isFinite(ms)) continue;
    const dk = formatDayKey(ms, timeZone);
    const cur = localDaySummary.get(dk) || { turns: 0, durationSec: 0 };
    cur.turns += 1;
    cur.durationSec += Math.max(0, Number(r.durationSec) || 0);
    localDaySummary.set(dk, cur);
  }
  const accDaySummary = new Map();
  for (const row of accRows) {
    if (!row?.day || row.day === todayKey) continue;
    const cur = accDaySummary.get(row.day) || { turns: 0, durationSec: 0 };
    cur.turns += Math.max(0, Number(row.turns) || 0);
    cur.durationSec += Math.max(0, Number(row.aiDurationSec) || 0);
    accDaySummary.set(row.day, cur);
  }
  const accBackfillDaySet = new Set();
  for (const [day, accSum] of accDaySummary.entries()) {
    const localSum = localDaySummary.get(day) || { turns: 0, durationSec: 0 };
    if (accSum.turns > localSum.turns || accSum.durationSec > localSum.durationSec * 1.2) {
      accBackfillDaySet.add(day);
    }
  }
  const accBackfillRows = accRows.filter((row) => row?.day && accBackfillDaySet.has(row.day));

  // 计算连续开工天数（Streak，基于本地实测 + ACC 历史回填）
  const activeDaysSet = new Set();
  for (const r of allRecords) {
    const ms = Date.parse(r.startedAt || '');
    if (Number.isFinite(ms)) activeDaysSet.add(formatDayKey(ms, timeZone));
  }
  for (const row of accBackfillRows) {
    if (row.day && (row.turns > 0 || row.aiDurationSec > 0)) {
      activeDaysSet.add(row.day);
    }
  }
  let streakDays = 0;
  for (let offset = 0; offset < 365; offset++) {
    const k = formatDayKey(nowMs - offset * 86400_000, timeZone);
    if (activeDaysSet.has(k)) {
      streakDays++;
    } else if (offset === 0) {
      // 今天还没开始也允许看截至昨天的连胜
      continue;
    } else {
      break;
    }
  }

  // 按 range 过滤记录
  const rangeDays = range === 'today' ? 1 : range === '30d' ? 30 : range === 'all' ? null : 7;
  const allowedDayKeys = rangeDays
    ? new Set(Array.from({ length: rangeDays }, (_, i) => formatDayKey(nowMs - i * 86400_000, timeZone)))
    : null;

  const filtered = allRecords.filter((r) => {
    const ms = Date.parse(r.startedAt || '');
    if (!Number.isFinite(ms)) return false;
    const dk = formatDayKey(ms, timeZone);
    // 该天已选用 ACC 历史回填时，不再叠加本地零星记录避免双算
    if (accBackfillDaySet.has(dk)) return false;
    if (!allowedDayKeys) return true;
    return allowedDayKeys.has(dk);
  });

  let aiTotalSec = 0;
  let totalTools = 0;
  const intervals = [];
  const startTimestamps = [];
  const activeTabIds = new Set();
  const byMachine = new Map();
  const byProvider = new Map();
  const byProject = new Map();
  const hourlyCounts = Array.from({ length: 24 }, (_, hour) => ({ hour, turns: 0, durationSec: 0 }));

  const bump = (map, key, dur, tools) => {
    const cur = map.get(key) || { key, turns: 0, durationSec: 0, toolsCount: 0 };
    cur.turns += 1;
    cur.durationSec += dur;
    cur.toolsCount += tools;
    map.set(key, cur);
  };

  for (const r of filtered) {
    const startMs = Date.parse(r.startedAt);
    const dur = Math.max(0, Number(r.durationSec) || 0);
    const endMs = startMs + dur * 1000;
    const tools = Math.max(0, Number(r.toolsCount) || 0);
    aiTotalSec += dur;
    totalTools += tools;
    startTimestamps.push(startMs);
    if (r.tabId) activeTabIds.add(r.tabId);
    if (dur > 0) intervals.push([startMs, endMs]);
    bump(byMachine, r.machine || 'local', dur, tools);
    bump(byProvider, r.provider || 'unknown', dur, tools);
    bump(byProject, r.project || '纯聊天', dur, tools);
    const hr = formatHourKey(startMs, timeZone);
    hourlyCounts[hr].turns += 1;
    hourlyCounts[hr].durationSec += dur;
  }

  let wallBusySec = mergeIntervalsSeconds(intervals);
  let userActiveSec = estimateUserActiveSeconds(startTimestamps);
  let totalTurns = filtered.length;

  // 合并 ACC 历史回填行（仅在选 7d / 30d / all 且对应日期本地数据不足时生效）
  const accProjects = new Set();
  for (const row of accBackfillRows) {
    if (allowedDayKeys && !allowedDayKeys.has(row.day)) continue;
    const turns = Math.max(0, Number(row.turns) || 0);
    const dur = Math.max(0, Number(row.aiDurationSec) || 0);
    const tools = Math.max(0, Number(row.toolsCount) || 0);
    const wall = Math.max(0, Number(row.wallBusySec) || Math.round(dur / 1.45));
    const userSec = Math.max(0, Number(row.userActiveSec) || Math.round(dur / 2.2));
    totalTurns += turns;
    aiTotalSec += dur;
    wallBusySec += wall;
    userActiveSec += userSec;
    totalTools += tools;
    if (row.project) accProjects.add(`${row.day}:${row.project}`);
    bump(byMachine, row.machine || 'studio', dur, tools);
    byMachine.get(row.machine || 'studio').turns += turns - 1;
    bump(byProvider, row.provider || 'claude', dur, tools);
    byProvider.get(row.provider || 'claude').turns += turns - 1;
    bump(byProject, row.project || '未分类', dur, tools);
    byProject.get(row.project || '未分类').turns += turns - 1;
  }

  const concurrencyBoost = wallBusySec > 0 ? Number((aiTotalSec / wallBusySec).toFixed(2)) : 1;
  const leverageRatio = userActiveSec > 0 ? Number((aiTotalSec / userActiveSec).toFixed(2)) : 1;

  // 每日趋势（固定返回近 14 天或 30 天，方便画柱状图）
  const chartSpan = range === '30d' ? 30 : 14;
  const dailyMap = new Map();
  for (let i = chartSpan - 1; i >= 0; i--) {
    const key = formatDayKey(nowMs - i * 86400_000, timeZone);
    dailyMap.set(key, {
      day: key,
      label: key.slice(5), // MM-DD
      isToday: key === todayKey,
      turns: 0,
      aiDurationSec: 0,
      intervals: [],
    });
  }
  for (const r of allRecords) {
    const startMs = Date.parse(r.startedAt || '');
    if (!Number.isFinite(startMs)) continue;
    const dk = formatDayKey(startMs, timeZone);
    if (accBackfillDaySet.has(dk)) continue;
    const bucket = dailyMap.get(dk);
    if (!bucket) continue;
    const dur = Math.max(0, Number(r.durationSec) || 0);
    bucket.turns += 1;
    bucket.aiDurationSec += dur;
    if (dur > 0) bucket.intervals.push([startMs, startMs + dur * 1000]);
  }
  for (const row of accBackfillRows) {
    const bucket = dailyMap.get(row.day);
    if (!bucket) continue;
    bucket.turns += Math.max(0, Number(row.turns) || 0);
    bucket.aiDurationSec += Math.max(0, Number(row.aiDurationSec) || 0);
    bucket.accWallBusySec = (bucket.accWallBusySec || 0) + Math.max(0, Number(row.wallBusySec) || 0);
  }
  const daily = [...dailyMap.values()].map((d) => ({
    day: d.day,
    label: d.label,
    isToday: d.isToday,
    turns: d.turns,
    aiDurationSec: d.aiDurationSec,
    wallBusySec: mergeIntervalsSeconds(d.intervals) + (d.accWallBusySec || 0),
  }));

  const sortByDur = (map) =>
    [...map.values()].sort((a, b) => b.durationSec - a.durationSec || b.turns - a.turns);

  const badge = pickAchievementBadge(totalTurns, aiTotalSec, concurrencyBoost);

  return {
    range,
    timeZone,
    todayKey,
    generatedAtLocal: formatLocalDateTime(nowMs, timeZone),
    streakDays,
    badge,
    summary: {
      turns: totalTurns,
      activeSessions: activeTabIds.size + accProjects.size,
      userActiveSec,
      aiTotalSec,
      wallBusySec,
      concurrencyBoost,
      leverageRatio,
      totalTools,
    },
    daily,
    hourly: hourlyCounts,
    byMachine: sortByDur(byMachine),
    byProvider: sortByDur(byProvider),
    topProjects: sortByDur(byProject).slice(0, 6),
  };
}
