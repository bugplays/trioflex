import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatLocalTime, loadUserConfig } from './config.mjs';

export const EXTRA_PATH_SEGMENTS = [
  '$HOME/.local/bin',
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS',
  '/usr/bin',
  '/bin',
];

export const EXTRA_PATH_REMOTE = EXTRA_PATH_SEGMENTS.join(':');

export const ALL_MACHINES = ['studio', 'mini', 'macbook'];

const BUILTIN_MACHINE_META = {
  studio: { id: 'studio', name: 'Studio', fullName: 'Mac Studio', short: 'S', type: 'ssh', sshHost: 'studio' },
  mini: { id: 'mini', name: 'Mini', fullName: 'Mac Mini', short: 'M', type: 'ssh', sshHost: 'mini' },
  macbook: { id: 'macbook', name: 'MacBook', fullName: 'MacBook Pro（本机）', short: '本', type: 'local', sshHost: null },
};

export function validateSshHost(rawHost) {
  const host = String(rawHost || '').trim();
  if (!host || host.length > 120 || !/^[a-zA-Z0-9][a-zA-Z0-9._@-]*$/.test(host)) {
    throw new Error('SSH 主机名仅支持字母、数字、点(.)、下划线(_)、短横线(-)与 @');
  }
  return host;
}

export function getCustomSshMachines({ dataDir } = {}) {
  try {
    const cfg = loadUserConfig(dataDir ? { dataDir } : {});
    return (cfg.machines || []).filter(
      (m) => m && m.type === 'ssh' && m.id && !ALL_MACHINES.includes(m.id),
    );
  } catch {
    return [];
  }
}

export function isValidMachineId(machine, { dataDir } = {}) {
  if (!machine || typeof machine !== 'string') return false;
  if (ALL_MACHINES.includes(machine)) return true;
  return getCustomSshMachines({ dataDir }).some((m) => m.id === machine);
}

export function resolveMachineTarget(machine, { dataDir } = {}) {
  const local = detectLocalMachine();
  if (machine === local) {
    const meta = BUILTIN_MACHINE_META[machine] || { id: machine, name: machine, short: machine[0]?.toUpperCase() || 'L' };
    return { ...meta, isLocal: true, sshHost: null };
  }
  const custom = getCustomSshMachines({ dataDir }).find((m) => m.id === machine);
  if (custom) {
    return {
      id: custom.id,
      name: custom.name || custom.id,
      fullName: `${custom.name || custom.id} (${custom.sshHost || custom.id})`,
      short: custom.short || custom.id[0].toUpperCase(),
      type: 'ssh',
      sshHost: custom.sshHost || custom.id,
      isLocal: false,
      isCustom: true,
    };
  }
  if (ALL_MACHINES.includes(machine)) {
    const meta = BUILTIN_MACHINE_META[machine];
    return { ...meta, isLocal: false, isCustom: false };
  }
  return null;
}

export function getMachineCatalog({ dataDir } = {}) {
  const local = detectLocalMachine();
  const baseIds = local === 'macbook' ? ['studio', 'mini', 'macbook'] : ['studio', 'mini'];
  const out = baseIds.map((id) => {
    const meta = BUILTIN_MACHINE_META[id];
    return {
      id,
      name: meta.name,
      fullName: meta.fullName,
      short: meta.short,
      type: id === local ? 'local' : 'ssh',
      sshHost: id === local ? null : meta.sshHost,
      isLocal: id === local,
      isCustom: false,
    };
  });
  for (const m of getCustomSshMachines({ dataDir })) {
    out.push({
      id: m.id,
      name: m.name || m.id,
      fullName: `${m.name || m.id} (${m.sshHost || m.id})`,
      short: m.short || m.id[0].toUpperCase(),
      type: 'ssh',
      sshHost: m.sshHost || m.id,
      isLocal: false,
      isCustom: true,
    });
  }
  return out;
}

let cachedLocalMachine = null;

/**
 * 判断当前进程运行在 studio、mini 还是 macbook（本机）
 */
export function detectLocalMachine() {
  if (cachedLocalMachine) return cachedLocalMachine;
  if (ALL_MACHINES.includes(process.env.TRIO_LOCAL_MACHINE)) {
    cachedLocalMachine = process.env.TRIO_LOCAL_MACHINE;
    return cachedLocalMachine;
  }
  let host = os.hostname();
  try {
    host = execFileSync('/usr/sbin/scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 2000 }).trim();
  } catch {
    try {
      host = execFileSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 2000 }).trim();
    } catch {
      // fallback to os.hostname()
    }
  }
  const lower = host.toLowerCase();
  if (lower.includes('studio')) {
    cachedLocalMachine = 'studio';
  } else if (lower.includes('mini')) {
    cachedLocalMachine = 'mini';
  } else {
    cachedLocalMachine = 'macbook';
  }
  return cachedLocalMachine;
}

