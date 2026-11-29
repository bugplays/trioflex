import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  detectLocalMachine,
  formatCalgaryTime,
  runShellOnMachine,
  spawnOnMachine,
} from './env.mjs';

let cachedQuotas = null;
let cachedAt = 0;
let lastClaudeQuota = null;
let quotaCacheFile = null;
let loadedFromDisk = false;

const CLAUDE_GROUP_LABELS = {
  '': '',
  opus: 'Opus',
  sonnet: 'Sonnet',
  fable: 'Fable',
  oauth_apps: '第三方应用',
};

export function configureQuotasStore(dataDir) {
  quotaCacheFile = dataDir ? path.join(dataDir, 'claude-quota.json') : null;
  loadedFromDisk = false;
  lastClaudeQuota = null;
  cachedQuotas = null;
  cachedAt = 0;
  loadPersistedClaudeQuota();
}

function loadPersistedClaudeQuota() {
  if (loadedFromDisk) return lastClaudeQuota;
  loadedFromDisk = true;
  if (!quotaCacheFile) return lastClaudeQuota;
  try {
    if (!fs.existsSync(quotaCacheFile)) return lastClaudeQuota;
    const parsed = JSON.parse(fs.readFileSync(quotaCacheFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && typeof parsed.summary === 'string') {
      lastClaudeQuota = parsed;
    }
  } catch {
    // 忽略损坏的缓存文件
  }
  return lastClaudeQuota;
}

function persistClaudeQuota(quota) {
  if (!quotaCacheFile || !quota) return;
  try {
    fs.mkdirSync(path.dirname(quotaCacheFile), { recursive: true });
    const tmp = `${quotaCacheFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(quota, null, 2), 'utf8');
    fs.renameSync(tmp, quotaCacheFile);
  } catch {
    // 持久化失败不影响主流程
  }
}

/**
 * 解析 `agy -p "/usage" --output-format json` 的输出
 */
export function parseGeminiUsageJson(raw) {
  let obj;
  try {
    obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  const groups = obj?.command?.data?.groups || obj?.data?.groups || [];
  const geminiGroup =
    groups.find((g) => /gemini/i.test(g.name || g.group_name || '')) || groups[0];
  if (!geminiGroup || !Array.isArray(geminiGroup.buckets)) return null;

  let fiveHour = null;
  let weekly = null;
  for (const b of geminiGroup.buckets) {
    const pct =
      typeof b.remaining_fraction === 'number'
        ? Math.round(b.remaining_fraction * 100)
        : null;
    const label = String(b.label || b.name || b.bucket_type || '').toLowerCase();
    const entry = {
      remainingPct: pct,
      resetAt: formatCalgaryTime(b.reset_time),
    };
    if (label.includes('five') || label.includes('5')) {
      fiveHour = entry;
    } else if (label.includes('week')) {
      weekly = entry;
    }
  }
  const parts = [];
  if (fiveHour?.remainingPct !== null && fiveHour?.remainingPct !== undefined) {
    parts.push(`5h ${fiveHour.remainingPct}%`);
  }
  if (weekly?.remainingPct !== null && weekly?.remainingPct !== undefined) {
    parts.push(`周 ${weekly.remainingPct}%`);
  }
  return {
    summary: parts.join(' · ') || '已就绪',
    detail: [
      fiveHour ? `5 小时剩余 ${fiveHour.remainingPct}%（${fiveHour.resetAt || '未开始'} 重置）` : '',
      weekly ? `每周剩余 ${weekly.remainingPct}%（${weekly.resetAt || '未开始'} 重置）` : '',
    ]
      .filter(Boolean)
      .join('；'),
    fiveHour,
    weekly,
  };
}

/**
 * 解析 `codex app-server` 的 `account/rateLimits/read` 返回值
 */
export function parseCodexRateLimits(result) {
  if (!result) return null;
  const rl = result.rateLimits || Object.values(result.rateLimitsByLimitId || {})[0];
  if (!rl) return null;
  const buckets = [];
  for (const key of ['primary', 'secondary']) {
    const b = rl[key];
    if (!b || typeof b.usedPercent !== 'number') continue;
    const rem = Math.max(0, Math.min(100, Math.round(100 - b.usedPercent)));
    const mins = b.windowDurationMins || 0;
    const label = mins === 10080 ? '周' : mins >= 1440 ? `${Math.round(mins / 1440)}天` : `${Math.round(mins / 60)}h`;
    buckets.push({
      label,
      remainingPct: rem,
      resetAt: formatCalgaryTime(b.resetsAt),
    });
  }
  const credits = (result.rateLimitResetCredits?.credits || []).filter((c) => c.status === 'available');
  const summary = buckets.map((b) => `${b.label} ${b.remainingPct}%`).join(' · ') || '已就绪';
  const detail = [
    ...buckets.map((b) => `${b.label}剩余 ${b.remainingPct}%（${b.resetAt || '-'} 重置）`),
    credits.length > 0 ? `重置券 ${credits.length} 张` : '',
  ]
    .filter(Boolean)
    .join('；');
  return {
    summary,
    detail,
    planType: rl.planType || null,
    ordinaryUsageAllowed: result.ordinaryUsageAllowed !== false,
    buckets,
    availableCredits: credits.length,
  };
}

/**
 * 解析 Anthropic `https://api.anthropic.com/api/oauth/usage` 返回值
 * 同时兼容老字段（five_hour / seven_day / seven_day_opus…）和新字段（limits 数组）
 */
export function parseClaudeOAuthUsage(data) {
  if (!data || typeof data !== 'object') return null;
  const found = new Map(); // `${group}::${mins}` -> { group, windowMinutes, usedPct, remainingPct, resetAt }

  const put = (group, mins, used, resetsAt) => {
    if (typeof used !== 'number' || Number.isNaN(used)) return;
    const usedPct = Math.max(0, Math.min(100, used));
    const remainingPct = Math.max(0, Math.min(100, Math.round(100 - usedPct)));
    const g = String(group || '').slice(0, 40);
    found.set(`${g}::${mins}`, {
      group: g,
      windowMinutes: mins,
      label: mins === 10080 ? '周' : '5h',
      usedPct: Math.round(usedPct * 10) / 10,
      remainingPct,
      resetAt: formatCalgaryTime(resetsAt),
    });
  };

  // 老格式：five_hour / seven_day / seven_day_opus / seven_day_sonnet
  for (const [key, w] of Object.entries(data)) {
    const m = key.match(/^(five_hour|seven_day)(?:_(\w+))?$/);
    if (!m || !w || typeof w !== 'object') continue;
    const rawGroup = m[2] || '';
    const group = CLAUDE_GROUP_LABELS[rawGroup] ?? rawGroup;
    const mins = m[1] === 'five_hour' ? 300 : 10080;
    put(group, mins, w.utilization, w.resets_at);
  }

  // 新格式：limits 数组（有则覆盖同组同窗口的老字段）
  if (Array.isArray(data.limits)) {
    for (const l of data.limits) {
      if (!l || typeof l !== 'object') continue;
      const kind = `${l.kind || ''} ${l.group || ''}`.toLowerCase();
      const mins = kind.includes('week')
        ? 10080
        : kind.includes('five') || kind.includes('session') || kind.includes('hour')
          ? 300
          : null;
      const scope = l.scope && typeof l.scope === 'object' ? l.scope : null;
      const modelName =
        scope?.model && typeof scope.model === 'object' ? scope.model.display_name || null : null;
      if (!mins || (scope && Object.keys(scope).length > 0 && !modelName)) continue;
      put(modelName || '', mins, l.percent, l.resets_at);
    }
  }

  if (found.size === 0) return null;

  const buckets = [...found.values()].sort((a, b) => {
    if (a.group !== b.group) {
      if (!a.group) return -1;
      if (!b.group) return 1;
      return a.group.localeCompare(b.group);
    }
    return a.windowMinutes - b.windowMinutes;
  });

  const fiveHour = buckets.find((b) => !b.group && b.windowMinutes === 300) || null;
  const weekly = buckets.find((b) => !b.group && b.windowMinutes === 10080) || null;

  const summaryParts = [];
  if (fiveHour) summaryParts.push(`5h ${fiveHour.remainingPct}%`);
  if (weekly) summaryParts.push(`周 ${weekly.remainingPct}%`);
  if (!summaryParts.length) {
    for (const b of buckets.slice(0, 2)) {
      summaryParts.push(`${b.group ? `${b.group} ` : ''}${b.label} ${b.remainingPct}%`);
    }
  }

  const detail = buckets
    .map((b) => {
      const prefix = b.group ? `${b.group} ` : '';
      const win = b.windowMinutes === 10080 ? '每周' : '5 小时';
      return `${prefix}${win}剩余 ${b.remainingPct}%（${b.resetAt || '-'} 重置）`;
    })
    .join('；');

  return {
    summary: summaryParts.join(' · ') || '会员正常',
    detail,
    source: 'oauth',
    hasPercent: true,
    fiveHour,
    weekly,
    buckets,
    updatedAt: new Date().toISOString(),
  };
}

export function updateClaudeRateLimitFromEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  loadPersistedClaudeQuota();
  const info = ev.rate_limit_info || ev;
  const status = info.status || ev.status;
  const resetsAt = info.resetsAt || info.resets_at;
  const rateLimitType = String(info.rateLimitType || info.rate_limit_type || '').toLowerCase();
  const utilization = typeof info.utilization === 'number' ? info.utilization : null;
  const remPct = utilization !== null ? Math.max(0, Math.min(100, Math.round((1 - utilization) * 100))) : null;

  // 若已有带百分比的额度信息，而本次事件只是普通的 allowed（不含使用率），不覆盖掉百分比
  if (remPct === null && (!status || status === 'allowed') && lastClaudeQuota?.hasPercent) {
    return null;
  }

  const resetStr = formatCalgaryTime(resetsAt);
  const windowPrefix = rateLimitType.includes('seven') || rateLimitType.includes('week')
    ? '周'
    : rateLimitType.includes('five') || rateLimitType.includes('hour')
      ? '5h'
      : '余';

  let summary = '会员正常';
  if (remPct !== null) {
    summary = `${windowPrefix} ${remPct}%`;
  } else if (status === 'allowed_warning') {
    summary = '接近限额';
  } else if (status && status !== 'allowed') {
    summary = String(status);
  }

  lastClaudeQuota = {
    summary,
    detail: [
      status ? `状态：${status}` : '',
      remPct !== null ? `剩余 ${remPct}%` : '',
      resetStr ? `${resetStr} 重置（卡尔加里）` : '',
    ]
      .filter(Boolean)
      .join('；'),
    source: 'stream_event',
    hasPercent: remPct !== null,
    updatedAt: new Date().toISOString(),
  };
  persistClaudeQuota(lastClaudeQuota);
  if (cachedQuotas) {
    cachedQuotas.claude = lastClaudeQuota;
  }
  return lastClaudeQuota;
}

/**
 * 读取本机 macOS 钥匙串里的 Claude Code OAuth 登录态（仅在内存中使用，绝不打印或保存令牌）
 */
function readLocalClaudeKeychainLogin() {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      { timeout: 8_000, maxBuffer: 256 * 1024 },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        try {
          const parsed = JSON.parse(stdout.trim());
          const oauth = parsed?.claudeAiOauth;
          if (!oauth || typeof oauth.accessToken !== 'string' || !oauth.accessToken) {
            return resolve(null);
          }
          let exp = typeof oauth.expiresAt === 'number' ? oauth.expiresAt : null;
          if (exp !== null && exp > 1e11) exp /= 1000;
          resolve({
            accessToken: oauth.accessToken,
            scopes: Array.isArray(oauth.scopes) ? oauth.scopes : [],
            expiresAtSec: exp,
          });
        } catch {
          resolve(null);
        }
      },
    );
  });
}

