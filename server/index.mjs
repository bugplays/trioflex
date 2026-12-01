import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ActivityWatcher } from './lib/activity-watcher.mjs';
import {
  cancelLoginFlow,
  getLoginFlow,
  getMachineAuthStatus,
  logoutProvider,
  startLoginFlow,
  submitLoginCode,
} from './lib/auth.mjs';
import { loadUserConfig, maskConfigForClient, saveUserConfig } from './lib/config.mjs';
import { testCustomModelConnection } from './lib/drivers/openai-compat.mjs';
import {
  ALL_MACHINES,
  detectLocalCliStatus,
  detectLocalMachine,
  detectSafeBindHosts,
  formatCalgaryTime,
  getAvailableMachines,
  getMachineCatalog,
  isLocalMachine,
  isValidMachineId,
  testSshMachineConnection,
} from './lib/env.mjs';
import { listRemoteSessions, loadSessionHistory } from './lib/history.mjs';
import { createProjectOnMachine, getProjectCatalog, invalidateProjectCatalogCache, prepareProjectDirectory } from './lib/projects.mjs';
import { getProvider, listProviders } from './lib/providers.mjs';
import { configureQuotasStore, getQuotas } from './lib/quotas.mjs';
import { RunManager } from './lib/run-manager.mjs';
import { buildWorkstationStats } from './lib/stats.mjs';
import { DEFAULT_MODELS, PROVIDERS, TrioStore } from './lib/store.mjs';
import { resolveLocalUploadPath, sanitizeUploadedAttachments, saveUploadedImage } from './lib/uploads.mjs';
import { inspectMachinePath, readMachineFileRaw } from './lib/files.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(__dirname, '..');
const WEB_DIR = path.resolve(__dirname, '../web');
const SERVER_STARTED_AT = new Date().toISOString();

let cachedVersionInfo = null;

export function getAppVersionInfo() {
  if (cachedVersionInfo) return cachedVersionInfo;
  let appVersion = '1.0.0';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'));
    if (pkg?.version) appVersion = String(pkg.version);
  } catch {}

  const runGit = (args) => {
    try {
      return execFileSync('git', args, { cwd: REPO_DIR, encoding: 'utf8', timeout: 2000 }).trim();
    } catch {
      return '';
    }
  };
  const commit = runGit(['rev-parse', '--short', 'HEAD']) || null;
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']) || null;
  const committedAtIso = runGit(['show', '-s', '--format=%cI', 'HEAD']) || null;
  const committedAt = committedAtIso ? formatCalgaryTime(committedAtIso) : null;
  const startedAt = formatCalgaryTime(SERVER_STARTED_AT);
  const label = commit ? `v${appVersion} · ${commit}` : `v${appVersion}`;

  cachedVersionInfo = {
    app: appVersion,
    commit,
    branch,
    committedAt,
    startedAt,
    label,
  };
  return cachedVersionInfo;
}

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, limitBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

const SAFE_INLINE_FILE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf', '.txt', '.md', '.csv', '.log', '.json',
]);

