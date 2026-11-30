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
