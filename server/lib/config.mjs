import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * TrioFlex 通用配置层（面向公开版与个人多机环境共存）：
 * - 普通用户零配置开箱即用：默认单机 local、跟随系统时区、自动扫描常见项目目录
 * - 高级用户可通过 `~/.trioflex-data/config.json` 添加自定义 SSH 机器、项目目录、时区、语言等
 * - 绝不存储任何令牌或私钥
 */

export const DEFAULT_PROJECT_ROOT_CANDIDATES = ['Projects', 'Code', 'Developer', 'workspace'];

export function getDefaultDataDir() {
  if (process.env.TRIO_DATA_DIR) {
    return path.resolve(process.env.TRIO_DATA_DIR);
  }
  const nextDir = path.join(os.homedir(), '.trioflex-data');
  const legacyDir = path.join(os.homedir(), '.trio-v3-data');
  if (!fs.existsSync(nextDir) && fs.existsSync(legacyDir)) {
    return legacyDir;
  }
  return nextDir;
}

export function detectDefaultProjectRoots(homeDir = os.homedir()) {
  const existing = [];
  for (const name of DEFAULT_PROJECT_ROOT_CANDIDATES) {
    const full = path.join(homeDir, name);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
        existing.push(full);
      }
    } catch {
      // 忽略无权限目录
    }
  }
  if (existing.length > 0) return existing;
  return [path.join(homeDir, 'Projects')];
}

export function getSystemTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function buildDefaultConfig({ homeDir = os.homedir(), locale = 'en' } = {}) {
  return {
    version: 1,
    language: locale === 'zh-CN' ? 'zh-CN' : 'en',
    timezone: 'auto', // 'auto' 跟随系统时区，或填 IANA 时区如 'America/Edmonton' / 'Asia/Shanghai'
    projectRoots: detectDefaultProjectRoots(homeDir),
    machines: [
      {
        id: 'local',
        name: 'This Mac',
        short: 'L',
        type: 'local',
      },
    ],
    integrations: {
      acc: false,
    },
    customModels: [],
  };
}

function normalizeCustomModels(rawList, existingList = []) {
  if (!Array.isArray(rawList)) return [];
  const existingById = new Map((existingList || []).map((m) => [m.id, m]));
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const baseUrl = String(item.baseUrl || '').trim();
    const model = String(item.model || '').trim();
    if (!baseUrl || !model) continue;
    const rawId = String(item.id || `${model}`)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
    const id = rawId || `custom-${out.length + 1}`;
    if (seen.has(id)) continue;
    seen.add(id);

    const prev = existingById.get(id);
    // 若前端提交时未修改已保存的密钥（传 null / undefined / 占位符），保留原密钥
    let apiKey = '';
    if (item.clearApiKey) {
      apiKey = '';
    } else if (typeof item.apiKey === 'string' && item.apiKey.trim() && !item.apiKey.includes('••••')) {
      apiKey = item.apiKey.trim();
    } else if (prev?.apiKey) {
      apiKey = prev.apiKey;
    }

    out.push({
      id,
      label: String(item.label || model).trim().slice(0, 60),
      baseUrl,
      model,
      apiKeyEnv: String(item.apiKeyEnv || '').trim().slice(0, 64),
      apiKey,
    });
  }
  return out;
}

export function maskConfigForClient(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const { accessToken, ...safeCfg } = cfg;
  return {
    ...safeCfg,
    hasAccessToken: Boolean(accessToken || process.env.TRIO_ACCESS_TOKEN),
    customModels: (cfg.customModels || []).map(({ apiKey, ...rest }) => ({
      ...rest,
      hasApiKey: Boolean(apiKey),
    })),
  };
}

function normalizeMachines(rawMachines) {
  if (!Array.isArray(rawMachines) || rawMachines.length === 0) {
    return [{ id: 'local', name: 'This Mac', short: 'L', type: 'local' }];
  }
  const seen = new Set();
  const out = [];
  for (const item of rawMachines) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim().toLowerCase();
    if (!id || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const type = item.type === 'ssh' ? 'ssh' : 'local';
    if (type === 'ssh') {
      const sshHost = String(item.sshHost || id).trim();
      if (!sshHost || sshHost.length > 120 || !/^[a-zA-Z0-9][a-zA-Z0-9._@-]*$/.test(sshHost)) {
        continue;
      }
      out.push({
        id,
        name: String(item.name || id).trim().slice(0, 40),
        short: String(item.short || id[0].toUpperCase()).trim().slice(0, 4),
        type,
        sshHost,
      });
    } else {
      out.push({
        id,
        name: String(item.name || id).trim().slice(0, 40),
        short: String(item.short || id[0].toUpperCase()).trim().slice(0, 4),
        type,
      });
    }
  }
  return out.length > 0 ? out : [{ id: 'local', name: 'This Mac', short: 'L', type: 'local' }];
}