export function getAvailableMachines({ dataDir } = {}) {
  const base = detectLocalMachine() === 'macbook' ? ['studio', 'mini', 'macbook'] : ['studio', 'mini'];
  const customIds = getCustomSshMachines({ dataDir }).map((m) => m.id);
  return [...new Set([...base, ...customIds])];
}

export function isLocalMachine(machine) {
  return machine === detectLocalMachine();
}

export function assertMachineReachable(machine, { dataDir } = {}) {
  const target = resolveMachineTarget(machine, { dataDir });
  if (!target) {
    throw new Error(`无效的目标机器: ${machine}`);
  }
  if (machine === 'macbook' && !isLocalMachine('macbook')) {
    throw new Error('MacBook 未开启远程登录，请在 MacBook 本机启动 TrioFlex 服务以操作本机');
  }
  return target;
}

export async function testSshMachineConnection(rawHost) {
  const sshHost = validateSshHost(rawHost);
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const script = `export PATH="${EXTRA_PATH_REMOTE}:$PATH"; echo "__HOST__=$(hostname)"; for c in claude codex agy; do command -v "$c" >/dev/null 2>&1 && echo "__CLI__=$c"; done`;
    const child = spawn(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=accept-new', sshHost, script],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      reject(new Error(`SSH 连接 ${sshHost} 超时（超过 10 秒）`));
    }, 10_000);
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const elapsedMs = Date.now() - started;
      if (code !== 0) {
        reject(new Error(stderr.trim() || `SSH 连接失败 (code ${code})，请确认已配置免密登录`));
        return;
      }
      const hostMatch = stdout.match(/__HOST__=(.+)/);
      const clis = {
        claude: stdout.includes('__CLI__=claude'),
        codex: stdout.includes('__CLI__=codex'),
        gemini: stdout.includes('__CLI__=agy'),
      };
      resolve({
        ok: true,
        sshHost,
        elapsedMs,
        remoteHostname: hostMatch ? hostMatch[1].trim() : sshHost,
        clis,
      });
    });
  });
}

export function shellQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

/**
 * 构造干净的本机子进程环境变量：
 * - 去掉 CLAUDECODE / ANTIGRAVITY_* 嵌套检测变量
 * - 保留 CLAUDE_CODE_OAUTH_TOKEN 等必要凭据变量（不打印）
 * - 强制 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 保护远程控制登录态
 */
export function buildLocalEnv(envExtra = {}) {
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) {
    if (
      k === 'CLAUDECODE' ||
      k === 'CLAUDE_CODE_ENTRYPOINT' ||
      k === 'CLAUDE_CODE_SSE_PORT' ||
      k.startsWith('ANTIGRAVITY_')
    ) {
      delete clean[k];
    }
  }
  const localPath = [
    path.join(os.homedir(), '.local/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS',
    process.env.PATH || '/usr/bin:/bin',
  ].join(':');
  return {
    ...clean,
    PATH: localPath,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    ...envExtra,
  };
}

/**
 * 统一在目标机器（本机直接 spawn，远端经 ssh）启动 CLI 进程
 * 远端会在 stderr 首行输出 __TRIO_REMOTE_PID__=<pid>，供精准 SIGINT 中断使用
 */
export function spawnOnMachine(machine, cwd, cmd, args, { dataDir, envExtra = {}, stdinMode = 'pipe' } = {}) {
  const target = assertMachineReachable(machine, { dataDir });
  if (target.isLocal) {
    const child = spawn(cmd, args, {
      cwd,
      env: buildLocalEnv(envExtra),
      stdio: [stdinMode, 'pipe', 'pipe'],
    });
    return { child, isRemote: false };
  }

  const sshHost = validateSshHost(target.sshHost || machine);
  const envExports = [
    `export PATH="${EXTRA_PATH_REMOTE}:$PATH"`,
    'export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1',
    ...Object.entries(envExtra).map(([k, v]) => `export ${k}=${shellQuote(v)}`),
  ].join('; ');
  const remoteCmd = `${envExports}; echo "__TRIO_REMOTE_PID__=$$" >&2; cd ${shellQuote(cwd)} && exec ${shellQuote(cmd)} ${args.map(shellQuote).join(' ')}`;
  const child = spawn(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'TCPKeepAlive=yes',
      '--',
      sshHost,
      remoteCmd,
    ],
    {
      stdio: [stdinMode, 'pipe', 'pipe'],
    },
  );
  return { child, isRemote: true };
}

