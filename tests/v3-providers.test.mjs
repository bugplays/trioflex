import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getProvider,
  listProviders,
  registerProvider,
  unregisterProvider,
} from '../server/lib/providers.mjs';
import { resolveLanguage, t } from '../web/i18n.js';

test('Provider 注册表包含内置三家 CLI 并支持动态注册/卸载扩展 Provider', () => {
  const builtinIds = listProviders().map((p) => p.id);
  assert.ok(builtinIds.includes('claude'));
  assert.ok(builtinIds.includes('gemini'));
  assert.ok(builtinIds.includes('codex'));
  assert.equal(typeof getProvider('claude').startRun, 'function');

  const custom = registerProvider({
    id: 'ollama',
    name: 'Ollama Local',
    short: 'O',
    kind: 'local',
    defaultModels: [{ id: 'llama3.3', label: 'Llama 3.3' }],
    startRun: () => ({ stop() {} }),
  });
  assert.equal(custom.id, 'ollama');
  assert.equal(custom.kind, 'local');
  assert.ok(listProviders().some((p) => p.id === 'ollama'));

  // 公开列表不暴露内部函数句柄
  const pubOllama = listProviders().find((p) => p.id === 'ollama');
  assert.equal('startRun' in pubOllama, false);

  assert.equal(unregisterProvider('ollama'), true);
  assert.equal(getProvider('ollama'), null);
});

test('前端 i18n 支持中英文切换、占位符插值与未知语言兜底', () => {
  assert.equal(resolveLanguage('en'), 'en');
  assert.equal(resolveLanguage('zh-CN'), 'zh-CN');
  assert.equal(resolveLanguage('fr'), 'zh-CN');

  assert.equal(t('en', 'nav.settings'), 'Settings');
  assert.equal(t('zh-CN', 'nav.settings'), '设置');
  assert.equal(t('en', 'host.remote', { machine: 'studio' }), 'Server: studio');
  assert.equal(t('zh-CN', 'host.remote', { machine: 'studio' }), '服务在 studio');
});
