import crypto from 'node:crypto';
import { isLocalMachine, isValidMachineId, runShellOnMachine, spawnOnMachine } from './env.mjs';

const activeFlows = new Map(); // flowId -> flowState

export function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

export function parseClaudeAuthStatus(stdout, { isRemote = false } = {}) {
  const clean = stripAnsi(stdout).trim();
  const jsonStart = clean.indexOf('{');
  const jsonEnd = clean.lastIndexOf('}');
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const obj = JSON.parse(clean.slice(jsonStart, jsonEnd + 1));
      const loggedIn = Boolean(obj.loggedIn);
      const method = obj.authMethod || 'none';
      const detail = loggedIn
        ? `已登录（方式：${method}${obj.email ? ` · ${obj.email}` : ''}）`
        : isRemote
          ? 'SSH 会话中未检测到登录（该机钥匙串可能已锁定，需本机运行或配置 claude-oauth-token）'
          : '未登录，点击下方「登录」完成授权';
      return {
        provider: 'claude',
        loggedIn,
        authMethod: method,
        email: obj.email || null,
        detail,
      };
    } catch {}
  }
  return {
    provider: 'claude',
    loggedIn: false,
    authMethod: 'unknown',
    email: null,
    detail: clean.slice(0, 160) || '无法读取 Claude 登录状态',
  };
}

export function parseCodexLoginStatus(stdout, stderr = '', exitCode = 0) {
  const combined = stripAnsi(`${stdout}\n${stderr}`).trim();
  const loggedIn = exitCode === 0 && /logged in/i.test(combined) && !/not logged in/i.test(combined);
  return {
    provider: 'codex',
    loggedIn,
    authMethod: /chatgpt/i.test(combined) ? 'ChatGPT' : /api/i.test(combined) ? 'API Key' : loggedIn ? '已登录' : 'none',
    detail: combined || (loggedIn ? '已登录' : '未登录'),
  };
}