export function loadUserConfig({ dataDir = getDefaultDataDir(), homeDir = os.homedir() } = {}) {
  const defaults = buildDefaultConfig({ homeDir });
  const configPath = path.join(dataDir, 'config.json');
  let raw = null;
  try {
    if (fs.existsSync(configPath)) {
      raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== 'object') {
    return { ...defaults, configPath, exists: false };
  }

  const language = ['en', 'zh-CN'].includes(raw.language) ? raw.language : defaults.language;
  const timezone =
    typeof raw.timezone === 'string' && raw.timezone.trim() ? raw.timezone.trim() : defaults.timezone;
  const projectRoots =
    Array.isArray(raw.projectRoots) && raw.projectRoots.length > 0
      ? raw.projectRoots
          .map((p) => String(p || '').trim().replace(/^~(?=\/|$)/, homeDir))
          .filter(Boolean)
      : defaults.projectRoots;
  const machines = normalizeMachines(raw.machines);
  const integrations = {
    acc: Boolean(raw.integrations?.acc),
  };
  const customModels = normalizeCustomModels(raw.customModels);
  const accessToken = typeof raw.accessToken === 'string' ? raw.accessToken.trim().slice(0, 128) : '';

  return {
    version: 1,
    language,
    timezone,
    projectRoots,
    machines,
    integrations,
    customModels,
    accessToken,
    configPath,
    exists: true,
  };
}

export function saveUserConfig(patch, { dataDir = getDefaultDataDir(), homeDir = os.homedir() } = {}) {
  const current = loadUserConfig({ dataDir, homeDir });
  let nextAccessToken = current.accessToken || '';
  if (patch?.accessToken !== undefined) {
    nextAccessToken = patch.accessToken ? String(patch.accessToken).trim().slice(0, 128) : '';
  }
  const merged = {
    version: 1,
    language: ['en', 'zh-CN'].includes(patch?.language) ? patch.language : current.language,
    timezone:
      typeof patch?.timezone === 'string' && patch.timezone.trim()
        ? patch.timezone.trim()
        : current.timezone,
    projectRoots:
      Array.isArray(patch?.projectRoots) && patch.projectRoots.length > 0
        ? patch.projectRoots.map((p) => String(p || '').trim()).filter(Boolean)
        : current.projectRoots,
    machines: patch?.machines ? normalizeMachines(patch.machines) : current.machines,
    integrations: {
      acc: patch?.integrations?.acc !== undefined ? Boolean(patch.integrations.acc) : current.integrations.acc,
    },
    customModels:
      patch?.customModels !== undefined
        ? normalizeCustomModels(patch.customModels, current.customModels)
        : current.customModels || [],
    ...(nextAccessToken ? { accessToken: nextAccessToken } : {}),
  };
  const configPath = path.join(dataDir, 'config.json');
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, configPath);
  return { ...merged, accessToken: nextAccessToken, configPath, exists: true };
}

/**
 * 通用本地时间格式化（支持 'auto' 跟随系统时区，或指定 IANA 时区）
 */
export function formatLocalTime(isoOrEpoch, { timezone = 'auto' } = {}) {
  if (!isoOrEpoch) return '';
  const date = typeof isoOrEpoch === 'number' ? new Date(isoOrEpoch * 1000) : new Date(isoOrEpoch);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() <= 1971) return '';
  const tz = timezone === 'auto' ? getSystemTimeZone() : timezone;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const get = (type) => parts.find((p) => p.type === type)?.value || '00';
    const hh = get('hour') === '24' ? '00' : get('hour');
    return `${get('month')}-${get('day')} ${hh}:${get('minute')}`;
  } catch {
    // 兜底 UTC
    const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(date.getUTCDate()).padStart(2, '0');
    const hh = String(date.getUTCHours()).padStart(2, '0');
    const mi = String(date.getUTCMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${mi}`;
  }
}