async function fetchClaudeQuotaFromStudio() {
  const studioPort = Number(process.env.TRIO_STUDIO_PORT || process.env.PORT || 3456);
  const res = await fetch(`http://studio:${studioPort}/api/quotas?localOnly=1`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) return null;
  const data = await res.json();
  const c = data?.claude;
  if (c && (c.hasPercent || c.source === 'oauth')) {
    return c;
  }
  return null;
}

/**
 * 实时查询 Claude 剩余额度（0 token，不调模型）：
 * 1. 优先读取本机钥匙串里的 Claude Code OAuth 登录态，直连 Anthropic /api/oauth/usage；
 *    令牌快过期时自动跑一次内置命令 `claude -p "/usage" --output-format json` 让 Claude Code 自行续期。
 * 2. 若本机（如 MacBook / mini）没有带 user:profile 的钥匙串令牌，尝试向 Studio 上的 Trioflex 借取实时额度。
 */
async function fetchClaudeQuota({ localOnly = false } = {}) {
  const local = detectLocalMachine();
  let login = await readLocalClaudeKeychainLogin();

  if (login && login.scopes.includes('user:profile')) {
    const nowSec = Date.now() / 1000;
    if (login.expiresAtSec !== null && login.expiresAtSec <= nowSec + 120) {
      // 让 Claude Code 自己续期（内置命令，0 token）
      await runShellOnMachine(local, 'claude -p "/usage" --output-format json', {
        timeoutMs: 30_000,
      }).catch(() => null);
      login = await readLocalClaudeKeychainLogin();
    }

    if (
      login &&
      login.scopes.includes('user:profile') &&
      (login.expiresAtSec === null || login.expiresAtSec > Date.now() / 1000 + 30)
    ) {
      try {
        const resp = await fetch('https://api.anthropic.com/api/oauth/usage', {
          headers: {
            Authorization: `Bearer ${login.accessToken}`,
            'anthropic-beta': 'oauth-2025-04-20',
            'User-Agent': 'trioflex-quota',
          },
          signal: AbortSignal.timeout(15_000),
        });
        if (resp.ok) {
          const json = await resp.json();
          const parsed = parseClaudeOAuthUsage(json);
          if (parsed) {
            lastClaudeQuota = parsed;
            persistClaudeQuota(parsed);
            return parsed;
          }
        }
      } catch {
        // 网络或接口异常时继续走回退
      }
    }
  }

  if (!localOnly && local !== 'studio') {
    const fromStudio = await fetchClaudeQuotaFromStudio().catch(() => null);
    if (fromStudio) {
      lastClaudeQuota = fromStudio;
      persistClaudeQuota(fromStudio);
      return fromStudio;
    }
  }

  return null;
}