function sendSafeUserFileResponse(res, { name, mimeType, buffer, forceDownload = false }) {
  const ext = path.extname(String(name || '')).toLowerCase();
  const mustDownload = forceDownload || !SAFE_INLINE_FILE_EXTS.has(ext);
  const contentType = mustDownload
    ? 'application/octet-stream'
    : mimeType || STATIC_MIME[ext] || 'application/octet-stream';
  const headers = {
    'Content-Type': contentType,
    'Content-Length': buffer.length,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  };
  if (mustDownload) {
    headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name || 'download')}`;
  }
  res.writeHead(200, headers);
  res.end(buffer);
}

function serveStaticFile(res, filePath) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = STATIC_MIME[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(filePath).pipe(res);
}

function isLoopbackRemoteAddr(addr) {
  const s = String(addr || '').trim();
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
}

function parseCookieToken(cookieHeader, key = 'trio_token') {
  const raw = String(cookieHeader || '');
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === key) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return '';
}

function safeTokenEquals(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (!ba.length || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function createTrioApp({ dataDir, enableWatcher = true } = {}) {
  const store = new TrioStore(dataDir, { cleanupStaleOnInit: false });
  configureQuotasStore(store.dataDir);
  const runManager = new RunManager(store);
  runManager.recoverRuns();
  const activityWatcher = new ActivityWatcher({ store, runManager });
  if (enableWatcher) {
    activityWatcher.start();
  }

  const handler = async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    try {
      // 远程访问口令校验：本机回环（127.0.0.1 / ::1）自动免密；
      // 远程访问在配置了 accessToken 或 TRIO_ACCESS_TOKEN 时，所有 /api/*（除健康检查和解锁接口）需校验口令
      if (pathname.startsWith('/api/') && pathname !== '/api/health') {
        const cfgForAuth = loadUserConfig({ dataDir: store.dataDir });
        const expectedToken = String(process.env.TRIO_ACCESS_TOKEN || cfgForAuth.accessToken || '').trim();

        if (method === 'POST' && pathname === '/api/auth/unlock') {
          const body = await readJsonBody(req);
          if (!expectedToken) {
            return sendJson(res, 200, { ok: true, unlocked: true });
          }
          const supplied = String(body?.token || '').trim();
          if (!safeTokenEquals(supplied, expectedToken)) {
            return sendJson(res, 401, { error: '访问口令不正确', authRequired: true });
          }
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Set-Cookie': `trio_token=${encodeURIComponent(expectedToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`,
          });
          res.end(JSON.stringify({ ok: true, unlocked: true }));
          return;
        }

        const remoteAddr = req.socket?.remoteAddress || '';
        const isLoopback = isLoopbackRemoteAddr(remoteAddr);
        if (expectedToken && !isLoopback) {
          const authHeader = String(req.headers.authorization || '');
          const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
          const cookieTok = parseCookieToken(req.headers.cookie, 'trio_token');
          const queryTok = url.searchParams.get('token') || '';
          const provided = bearer || cookieTok || queryTok;
          if (!safeTokenEquals(provided, expectedToken)) {
            return sendJson(res, 401, { error: '需要输入访问口令', authRequired: true });
          }
        }
      }

      // SSE 事件流
      if (method === 'GET' && pathname === '/api/events') {
        req.setTimeout?.(0);
        res.setTimeout?.(0);
        res.socket?.setKeepAlive?.(true, 15_000);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(
          `event: hello\ndata: ${JSON.stringify({
            ok: true,
            running: runManager.getRunningSummary(),
            externalRunning: activityWatcher.getExternalRunningIds(),
          })}\n\n`,
        );
        runManager.addSseClient(res);
        const ping = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(ping);
          }
        }, 20_000);
        ping.unref?.();
        res.on('close', () => clearInterval(ping));
        return;
      }

      const buildModelsPayload = (cfg) => ({
        ...DEFAULT_MODELS,
        custom: (cfg?.customModels || []).map((m) => ({
          id: m.id,
          label: m.label || m.model,
        })),
      });

      // 基础状态与配置
      if (method === 'GET' && pathname === '/api/bootstrap') {
        const cfg = loadUserConfig({ dataDir: store.dataDir });
        return sendJson(res, 200, {
          version: getAppVersionInfo(),
          config: maskConfigForClient(cfg),
          cliStatus: detectLocalCliStatus(),
          providers: listProviders(),
          localMachine: detectLocalMachine(),
          availableMachines: getAvailableMachines({ dataDir: store.dataDir }),
          machines: getMachineCatalog({ dataDir: store.dataDir }),
          models: buildModelsPayload(cfg),
          state: store.getState(),
          laterItems: store.listLaterItems(),
          running: runManager.getRunningSummary(),
          externalRunning: activityWatcher.getExternalRunningIds(),
        });
      }

      if (method === 'GET' && pathname === '/api/config') {
        const cfg = loadUserConfig({ dataDir: store.dataDir });
        return sendJson(res, 200, {
          config: maskConfigForClient(cfg),
          models: buildModelsPayload(cfg),
          availableMachines: getAvailableMachines({ dataDir: store.dataDir }),
          machines: getMachineCatalog({ dataDir: store.dataDir }),
          cliStatus: detectLocalCliStatus(),
        });
      }

      const modelsMatch = pathname.match(/^\/api\/models\/([a-z0-9_-]+)$/);
      if (method === 'GET' && modelsMatch) {
        const provider = getProvider(modelsMatch[1]);
        if (!provider?.listModels) return sendJson(res, 404, { error: 'Model discovery is unavailable for this provider' });
        const machine = url.searchParams.get('machine') || detectLocalMachine();
        if (!isValidMachineId(machine, { dataDir: store.dataDir })) {
          return sendJson(res, 400, { error: 'Invalid machine' });
        }
        try {
          const models = await provider.listModels(machine, { dataDir: store.dataDir });
          return sendJson(res, 200, { models });
        } catch {
          return sendJson(res, 503, { error: 'Could not query CLI models on the selected machine' });
        }
      }

      if (method === 'PATCH' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const config = saveUserConfig(body, { dataDir: store.dataDir });
        invalidateProjectCatalogCache();
        const masked = maskConfigForClient(config);
        const models = buildModelsPayload(config);
        const availableMachines = getAvailableMachines({ dataDir: store.dataDir });
        const machines = getMachineCatalog({ dataDir: store.dataDir });
        runManager.broadcast('config_changed', { config: masked, models, availableMachines, machines });
        return sendJson(res, 200, {
          config: masked,
          models,
          availableMachines,
          machines,
          cliStatus: detectLocalCliStatus(),
        });
      }

      if (method === 'POST' && pathname === '/api/machines/test') {
        const body = await readJsonBody(req);
        const sshHost = String(body?.sshHost || '').trim();
        if (!sshHost) {
          return sendJson(res, 400, { error: '请填写 SSH 主机名或 user@ip' });
        }
        const result = await testSshMachineConnection(sshHost);
        return sendJson(res, 200, result);
      }

      // 战绩与工作量统计
      if (method === 'GET' && pathname === '/api/stats') {
        const range = url.searchParams.get('range') || '7d';
        const stats = buildWorkstationStats(store, { range });
        return sendJson(res, 200, stats);
      }

      // Later（稍后处理 / 备忘收件箱）
      if (method === 'GET' && pathname === '/api/later') {
        return sendJson(res, 200, { items: store.listLaterItems() });
      }

      if (method === 'POST' && pathname === '/api/later') {
        const body = await readJsonBody(req);
        const item = store.addLaterItem(body);
        const items = store.listLaterItems();
        runManager.broadcast('later_updated', { items });
        return sendJson(res, 201, { item, items });
      }

      const laterMatch = pathname.match(/^\/api\/later\/([a-zA-Z0-9_-]+)(?:\/(split))?$/);
      if (laterMatch) {
        const [, laterId, sub] = laterMatch;
        if (method === 'POST' && sub === 'split') {
          const created = store.splitLaterItem(laterId);
          if (!created) return sendJson(res, 400, { error: '该条内容不足 2 项，无法拆分' });
          const items = store.listLaterItems();
          runManager.broadcast('later_updated', { items });
          return sendJson(res, 200, { created, items });
        }
        if (method === 'PATCH' && !sub) {
          const body = await readJsonBody(req);
          const item = store.updateLaterItem(laterId, body);
          if (!item) return sendJson(res, 404, { error: '未找到该条稍后处理项' });
          const items = store.listLaterItems();
          runManager.broadcast('later_updated', { items });
          return sendJson(res, 200, { item, items });
        }
        if (method === 'DELETE' && !sub) {
          const ok = store.deleteLaterItem(laterId);
          if (!ok) return sendJson(res, 404, { error: '未找到该条稍后处理项' });
          const items = store.listLaterItems();
          runManager.broadcast('later_updated', { items });
          return sendJson(res, 200, { deleted: true, items });
        }
      }

      if (method === 'POST' && pathname === '/api/custom-models/test') {
        const body = await readJsonBody(req);
        const cfg = loadUserConfig({ dataDir: store.dataDir });
        const isSavedLookup = Boolean(body?.id && !body?.baseUrl);
        // 测试未保存的新模型时，不允许通过 apiKeyEnv 读取服务端任意环境变量并外发
        const target = isSavedLookup
          ? (cfg.customModels || []).find((m) => m.id === body.id)
          : {
              label: body?.label || '',
              baseUrl: body?.baseUrl || '',
              model: body?.model || '',
              apiKey: body?.apiKey || '',
            };
        if (!target) {
          return sendJson(res, 404, { error: '未找到该自定义模型配置' });
        }
        const result = await testCustomModelConnection(target);
        return sendJson(res, 200, result);
      }

      if (method === 'PATCH' && pathname === '/api/layout') {
        const body = await readJsonBody(req);
        const state = store.updateLayout(body);
        runManager.broadcast('state_changed', { state });
        return sendJson(res, 200, { state });
      }

      // 项目目录 + ACC 分工
      if (method === 'GET' && pathname === '/api/projects') {
        const force = url.searchParams.get('refresh') === '1';
        const catalog = await getProjectCatalog({ force, dataDir: store.dataDir });
        return sendJson(res, 200, catalog);
      }

      // 快速新建项目目录
      if (method === 'POST' && pathname === '/api/projects') {
        const body = await readJsonBody(req);
        const project = await createProjectOnMachine(body);
        const catalog = await getProjectCatalog({ force: true });
        return sendJson(res, 201, { project, catalog });
      }

      // 三家剩余额度
      if (method === 'GET' && pathname === '/api/quotas') {
        const force = url.searchParams.get('refresh') === '1';
        const localOnly = url.searchParams.get('localOnly') === '1';
        const quotas = await getQuotas({ force, localOnly });
        return sendJson(res, 200, quotas);
      }

      // 账号登录状态、登出与登录切换
      if (method === 'GET' && pathname === '/api/auth/status') {
        const machine = url.searchParams.get('machine');
        if (machine && isValidMachineId(machine, { dataDir: store.dataDir })) {
          const one = await getMachineAuthStatus(machine);
          return sendJson(res, 200, { [machine]: one });
        }
        const machines = getAvailableMachines({ dataDir: store.dataDir });
        const results = await Promise.all(
          machines.map((m) =>
            getMachineAuthStatus(m).catch((e) => ({ machine: m, error: e.message, providers: {} })),
          ),
        );
        const payload = {};
        machines.forEach((m, i) => {
          payload[m] = results[i];
        });
        return sendJson(res, 200, payload);
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        const body = await readJsonBody(req);
        const result = await logoutProvider(body);
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const result = await startLoginFlow(body);
        return sendJson(res, 200, result);
      }

      const authFlowMatch = pathname.match(/^\/api\/auth\/login\/([a-zA-Z0-9_-]+)(?:\/(code))?$/);
      if (authFlowMatch) {
        const [, flowId, sub] = authFlowMatch;
        if (method === 'GET' && !sub) {
          const flow = getLoginFlow(flowId);
          if (!flow) return sendJson(res, 404, { error: '登录会话不存在' });
          return sendJson(res, 200, flow);
        }
        if (method === 'POST' && sub === 'code') {
          const body = await readJsonBody(req);
          const result = submitLoginCode(flowId, body.code);
          if (!result.ok) return sendJson(res, 400, result);
          return sendJson(res, 200, result);
        }
        if (method === 'DELETE' && !sub) {
          cancelLoginFlow(flowId);
          return sendJson(res, 200, { cancelled: true });
        }
      }

      // 列出指定机器与项目的最近已有历史会话
      if (method === 'GET' && pathname === '/api/sessions') {
        const provider = url.searchParams.get('provider') || '';
        const machine = url.searchParams.get('machine') || '';
        const projectPath = url.searchParams.get('projectPath') || '';
        const sessions = await listRemoteSessions({ provider, machine, projectPath });
        return sendJson(res, 200, { sessions });
      }

      // 创建项目 Tab（若绑定了已有 sessionId，自动尝试载入历史对话记录）
      if (method === 'POST' && pathname === '/api/tabs') {
        const body = await readJsonBody(req);
        const createMissing = body?.createDirectory === true && !body.sessionId;
        if (body?.mode !== 'chat' && body?.provider !== 'custom' && (createMissing || isLocalMachine(body?.machine))) {
          if (!PROVIDERS.includes(body.provider) || !isValidMachineId(body.machine, { dataDir: store.dataDir })) {
            return sendJson(res, 400, { error: '无效的 AI 或目标机器' });
          }
          try {
            body.projectPath = await prepareProjectDirectory({
              machine: body.machine, projectPath: body.projectPath, createMissing, dataDir: store.dataDir,
            });
          } catch (err) {
            return sendJson(res, 400, { error: err.message });
          }
        }
        const tab = store.createTab(body);
        let importedCount = 0;
        if (tab.sessionId) {
          try {
            const history = await loadSessionHistory({
              provider: tab.provider,
              machine: tab.machine,
              projectPath: tab.mode === 'chat' ? '/tmp' : tab.projectPath,
              sessionId: tab.sessionId,
            });
            if (history.length > 0) {
              store.saveTranscript(tab.id, history);
              importedCount = history.length;
            }
          } catch (err) {
            console.warn('自动载入历史会话失败:', err.message);
          }
        }
        runManager.broadcast('state_changed', { state: store.getState() });
        return sendJson(res, 201, { tab, state: store.getState(), importedCount });
      }

      // 切换激活 Tab（支持按模型栏或按机器栏）
      if (method === 'POST' && pathname === '/api/tabs/active') {
        const body = await readJsonBody(req);
        const state = body.machine
          ? store.setActiveMachineTab(body.machine, body.tabId ?? null)
          : store.setActiveTab(body.provider, body.tabId ?? null);
        runManager.broadcast('state_changed', { state });
        return sendJson(res, 200, { state });
      }

      // 拖拽排序 Tab（支持按模型栏或按机器栏）
      if (method === 'POST' && pathname === '/api/tabs/reorder') {
        const body = await readJsonBody(req);
        if (body.machine) {
          store.reorderMachineTabs(body.machine, body.orderedIds || []);
        } else {
          store.reorderTabs(body.provider, body.orderedIds || []);
        }
        const state = store.getState();
        runManager.broadcast('state_changed', { state });
        return sendJson(res, 200, { state });
      }

      // 队列项操作：取消排队或立即插队转向
      const queueMatch = pathname.match(/^\/api\/tabs\/([a-zA-Z0-9_-]+)\/queue\/([a-zA-Z0-9_-]+)(?:\/(steer))?$/);
      if (queueMatch) {
        const [, tabId, itemId, action] = queueMatch;
        if (method === 'DELETE' && !action) {
          const removed = runManager.removeQueuedItem(tabId, itemId);
          return sendJson(res, 200, { removed, queue: runManager.getQueue(tabId) });
        }
        if (method === 'POST' && action === 'steer') {
          const result = await runManager.steerQueuedItem(tabId, itemId);
          if (!result.ok) return sendJson(res, 404, result);
          return sendJson(res, 200, result);
        }
      }

      // 针对单个 Tab 的路由
      const tabMatch = pathname.match(/^\/api\/tabs\/([a-zA-Z0-9_-]+)(?:\/([a-zA-Z0-9_-]+))?$/);
      if (tabMatch) {
        const tabId = tabMatch[1];
        const sub = tabMatch[2] || '';

        if (method === 'PATCH' && !sub) {
          const body = await readJsonBody(req);
          const tab = store.updateTab(tabId, body);
          runManager.broadcast('tab_updated', { tab });
          return sendJson(res, 200, { tab, state: store.getState() });
        }

        if (method === 'DELETE' && !sub) {
          runManager.stopTurn(tabId);
          const state = store.closeTab(tabId);
          runManager.broadcast('state_changed', { state });
          return sendJson(res, 200, { state });
        }

        if (method === 'POST' && sub === 'restore') {
          const tab = store.restoreTab(tabId);
          runManager.broadcast('state_changed', { state: store.getState() });
          return sendJson(res, 200, { tab, state: store.getState() });
        }

        if (method === 'POST' && sub === 'new-session') {
          if (runManager.getActiveRunSnapshot(tabId)) {
            return sendJson(res, 409, { error: '当前 Tab 正在运行，请先停止再新建会话' });
          }
          const tab = store.startNewSession(tabId);
          runManager.broadcast('tab_updated', { tab });
          return sendJson(res, 200, { tab, messages: store.getTranscript(tabId) });
        }

        if (method === 'POST' && sub === 'sync-history') {
          const found = store.findTab(tabId);
          if (!found) return sendJson(res, 404, { error: 'Tab not found' });
          if (runManager.getActiveRunSnapshot(tabId)) {
            return sendJson(res, 409, { error: '当前 Tab 正在运行，请等本轮结束或先停止再载入历史' });
          }
          const body = await readJsonBody(req);
          const sid = String(body.sessionId || found.tab.sessionId || '').trim();
          if (!sid) {
            return sendJson(res, 400, { error: '当前 Tab 还没有绑定会话 ID' });
          }
          if (sid !== found.tab.sessionId) {
            store.bindSession(tabId, sid);
          }
          const history = await loadSessionHistory({
            provider: found.tab.provider,
            machine: found.tab.machine,
            projectPath: found.tab.mode === 'chat' ? '/tmp' : found.tab.projectPath,
            sessionId: sid,
          });
          if (history.length > 0) {
            store.saveTranscript(tabId, history);
          }
          const messages = store.getTranscript(tabId);
          runManager.broadcast('tab_updated', { tab: found.tab });
          return sendJson(res, 200, { tab: found.tab, messages, importedCount: history.length });
        }

        if (method === 'GET' && sub === 'messages') {
          const found = store.findTab(tabId);
          if (!found) return sendJson(res, 404, { error: 'Tab not found' });
          const messages = store.getTranscript(tabId);
          const activeRun = runManager.getActiveRunSnapshot(tabId);
          return sendJson(res, 200, { tab: found.tab, messages, activeRun });
        }

        if (method === 'POST' && sub === 'messages') {
          const body = await readJsonBody(req);
          const prompt = String(body.prompt || '').trim();
          const rawAttachments = Array.isArray(body.attachments) ? body.attachments : [];
          const safeAttachments = sanitizeUploadedAttachments(rawAttachments);
          if (rawAttachments.length > 0 && safeAttachments.length < rawAttachments.length) {
            return sendJson(res, 400, { error: '部分附件已失效或校验不通过，请重新上传后再发送' });
          }
          if (!prompt && safeAttachments.length === 0) {
            return sendJson(res, 400, { error: '消息不能为空' });
          }
          const result = runManager.startTurn(tabId, {
            prompt: prompt || '请查看我上传的附件并说明你的看法。',
            attachments: safeAttachments,
            model: body.model || null,
            replyTo: body.replyTo || null,
          });
          return sendJson(res, 202, result);
        }

        if (method === 'POST' && sub === 'stop') {
          const stopped = runManager.stopTurn(tabId);
          return sendJson(res, 200, { stopped });
        }

        if (method === 'POST' && sub === 'resume') {
          const body = await readJsonBody(req);
          try {
            const result = runManager.resumeInterruptedTab(tabId, {
              prompt: typeof body.prompt === 'string' ? body.prompt : null,
            });
            return sendJson(res, 202, result);
          } catch (err) {
            return sendJson(res, err.statusCode || 400, { error: err.message });
          }
        }

        if (method === 'POST' && sub === 'approval') {
          const body = await readJsonBody(req);
          const ok = runManager.resolveApproval(tabId, body.approvalId, body.decision);
          if (!ok) return sendJson(res, 404, { error: '未找到对应的待审批请求' });
          return sendJson(res, 200, { ok: true });
        }
      }

      // 图片上传与缩略图访问
      if (method === 'POST' && pathname === '/api/uploads') {
        const body = await readJsonBody(req);
        const saved = await saveUploadedImage(body);
        return sendJson(res, 201, saved);
      }

      // 将前端生成的图片（如战绩图 / 预览图）直接保存到本机 ~/Downloads 目录（解决 macOS WKWebView 无法直接下载 data URL）
      if (method === 'POST' && pathname === '/api/exports/image') {
        const body = await readJsonBody(req);
        const rawBase64 = String(body?.base64 || '').replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
        const buf = Buffer.from(rawBase64, 'base64');
        if (!buf.length) return sendJson(res, 400, { error: '图片内容为空' });
        if (buf.length > 15 * 1024 * 1024) return sendJson(res, 413, { error: '图片超过 15MB 限制' });
        const rawName = path.basename(String(body?.filename || 'trioflex-image.png')).replace(/[^a-zA-Z0-9._-]/g, '_');
        const ext = path.extname(rawName).toLowerCase();
        const safeExt = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext) ? ext : '.png';
        const stem = (rawName.slice(0, rawName.length - ext.length) || 'trioflex-image').slice(0, 64);
        const downloadsDir = path.join(os.homedir(), 'Downloads');
        fs.mkdirSync(downloadsDir, { recursive: true });
        let finalName = `${stem}${safeExt}`;
        let targetPath = path.join(downloadsDir, finalName);
        if (fs.existsSync(targetPath)) {
          const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(11, 19);
          finalName = `${stem}-${ts}${safeExt}`;
          targetPath = path.join(downloadsDir, finalName);
        }
        fs.writeFileSync(targetPath, buf);
        return sendJson(res, 201, { ok: true, filename: finalName, savedPath: targetPath });
      }

      const uploadMatch = pathname.match(/^\/api\/uploads\/([^/]+)$/);
      if (method === 'GET' && uploadMatch) {
        const filePath = resolveLocalUploadPath(decodeURIComponent(uploadMatch[1]));
        if (!filePath) return sendJson(res, 404, { error: 'File not found' });
        const ext = path.extname(filePath).toLowerCase();
        return sendSafeUserFileResponse(res, {
          name: path.basename(filePath),
          mimeType: STATIC_MIME[ext] || 'application/octet-stream',
          buffer: fs.readFileSync(filePath),
          forceDownload: false,
        });
      }

      // 跨机器只读文件/目录预览与下载代理（受白名单目录与敏感文件黑名单保护）
      if (method === 'GET' && pathname === '/api/files/inspect') {
        try {
          const machine = url.searchParams.get('machine') || detectLocalMachine();
          const filePath = url.searchParams.get('path') || '';
          const info = await inspectMachinePath({ machine, filePath, dataDir: store.dataDir });
          return sendJson(res, 200, info);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message });
        }
      }

      if (method === 'GET' && pathname === '/api/files/raw') {
        try {
          const machine = url.searchParams.get('machine') || detectLocalMachine();
          const filePath = url.searchParams.get('path') || '';
          const download = url.searchParams.get('download') === '1';
          const { name, mimeType, buffer } = await readMachineFileRaw({
            machine,
            filePath,
            dataDir: store.dataDir,
          });
          return sendSafeUserFileResponse(res, {
            name,
            mimeType,
            buffer,
            forceDownload: download,
          });
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message });
        }
      }

      // 健康检查
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          version: getAppVersionInfo(),
          localMachine: detectLocalMachine(),
          uptimeSec: Math.round(process.uptime()),
        });
      }

      // 静态前端资源
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(WEB_DIR, rel);
        if (!resolved.startsWith(WEB_DIR)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        return serveStaticFile(res, resolved);
      }

      return sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      return sendJson(res, 500, { error: err?.message || 'Internal Server Error' });
    }
  };

  return { store, runManager, activityWatcher, handler };
}

export async function startServer({ port = Number(process.env.TRIO_PORT || 3456), hosts = detectSafeBindHosts(), dataDir, enableWatcher = true } = {}) {
  const app = createTrioApp({ dataDir, enableWatcher });
  const servers = [];

  for (const host of hosts) {
    const srv = http.createServer(app.handler);
    srv.requestTimeout = 0;
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, host, () => resolve());
    });
    servers.push({ host, server: srv, port: srv.address().port });
  }

  return {
    ...app,
    servers,
    async close() {
      app.activityWatcher?.stop?.();
      app.runManager?.detachAll?.();
      await Promise.all(
        servers.map(
          ({ server }) =>
            new Promise((resolve) => {
              server.close(() => resolve());
              server.closeAllConnections?.();
            }),
        ),
      );
    },
  };
}

// 作为主程序直接运行时启动监听
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.TRIO_PORT || 3456);
  startServer({ port })
    .then((srv) => {
      const urls = srv.servers.map((s) => `http://${s.host}:${s.port}`);
      console.log(`TrioFlex 服务已启动（仅本机与 Tailscale 内网）：`);
      for (const u of urls) console.log(`  - ${u}`);
      console.log(`当前所在机器：${detectLocalMachine()}`);

      let shuttingDown = false;
      const gracefulShutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        // 仅关闭 HTTP 服务与文件监听，不终止脱离运行的会话子进程
        srv
          .close()
          .catch(() => {})
          .finally(() => process.exit(0));
      };
      process.on('SIGTERM', gracefulShutdown);
      process.on('SIGINT', gracefulShutdown);
    })
    .catch((err) => {
      console.error('TrioFlex 启动失败:', err);
      process.exit(1);
    });
}
