import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const EXT_DIR = path.resolve(import.meta.dirname, '..', 'extension');

test('manifest.json 权限、域名、安全策略与静态规则开关合规', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));

  assert.equal(manifest.name, 'Trioflex — ChatGPT, Claude, Gemini & More, Side by Side');
  assert.equal(manifest.short_name, 'Trioflex');
  assert.ok(manifest.description.length <= 132, `description 超过 Chrome 商店 132 字符限制: ${manifest.description.length}`);

  // 权限只能比原版少 + 唯一允许新增 contextMenus
  const allowedPermissions = new Set([
    'storage',
    'tabs',
    'contextMenus',
    'declarativeNetRequest',
    'declarativeNetRequestWithHostAccess'
  ]);
  for (const p of manifest.permissions) {
    assert.ok(allowedPermissions.has(p), `未授权权限: ${p}`);
  }
  assert.ok(!manifest.permissions.includes('cookies'));

  // host_permissions 只留三家
  const forbidden = ['grok', 'deepseek', 'qwen', 'meta.ai', 'fonts.googleapis', 'fonts.gstatic'];
  const rawManifest = JSON.stringify(manifest);
  for (const word of forbidden) {
    assert.ok(!rawManifest.includes(word), `manifest 中不应再出现 ${word}`);
  }

  // 静态 DNR 规则必须保持关闭
  const dnrRules = manifest.declarative_net_request?.rule_resources || [];
  assert.equal(dnrRules.length, 1);
  assert.equal(dnrRules[0].enabled, false);

  // CSP 无外链字体
  const csp = manifest.content_security_policy?.extension_pages || '';
  assert.ok(!csp.includes('fonts.googleapis.com'));
  assert.ok(!csp.includes('fonts.gstatic.com'));
});

test('rules/iframe-headers.json 只含三家域名且仅作用于 sub_frame', () => {
  const rules = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'rules/iframe-headers.json'), 'utf8'));
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0].condition.requestDomains, ['chatgpt.com', 'claude.ai', 'gemini.google.com']);
  assert.deepEqual(rules[0].condition.resourceTypes, ['sub_frame']);
});

test('service-worker.js 保持 session 规则 + tabIds + sub_frame 安全约束', () => {
  const sw = fs.readFileSync(path.join(EXT_DIR, 'src/background/service-worker.js'), 'utf8');
  assert.ok(sw.includes('updateSessionRules'));
  assert.ok(sw.includes("resourceTypes: ['sub_frame']"));
  assert.ok(sw.includes('tabIds: [...tabIds]'));
  assert.ok(!sw.includes('grok.com'));
  assert.ok(!sw.includes('deepseek.com'));
});

test('anti-framebust.js 只在被嵌入时生效', () => {
  const code = fs.readFileSync(path.join(EXT_DIR, 'src/shared/anti-framebust.js'), 'utf8');
  assert.ok(code.includes('if (window.self === window.top) return;'));
});

test('HTML 页面无 Google Fonts 外链', () => {
  for (const rel of ['src/cockpit/cockpit.html', 'src/options/options.html']) {
    const html = fs.readFileSync(path.join(EXT_DIR, rel), 'utf8');
    assert.ok(!html.includes('fonts.googleapis.com'), `${rel} 不应包含 Google Fonts`);
    assert.ok(!html.includes('fonts.gstatic.com'), `${rel} 不应包含 Google Fonts`);
  }
});
