import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadUserConfig } from './config.mjs';
import {
  assertMachineReachable,
  detectLocalMachine,
  getCustomSshMachines,
  runShellOnMachine,
  shellQuote,
} from './env.mjs';

export function validateNewProjectName(rawName) {
  const name = String(rawName || '').trim();
  if (!name) throw new Error('请输入项目名称');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) {
    throw new Error('项目名称仅支持字母、数字、短横线(-)和下划线(_)，且需以字母或数字开头');
  }
  return name;
}

/**
 * 解析 `acc projects` 的只读文本输出，提取项目名和各平台分工（machine + provider）
 */
export function parseAccProjectsOutput(text) {
  const assignments = [];
  if (!text) return assignments;
  const lines = text.split(/\r?\n/);
  let currentProject = null;

  for (const raw of lines) {
    const line = raw.trimEnd();
    const header = line.match(/^\s*#\d+\s+(.+?)［/);
    if (header) {
      currentProject = header[1].trim();
      continue;
    }
    if (!currentProject) continue;
    // 形如: "     网站：mini · Codex；iOS：mini · Codex"
    if (/^\s{4,}/.test(line) && !line.trim().startsWith('进展（') && line.includes('·')) {
      const segments = line.trim().split(/[；;]/);
      for (const seg of segments) {
        const m = seg.match(/^([^：:]+)[：:]\s*(Studio|mini)\s*·\s*(Claude|Gemini|Codex)/i);
        if (m) {
          assignments.push({
            projectLabel: currentProject,
            platform: m[1].trim(),
            machine: m[2].toLowerCase(),
            provider: m[3].toLowerCase(),
          });
        }
      }
    }
  }
  return assignments;
}

/**
 * 扫描某台机器上的项目根目录（支持多根目录，优先指向 code/ 子目录）
 */
export async function scanMachineProjects(machine, { projectRoots = null } = {}) {
  const homeDir = os.homedir();
  const roots = (projectRoots && projectRoots.length ? projectRoots : [path.join(homeDir, 'Projects')])
    .map((r) => String(r || '').trim())
    .filter(Boolean);

  // 对远端机器把本机 homeDir 前缀替换为 $HOME，保证路径通用
  const shellRoots = roots
    .map((r) => {
      if (r.startsWith('~/')) return `"$HOME/${r.slice(2).replace(/"/g, '\\"')}"`;
      if (r === '~') return '"$HOME"';
      if (r.startsWith(`${homeDir}/`)) return `"$HOME/${r.slice(homeDir.length + 1).replace(/"/g, '\\"')}"`;
      return shellQuote(r);
    })
    .join(' ');

  const script = `
    for root in ${shellRoots}; do
      [ -d "$root" ] || continue
      for d in "$root"/*; do
        [ -d "$d" ] || continue
        base="$(basename "$d")"
        case "$base" in _*|.*|testing) continue;; esac
        if [ -d "$d/code/$base" ]; then
          printf '%s\\t%s\\n' "$base" "$d/code/$base"
        elif [ -d "$d/code" ]; then
          printf '%s\\t%s\\n' "$base" "$d/code"
        else
          printf '%s\\t%s\\n' "$base" "$d"
        fi
      done
    done
  `;
  const res = await runShellOnMachine(machine, script, { timeoutMs: 10_000 });
  if (res.code !== 0 || !res.stdout) return [];
  const seen = new Set();
  const items = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const parts = line.split('\t');
    if (parts.length !== 2 || !parts[0] || !parts[1]) continue;
    const [name, projectPath] = parts;
    if (seen.has(projectPath)) continue;
    seen.add(projectPath);
    items.push({ name, machine, path: projectPath });
  }
  return items.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { sensitivity: 'base', numeric: true }));
}

export async function fetchAccAssignments() {
  const local = detectLocalMachine();
  if (local === 'macbook') {
    const res = await runShellOnMachine('studio', 'acc projects', { timeoutMs: 12_000 });
    if (res.code !== 0) return [];
    return parseAccProjectsOutput(res.stdout);
  }
  const cmd = local === 'studio' ? 'acc projects' : 'studio-acc projects';
  const res = await runShellOnMachine(local, cmd, { timeoutMs: 12_000 });
  if (res.code !== 0) return [];
  return parseAccProjectsOutput(res.stdout);
}

function matchAssignment(dirName, assignments) {
  const key = dirName.toLowerCase().replace(/[^a-z0-9]/g, '');
  return assignments.filter((a) => {
    const label = a.projectLabel.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
    if (label.includes(key)) return true;
    if (key === 'acc' && label.includes('commandcenter')) return true;
    if (key === 'taoxnumber' && label.includes('taox')) return true;
    return false;
  });
}

let cachedCatalog = null;
let cachedAt = 0;

export function invalidateProjectCatalogCache() {
  cachedCatalog = null;
  cachedAt = 0;
}

