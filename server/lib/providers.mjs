import { attachClaudeRun, startClaudeRun } from './drivers/claude.mjs';
import { attachCodexRun, startCodexRun } from './drivers/codex.mjs';
import { attachGeminiRun, startGeminiRun } from './drivers/gemini.mjs';
import { startOpenAiCompatRun } from './drivers/openai-compat.mjs';
import { DEFAULT_MODELS } from './store.mjs';

/**
 * 可插拔 AI Provider 注册表（Any AI in each）：
 * - 内置三家官方 CLI（Claude / Gemini / Codex）
 * - 后续新增 API Key（OpenAI / Anthropic / Gemini）或本地模型（Ollama / LM Studio）只需注册一个驱动对象，无需改动 RunManager
 */
const registry = new Map();

export function registerProvider(def) {
  if (!def || typeof def !== 'object') {
    throw new Error('Provider definition must be an object');
  }
  const id = String(def.id || '').trim().toLowerCase();
  if (!id || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) {
    throw new Error(`Invalid provider id: ${def.id}`);
  }
  if (typeof def.startRun !== 'function') {
    throw new Error(`Provider ${id} must provide startRun(opts)`);
  }
  const entry = {
    id,
    name: String(def.name || id),
    short: String(def.short || id[0].toUpperCase()),
    kind: def.kind || 'cli', // 'cli' | 'api' | 'local'
    supportsChatMode: def.supportsChatMode !== false,
    supportsResume: def.supportsResume !== false,
    defaultModels: Array.isArray(def.defaultModels) ? def.defaultModels : [],
    startRun: def.startRun,
    attachRun: typeof def.attachRun === 'function' ? def.attachRun : null,
  };
  registry.set(id, entry);
  return entry;
}

export function unregisterProvider(id) {
  return registry.delete(String(id || '').trim().toLowerCase());
}

export function getProvider(id) {
  return registry.get(String(id || '').trim().toLowerCase()) || null;
}

export function listProviders() {
  return [...registry.values()].map(({ startRun, attachRun, ...pub }) => pub);
}

// 注册内置三家 CLI Provider
registerProvider({
  id: 'claude',
  name: 'Claude',
  short: 'C',
  kind: 'cli',
  supportsChatMode: true,
  supportsResume: true,
  defaultModels: DEFAULT_MODELS.claude,
  startRun: startClaudeRun,
  attachRun: attachClaudeRun,
});

registerProvider({
  id: 'gemini',
  name: 'Gemini',
  short: 'G',
  kind: 'cli',
  supportsChatMode: true,
  supportsResume: true,
  defaultModels: DEFAULT_MODELS.gemini,
  startRun: startGeminiRun,
  attachRun: attachGeminiRun,
});

registerProvider({
  id: 'codex',
  name: 'Codex',
  short: 'X',
  kind: 'cli',
  supportsChatMode: true,
  supportsResume: true,
  defaultModels: DEFAULT_MODELS.codex,
  startRun: startCodexRun,
  attachRun: attachCodexRun,
});

registerProvider({
  id: 'custom',
  name: '自定义 AI',
  short: 'A',
  kind: 'api',
  supportsChatMode: true,
  supportsResume: false,
  defaultModels: DEFAULT_MODELS.custom || [],
  startRun: startOpenAiCompatRun,
  attachRun: null,
});