async function fetchGeminiQuota() {
  const local = detectLocalMachine();
  const res = await runShellOnMachine(local, 'agy -p "/usage" --output-format json', { timeoutMs: 20_000 });
  if (res.code !== 0 || !res.stdout) return null;
  return parseGeminiUsageJson(res.stdout);
}

async function fetchCodexQuota() {
  const local = detectLocalMachine();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      resolve(val);
    };
    const { child } = spawnOnMachine(local, '/tmp', 'codex', ['app-server'], { stdinMode: 'pipe' });
    const timer = setTimeout(() => finish(null), 15_000);
    const rl = readline.createInterface({ input: child.stdout });
    const send = (obj) => {
      try {
        child.stdin.write(JSON.stringify(obj) + '\n');
      } catch {}
    };
    rl.on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read' });
      } else if (msg.id === 2) {
        clearTimeout(timer);
        finish(parseCodexRateLimits(msg.result));
      }
    });
    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on('close', () => {
      clearTimeout(timer);
      finish(null);
    });
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'trio-quota', title: 'Trio Quota', version: '3.0.0' } },
    });
  });
}

export async function getQuotas({ force = false, localOnly = false } = {}) {
  loadPersistedClaudeQuota();
  const now = Date.now();
  // 默认缓存 5 分钟，避免高频轮询
  if (!force && cachedQuotas && now - cachedAt < 300_000) {
    return cachedQuotas;
  }
  const [claude, gemini, codex] = await Promise.all([
    fetchClaudeQuota({ localOnly }).catch(() => null),
    fetchGeminiQuota().catch(() => null),
    fetchCodexQuota().catch(() => null),
  ]);
  cachedQuotas = {
    updatedAt: new Date().toISOString(),
    claude: claude || lastClaudeQuota || {
      summary: '会员就绪',
      detail: '未读到本机 Claude 登录额度，首次对话后将自动同步状态',
    },
    gemini: gemini || { summary: '读取失败', detail: '未能获取 agy /usage，可稍后刷新' },
    codex: codex || { summary: '读取失败', detail: '未能获取 codex 额度，可稍后刷新' },
  };
  cachedAt = now;
  return cachedQuotas;
}
