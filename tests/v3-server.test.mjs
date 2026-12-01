import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startServer } from '../server/index.mjs';

test('Trio v3 HTTP 服务：首页、PWA、Tab CRUD、图片上传与 SSE 集成测试', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-srv-test-'));
  const srv = await startServer({ port: 0, hosts: ['127.0.0.1'], dataDir: tmpDir });
  const base = `http://127.0.0.1:${srv.servers[0].port}`;

  try {
    // 1. 静态页面与 PWA 清单
    const idx = await fetch(`${base}/`);
    assert.equal(idx.status, 200);
    const html = await idx.text();
    assert.ok(html.includes('TrioFlex — Any AI, Side by Side.'));

    const mf = await fetch(`${base}/manifest.webmanifest`);
    assert.equal(mf.status, 200);
    const mfJson = await mf.json();
    assert.equal(mfJson.short_name, 'TrioFlex');

    // 2. bootstrap & health & layout
    const boot = await (await fetch(`${base}/api/bootstrap`)).json();
    assert.deepEqual(boot.state.columnOrder, ['claude', 'gemini', 'codex']);
    assert.ok(boot.version && typeof boot.version.label === 'string' && boot.version.label.startsWith('v'));
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.version.label, boot.version.label);
    assert.ok(boot.cliStatus && 'claude' in boot.cliStatus && 'gemini' in boot.cliStatus && 'codex' in boot.cliStatus);

    const cfgPatched = await (
      await fetch(`${base}/api/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: 'zh-CN', timezone: 'UTC', projectRoots: ['~/Projects'] }),
      })
    ).json();
    assert.equal(cfgPatched.config.timezone, 'UTC');
    assert.equal(cfgPatched.config.language, 'zh-CN');

    const lay = await (
      await fetch(`${base}/api/layout`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme: 'dark', maximizedColumn: 'gemini' }),
      })
    ).json();
    assert.equal(lay.state.theme, 'dark');
    assert.equal(lay.state.maximizedColumn, 'gemini');

    // 3. 创建 / 改名 / 关闭 / 恢复 Tab
    const created = await (
      await fetch(`${base}/api/tabs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'codex',
          machine: boot.localMachine,
          projectPath: '/tmp',
          title: '临时测试',
        }),
      })
    ).json();
    const tabId = created.tab.id;
    assert.equal(created.tab.title, '临时测试');

    const renamed = await (
      await fetch(`${base}/api/tabs/${tabId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '已改名' }),
      })
    ).json();
    assert.equal(renamed.tab.title, '已改名');

    await fetch(`${base}/api/tabs/${tabId}`, { method: 'DELETE' });
    const restored = await (await fetch(`${base}/api/tabs/${tabId}/restore`, { method: 'POST' })).json();
    assert.equal(restored.tab.id, tabId);

    // 4. 图片上传与缩略图读取
    const png1x1 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const up = await (
      await fetch(`${base}/api/uploads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          machine: boot.localMachine,
          filename: 'dot.png',
          mimeType: 'image/png',
          base64: `data:image/png;base64,${png1x1}`,
        }),
      })
    ).json();
    assert.ok(up.previewUrl.startsWith('/api/uploads/'));
    const imgRes = await fetch(`${base}${up.previewUrl}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');

    // 5. SSE 连接能立刻收到 hello 事件
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    assert.ok(chunk.includes('event: hello'));
    ac.abort();

    // 6. /api/tabs/:id/resume 校验不存在的 Tab 返回 404
    const resume404 = await fetch(`${base}/api/tabs/tab_nonexistent/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(resume404.status, 404);

    // 7. 远程访问口令：配置 accessToken 后，错误口令返回 401，正确口令返回 200 并写入 HttpOnly Cookie
    const cfgTok = await (
      await fetch(`${base}/api/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken: 'trio-pass-2026' }),
      })
    ).json();
    assert.equal(cfgTok.config.hasAccessToken, true);
    assert.equal('accessToken' in cfgTok.config, false);

    const badUnlock = await fetch(`${base}/api/auth/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-token' }),
    });
    assert.equal(badUnlock.status, 401);

    const okUnlock = await fetch(`${base}/api/auth/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'trio-pass-2026' }),
    });
    assert.equal(okUnlock.status, 200);
    const setCookie = okUnlock.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('trio_token=trio-pass-2026'));
    assert.ok(setCookie.includes('HttpOnly'));
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Claude 模型列表来自目标机器的 CLI，默认模型交由 CLI 决定', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-claude-models-test-'));
  const mockCli = path.join(tmpDir, 'claude.mjs');
  fs.writeFileSync(mockCli, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (request.type !== 'control_request' || request.request.subtype !== 'initialize') process.exit(1);
  console.log(JSON.stringify({ type: 'control_response', response: {
    request_id: request.request_id, subtype: 'success', response: { models: [
      { value: 'default', displayName: 'CLI Default' },
      { value: 'local/model[1m]', displayName: 'Local Model' },
    ] },
  } }));
});
`, { mode: 0o700 });

  const previousBin = process.env.TRIO_CLAUDE_BIN;
  process.env.TRIO_CLAUDE_BIN = mockCli;
  let srv;
  try {
    srv = await startServer({ port: 0, hosts: ['127.0.0.1'], dataDir: tmpDir, enableWatcher: false });
    const base = `http://127.0.0.1:${srv.servers[0].port}`;
    const boot = await (await fetch(`${base}/api/bootstrap`)).json();
    assert.deepEqual(boot.models.claude.map(({ id }) => id), ['default']);

    const res = await fetch(`${base}/api/models/claude?machine=${boot.localMachine}`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { models: [{ id: 'local/model[1m]', label: 'Local Model' }] });
    assert.equal((await fetch(`${base}/api/models/claude?machine=unknown`)).status, 400);

    const tab = srv.store.createTab({ provider: 'claude', machine: boot.localMachine, mode: 'chat' });
    assert.equal(tab.model, 'default');
    assert.equal(srv.store.updateTab(tab.id, { model: 'local/model[1m]' }).model, 'local/model[1m]');
    assert.equal(srv.store.updateTab(tab.id, { model: 'default' }).model, 'default');

    process.env.TRIO_CLAUDE_BIN = path.join(tmpDir, 'missing-claude');
    assert.equal((await fetch(`${base}/api/models/claude?machine=${boot.localMachine}`)).status, 503);
  } finally {
    if (previousBin === undefined) delete process.env.TRIO_CLAUDE_BIN;
    else process.env.TRIO_CLAUDE_BIN = previousBin;
    await srv?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('新建项目标签页时可在目标机器创建缺失的目录', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-project-directory-test-'));
  const previousPath = process.env.PATH;
  let srv;
  try {
    srv = await startServer({ port: 0, hosts: ['127.0.0.1'], dataDir: tmpDir, enableWatcher: false });
    const base = `http://127.0.0.1:${srv.servers[0].port}`;
    const { localMachine } = await (await fetch(`${base}/api/health`)).json();
    const createTab = (machine, projectPath, options = {}) => fetch(`${base}/api/tabs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'claude', machine, projectPath, createDirectory: true, ...options }),
    });

    const projectPath = path.join(tmpDir, 'new root', 'my project');
    const missingProject = await createTab(localMachine, projectPath, { createDirectory: false });
    assert.equal(missingProject.status, 400);
    assert.match((await missingProject.json()).error, /无法访问项目目录/);

    const createdProject = await createTab(localMachine, projectPath);
    assert.equal(createdProject.status, 201);
    assert.equal((await createdProject.json()).tab.projectPath, projectPath);
    assert.ok(fs.statSync(projectPath).isDirectory());

    const existingFile = path.join(projectPath, 'keep.txt');
    fs.writeFileSync(existingFile, 'project content');
    assert.equal((await createTab(localMachine, projectPath)).status, 201);
    assert.equal((await createTab(localMachine, existingFile)).status, 400);
    assert.equal(fs.readFileSync(existingFile, 'utf8'), 'project content');

    const missingResumePath = path.join(tmpDir, 'old-project');
    assert.equal((await createTab(localMachine, missingResumePath, { sessionId: 'old-session' })).status, 400);
    assert.equal(fs.existsSync(missingResumePath), false);

    // Simulate the SSH host with its own home directory and run only the project preparation command.
    const remoteHome = path.join(tmpDir, 'remote home');
    fs.mkdirSync(remoteHome);
    fs.writeFileSync(path.join(tmpDir, 'ssh'), `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const home = ${JSON.stringify(remoteHome)};
const result = spawnSync('/bin/sh', ['-c', process.argv.at(-1)], {
  cwd: home, env: { ...process.env, HOME: home }, stdio: 'inherit',
});
process.exit(result.status ?? 1);
`, { mode: 0o700 });
    process.env.PATH = `${tmpDir}${path.delimiter}${previousPath || ''}`;
    const remoteMachine = localMachine === 'studio' ? 'mini' : 'studio';
    const remoteProject = await createTab(remoteMachine, "~/Projects/Team's work");
    assert.equal(remoteProject.status, 201);
    const expectedRemotePath = fs.realpathSync(path.join(remoteHome, 'Projects', "Team's work"));
    assert.equal((await remoteProject.json()).tab.projectPath, expectedRemotePath);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await srv?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Codex 与 Antigravity 模型列表保留 CLI 返回的名称和值', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-cli-models-test-'));
  const mockCodex = path.join(tmpDir, 'codex.mjs');
  const mockGemini = path.join(tmpDir, 'agy.mjs');
  fs.writeFileSync(mockCodex, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
if (process.argv[2] !== 'app-server') process.exit(1);
let initialized = false;
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') { initialized = true; return; }
  let result;
  if (message.method === 'initialize') result = {};
  else if (initialized && message.method === 'model/list' && message.params.includeHidden === false) {
    result = message.params.cursor === 'second-page'
      ? { data: [{ model: 'second-model', displayName: 'Second Model' }], nextCursor: null }
      : { data: [
          { id: 'internal-id', model: 'first-model', displayName: 'First Model' },
          { model: 'hidden-model', hidden: true },
        ], nextCursor: 'second-page' };
  } else process.exit(1);
  console.log(JSON.stringify({ id: message.id, result }));
});
`, { mode: 0o700 });
  fs.writeFileSync(mockGemini, `#!/usr/bin/env node
if (process.argv[2] !== 'models') process.exit(1);
console.log('gemini-one\\tGemini One (High)');
console.log('gemini-two   Gemini Two (Medium)');
`, { mode: 0o700 });

  const binaries = { TRIO_CODEX_BIN: mockCodex, TRIO_GEMINI_BIN: mockGemini };
  const previous = Object.fromEntries(Object.keys(binaries).map(name => [name, process.env[name]]));
  Object.assign(process.env, binaries);
  let srv;
  try {
    srv = await startServer({ port: 0, hosts: ['127.0.0.1'], dataDir: tmpDir, enableWatcher: false });
    const base = `http://127.0.0.1:${srv.servers[0].port}`;
    const { localMachine } = await (await fetch(`${base}/api/health`)).json();
    const cases = {
      codex: [{ id: 'first-model', label: 'First Model' }, { id: 'second-model', label: 'Second Model' }],
      gemini: [{ id: 'gemini-one', label: 'Gemini One (High)' }, { id: 'gemini-two', label: 'Gemini Two (Medium)' }],
    };
    for (const [provider, models] of Object.entries(cases)) {
      const response = await fetch(`${base}/api/models/${provider}?machine=${localMachine}`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { models });
      assert.equal(srv.store.createTab({ provider, machine: localMachine, mode: 'chat' }).model, 'default');
    }
    assert.equal((await fetch(`${base}/api/models/custom`)).status, 404);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await srv?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