/**
 * 给本机或远端进程发送中断信号
 */
export function sendInterruptOnMachine(machine, child, remotePid) {
  const target = resolveMachineTarget(machine);
  if (!target || target.isLocal) {
    try {
      child.kill('SIGINT');
    } catch {}
    return;
  }
  if (remotePid) {
    let sshHost;
    try {
      sshHost = validateSshHost(target.sshHost || machine);
    } catch {
      return;
    }
    spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '--', sshHost, `kill -INT ${remotePid}`], {
      stdio: 'ignore',
    });
  } else {
    try {
      child.kill('SIGINT');
    } catch {}
  }
}

/**
 * 在目标机器执行短命令并返回 stdout/stderr
 */
export function runShellOnMachine(machine, script, { dataDir, timeoutMs = 20_000, input = null } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = assertMachineReachable(machine, { dataDir });
    } catch (err) {
      reject(err);
      return;
    }
    const child = target.isLocal
      ? spawn('zsh', ['-c', script], {
          env: buildLocalEnv(),
          stdio: [input !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        })
      : spawn(
          'ssh',
          [
            '-o',
            'BatchMode=yes',
            '-o',
            'ConnectTimeout=8',
            '-o',
            'ServerAliveInterval=15',
            '-o',
            'ServerAliveCountMax=3',
            '--',
            validateSshHost(target.sshHost || machine),
            `export PATH="${EXTRA_PATH_REMOTE}:$PATH"; export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1; ${script}`,
          ],
          { stdio: [input !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'] },
        );

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      resolve({ code: -1, stdout: stdout.trim(), stderr: 'command timeout' });
    }, timeoutMs);

    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });

    if (input !== null && child.stdin) {
      // 防止远端提前退出时写入管道触发未捕获的 EPIPE 导致主服务崩溃
      child.stdin.on('error', () => {});
      try {
        child.stdin.end(input);
      } catch {}
    }
  });
}

/**
 * 探测本机允许监听的安全地址：始终包含 127.0.0.1，外加 Tailscale IPv4 (100.64.0.0/10)
 * 绝不绑定 0.0.0.0 或公网地址。
 */
export function detectSafeBindHosts(interfaces = os.networkInterfaces()) {
  if (process.env.TRIO_BIND_HOST) {
    return process.env.TRIO_BIND_HOST.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const hosts = new Set(['127.0.0.1']);
  for (const entries of Object.values(interfaces || {})) {
    for (const info of entries || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (isTailscaleIpv4(info.address)) {
        hosts.add(info.address);
      }
    }
  }
  return [...hosts];
}

export function isTailscaleIpv4(ip) {
  const parts = String(ip || '').split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  // 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function formatCalgaryTime(isoOrEpoch) {
  if (!isoOrEpoch) return '';
  let tz = 'auto';
  try {
    tz = loadUserConfig().timezone || 'auto';
  } catch {
    tz = 'auto';
  }
  return formatLocalTime(isoOrEpoch, { timezone: tz });
}

function findExecutableInPath(binName, pathEnv) {
  const dirs = String(pathEnv || '')
    .split(':')
    .filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, binName);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      // continue
    }
  }
  return null;
}

/**
 * 快速检测本机已安装的三家 CLI（不调网络、不启子进程，毫秒级返回）
 */
export function detectLocalCliStatus() {
  const env = buildLocalEnv();
  const pathEnv = env.PATH || '';
  const claudeBin = process.env.TRIO_CLAUDE_BIN || 'claude';
  const geminiBin = process.env.TRIO_GEMINI_BIN || 'agy';
  const codexBin = process.env.TRIO_CODEX_BIN || 'codex';

  const claudePath = findExecutableInPath(claudeBin, pathEnv);
  const geminiPath = findExecutableInPath(geminiBin, pathEnv);
  const codexPath = findExecutableInPath(codexBin, pathEnv);

  return {
    claude: {
      installed: Boolean(claudePath),
      bin: claudeBin,
      path: claudePath,
      installHint: 'npm install -g @anthropic-ai/claude-code',
    },
    gemini: {
      installed: Boolean(geminiPath),
      bin: geminiBin,
      path: geminiPath,
      installHint: '安装 Google Antigravity CLI (agy)',
    },
    codex: {
      installed: Boolean(codexPath),
      bin: codexBin,
      path: codexPath,
      installHint: 'npm install -g @openai/codex',
    },
  };
}