export function extractAuthUrlAndCode(rawText) {
  const clean = stripAnsi(rawText);
  const urlMatch = clean.match(/https?:\/\/[^\s"'<>)\]]+/);
  // Codex device-auth 常见格式如 "ABCD-1234" 或 "Enter code: XXXX-XXXX"
  const codeMatch =
    clean.match(/(?:code|码)[^\n:：]*[:：]\s*([A-Z0-9]{4,5}-[A-Z0-9]{4,5})/i) ||
    clean.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/);
  return {
    url: urlMatch ? urlMatch[0].replace(/[.,;]+$/, '') : null,
    deviceCode: codeMatch ? codeMatch[1] : null,
  };
}

export async function getMachineAuthStatus(machine) {
  if (!isValidMachineId(machine)) {
    throw new Error(`Invalid machine: ${machine}`);
  }
  const remote = !isLocalMachine(machine);

  const [claudeRes, codexRes, geminiRes] = await Promise.all([
    runShellOnMachine(machine, 'claude auth status 2>&1 || true', { timeoutMs: 10_000 }).catch((e) => ({
      code: 1,
      stdout: '',
      stderr: e.message,
    })),
    runShellOnMachine(machine, 'codex login status 2>&1', { timeoutMs: 10_000 }).catch((e) => ({
      code: 1,
      stdout: '',
      stderr: e.message,
    })),
    runShellOnMachine(
      machine,
      'if [ -s "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" ]; then echo "FILE_TOKEN_OK"; else echo "NO_TOKEN"; fi',
      { timeoutMs: 8_000 },
    ).catch((e) => ({ code: 1, stdout: '', stderr: e.message })),
  ]);

  const claude = parseClaudeAuthStatus(claudeRes.stdout || claudeRes.stderr, { isRemote: remote });
  const codex = parseCodexLoginStatus(codexRes.stdout, codexRes.stderr, codexRes.code);
  const gemLoggedIn = (geminiRes.stdout || '').includes('FILE_TOKEN_OK');
  const gemini = {
    provider: 'gemini',
    loggedIn: gemLoggedIn,
    authMethod: gemLoggedIn ? 'Google OAuth (File)' : 'none',
    detail: gemLoggedIn
      ? '已登录（文件令牌模式，兼容远程控制）'
      : '未检测到 Gemini 登录令牌文件',
  };

  return {
    machine,
    isRemote: remote,
    checkedAt: new Date().toISOString(),
    providers: { claude, gemini, codex },
  };
}

export async function logoutProvider({ machine, provider }) {
  if (!isValidMachineId(machine)) throw new Error('Invalid machine');
  if (!['claude', 'gemini', 'codex'].includes(provider)) throw new Error('Invalid provider');

  if (provider === 'claude') {
    const res = await runShellOnMachine(machine, 'claude auth logout 2>&1', { timeoutMs: 12_000 });
    return {
      ok: res.code === 0,
      message: stripAnsi(res.stdout || res.stderr).trim() || (res.code === 0 ? '已登出 Claude' : '登出失败'),
      hint: '如果该机器是通过 ~/.zshenv 的 claude-oauth-token 文件登录的，需要同步更新该令牌文件才会彻底切号。',
    };
  }

  if (provider === 'codex') {
    const res = await runShellOnMachine(machine, 'codex logout 2>&1', { timeoutMs: 12_000 });
    return {
      ok: res.code === 0,
      message: stripAnsi(res.stdout || res.stderr).trim() || (res.code === 0 ? '已登出 Codex' : '登出失败'),
    };
  }

  // Gemini agy 为防止破坏正在运行的 agy remote-control，不直接删除令牌文件，提供指引
  return {
    ok: false,
    manualOnly: true,
    message: '为避免影响该机器的 agy 远程控制后台服务，Gemini 换号请在终端中交互完成。',
    command:
      machine === 'macbook'
        ? 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy'
        : machine === 'studio'
          ? 'ssh studio -t "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy"'
          : 'ssh mini -t "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy"',
  };
}

export async function startLoginFlow({ machine, provider, switchAccount = false }) {
  if (!['studio', 'mini', 'macbook'].includes(machine)) throw new Error('Invalid machine');
  if (!['claude', 'gemini', 'codex'].includes(provider)) throw new Error('Invalid provider');

  const flowId = `auth_${crypto.randomBytes(5).toString('hex')}`;
  const remote = !isLocalMachine(machine);

  // Gemini 需要真实 TTY 交互（发终端探测码 ESC[>c），直接给一键复制命令最稳妥
  if (provider === 'gemini') {
    const cmd = remote
      ? `ssh ${machine} -t "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy"`
      : 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy';
    return {
      flowId,
      status: 'manual',
      provider,
      machine,
      message: 'Gemini (agy) 登录需要交互终端（进入后输入 /logout 或按提示重新用 Google 账号授权）：',
      command: cmd,
      url: null,
      deviceCode: null,
    };
  }

  if (switchAccount) {
    await logoutProvider({ machine, provider }).catch(() => {});
  }

  // Codex 走 --device-auth，本机和远端 SSH 都能拿到网页链接 + 一次性验证码
  const cmd = provider === 'codex' ? 'codex' : 'claude';
  const args = provider === 'codex' ? ['login', '--device-auth'] : ['auth', 'login'];

  const flow = {
    flowId,
    provider,
    machine,
    status: 'pending', // pending | completed | error | cancelled
    url: null,
    deviceCode: null,
    output: '',
    message:
      provider === 'codex'
        ? '正在获取 ChatGPT 设备登录链接与验证码…'
        : remote
          ? '正在发起 Claude 登录（若远端钥匙串锁定，可使用下方终端命令）…'
          : '正在获取 Claude 登录授权链接…',
    command:
      provider === 'claude'
        ? `ssh ${machine} -t "claude auth login"`
        : `ssh ${machine} -t "codex login --device-auth"`,
    child: null,
    createdAt: Date.now(),
  };

  const { child } = spawnOnMachine(machine, '/tmp', cmd, args, {
    stdinMode: provider === 'claude' ? 'pipe' : 'ignore',
  });
  flow.child = child;
  activeFlows.set(flowId, flow);

  const ingest = (chunk) => {
    const clean = stripAnsi(chunk.toString()).replace(/__TRIO_REMOTE_PID__=\d+\r?\n?/g, '');
    flow.output = `${flow.output}${clean}`.slice(-3000);
    const { url, deviceCode } = extractAuthUrlAndCode(flow.output);
    if (url) flow.url = url;
    if (deviceCode) flow.deviceCode = deviceCode;
    if (flow.url && flow.deviceCode) {
      flow.message = '请点击下方按钮打开浏览器并输入验证码完成登录，完成后这里会自动刷新：';
    } else if (flow.url) {
      flow.message = '请点击下方按钮在浏览器中完成授权登录，完成后这里会自动刷新：';
    }
  };

  child.stdout.on('data', ingest);
  child.stderr.on('data', ingest);

  const timer = setTimeout(() => {
    if (flow.status === 'pending') {
      flow.status = 'error';
      flow.message = '登录等待超时（5 分钟），可重试或改用下方终端命令。';
      try {
        child.kill('SIGTERM');
      } catch {}
    }
  }, 5 * 60 * 1000);

  child.on('error', (err) => {
    clearTimeout(timer);
    flow.status = 'error';
    flow.message = `启动登录命令失败：${err.message}`;
  });

  child.on('close', (code) => {
    clearTimeout(timer);
    if (flow.status === 'cancelled') return;
    if (code === 0) {
      flow.status = 'completed';
      flow.message = '登录成功！已刷新账号状态。';
    } else {
      flow.status = 'error';
      flow.message =
        flow.output.trim().slice(-240) || `登录未完成 (退出码 ${code})，可改用下方终端命令完成授权。`;
    }
  });

  // 最多等 2.5 秒尽量在首次响应就带回 url / deviceCode
  await new Promise((resolve) => {
    const start = Date.now();
    const check = setInterval(() => {
      if (flow.url || flow.status !== 'pending' || Date.now() - start > 2500) {
        clearInterval(check);
        resolve();
      }
    }, 150);
  });

  return serializeFlow(flow);
}

function serializeFlow(flow) {
  return {
    flowId: flow.flowId,
    provider: flow.provider,
    machine: flow.machine,
    status: flow.status,
    url: flow.url,
    deviceCode: flow.deviceCode,
    acceptsCode: flow.provider === 'claude' && flow.status === 'pending',
    message: flow.message,
    command: flow.command,
  };
}

export function getLoginFlow(flowId) {
  const flow = activeFlows.get(flowId);
  return flow ? serializeFlow(flow) : null;
}

export function submitLoginCode(flowId, code) {
  const flow = activeFlows.get(flowId);
  if (!flow || flow.status !== 'pending' || !flow.child?.stdin) {
    return { ok: false, error: '当前登录会话已结束或不支持输入认证码' };
  }
  const clean = String(code || '').trim();
  if (!clean) return { ok: false, error: '请输入认证码' };
  try {
    flow.child.stdin.write(`${clean}\n`);
    flow.message = '已提交认证码，正在完成登录验证…';
    return { ok: true, flow: serializeFlow(flow) };
  } catch (err) {
    return { ok: false, error: `提交认证码失败：${err.message}` };
  }
}

export function cancelLoginFlow(flowId) {
  const flow = activeFlows.get(flowId);
  if (!flow) return false;
  flow.status = 'cancelled';
  try {
    flow.child?.kill('SIGTERM');
  } catch {}
  activeFlows.delete(flowId);
  return true;
}