export async function getProjectCatalog({ force = false, dataDir } = {}) {
  const now = Date.now();
  if (!force && cachedCatalog && now - cachedAt < 120_000) {
    return cachedCatalog;
  }
  const local = detectLocalMachine();
  const cfg = loadUserConfig(dataDir ? { dataDir } : {});
  const projectRoots = cfg.projectRoots;
  const shouldFetchAcc = cfg.exists ? Boolean(cfg.integrations?.acc) : true;
  const customMachines = getCustomSshMachines(dataDir ? { dataDir } : {});
  const [studioProjects, miniProjects, macbookProjects, accAssignments, ...customLists] = await Promise.all([
    scanMachineProjects('studio', { projectRoots }).catch(() => []),
    scanMachineProjects('mini', { projectRoots }).catch(() => []),
    local === 'macbook' ? scanMachineProjects('macbook', { projectRoots }).catch(() => []) : Promise.resolve([]),
    shouldFetchAcc ? fetchAccAssignments().catch(() => []) : Promise.resolve([]),
    ...customMachines.map((m) => scanMachineProjects(m.id, { projectRoots }).catch(() => [])),
  ]);

  const enrich = (list) =>
    list.map((item) => {
      const matched = matchAssignment(item.name, accAssignments);
      const onThisMachine = matched.filter((m) => m.machine === item.machine);
      return {
        ...item,
        assignments: onThisMachine.length > 0 ? onThisMachine : matched,
      };
    });

  const customCatalog = {};
  customMachines.forEach((m, idx) => {
    customCatalog[m.id] = enrich(customLists[idx] || []);
  });

  cachedCatalog = {
    updatedAt: new Date().toISOString(),
    localMachine: local,
    studio: enrich(studioProjects),
    mini: enrich(miniProjects),
    macbook: enrich(macbookProjects),
    ...customCatalog,
    accAssignments,
  };
  cachedAt = now;
  return cachedCatalog;
}

/** 解析明确指定的项目路径，在新建会话时可先创建缺失的目录。 */
export async function prepareProjectDirectory({ machine, projectPath, createMissing, dataDir }) {
  const input = String(projectPath || '').trim();
  if (!input || input.includes('\0')) throw new Error('请选择或填写有效的项目目录');
  const target = assertMachineReachable(machine, { dataDir });

  if (target.isLocal) {
    const directory = path.resolve(input.replace(/^~(?=\/|$)/, () => os.homedir()));
    try {
      if (createMissing && fs.mkdirSync(directory, { recursive: true })) invalidateProjectCatalogCache();
      if (fs.statSync(directory).isDirectory()) return directory;
    } catch (error) {
      if (!['ENOENT', 'EEXIST', 'ENOTDIR'].includes(error.code)) {
        throw new Error(`无法准备项目目录：${directory}（${error.code || '未知错误'}）`);
      }
    }
    throw new Error(`无法访问项目目录：${directory}（目录不存在或路径被文件占用）`);
  }

  const remotePath = input === '~' ? '"$HOME"'
    : input.startsWith('~/') ? `"$HOME"/${shellQuote(input.slice(2))}`
      : shellQuote(input);
  // 用户路径是 shell 参数，先在目标机器展开家目录，再返回实际工作目录。
  const result = await runShellOnMachine(machine, `
    set -e
    TARGET=${remotePath}
    ${createMissing ? 'mkdir -p -- "$TARGET"' : ''}
    cd -- "$TARGET"
    pwd -P
  `, { dataDir, timeoutMs: 12_000 });
  if (result.code !== 0 || !result.stdout.startsWith('/') || result.stdout.includes('\n')) {
    throw new Error(`无法在 ${machine} 上准备项目目录：${result.stderr || input}`);
  }
  if (createMissing) invalidateProjectCatalogCache();
  return result.stdout;
}

/**
 * 在目标机器的 ~/Projects/ 下快速新建项目目录
 * - standard: 创建 <name>/code 和 <name>/docs，并可选在 code/ 下 git init -b main
 * - single:   直接创建 <name>，可选 git init -b main
 */
export async function createProjectOnMachine({ machine, name, layout = 'standard', initGit = true }) {
  assertMachineReachable(machine);
  const cleanName = validateNewProjectName(name);
  const isStandard = layout !== 'single';

  const script = `
    set -e
    ROOT="$HOME/Projects/${cleanName}"
    if [ -e "$ROOT" ]; then
      echo "__EXISTS__" >&2
      exit 2
    fi
    if [ "${isStandard ? '1' : '0'}" = "1" ]; then
      mkdir -p "$ROOT/code" "$ROOT/docs"
      TARGET="$ROOT/code"
    else
      mkdir -p "$ROOT"
      TARGET="$ROOT"
    fi
    if [ "${initGit ? '1' : '0'}" = "1" ]; then
      (cd "$TARGET" && git init -q -b main 2>/dev/null || git init -q)
    fi
    printf '%s\n' "$TARGET"
  `;

  const res = await runShellOnMachine(machine, script, { timeoutMs: 12_000 });
  if (res.code === 2 || (res.stderr || '').includes('__EXISTS__')) {
    throw new Error(`项目目录 ~/Projects/${cleanName} 已存在，请换一个名称`);
  }
  if (res.code !== 0 || !res.stdout) {
    throw new Error(`在 ${machine} 上创建项目失败：${res.stderr || '未知错误'}`);
  }

  // 清除缓存，确保下次立刻扫到新项目
  cachedCatalog = null;
  cachedAt = 0;

  return {
    name: cleanName,
    machine,
    path: res.stdout.trim(),
    layout: isStandard ? 'standard' : 'single',
  };
}
