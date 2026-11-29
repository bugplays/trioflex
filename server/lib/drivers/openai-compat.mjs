import fs from 'node:fs';
import path from 'node:path';
import { loadUserConfig } from '../config.mjs';

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/**
 * 解析单行 OpenAI 兼容 SSE 输出（data: {...}）
 */
export function parseOpenAiSseLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed.startsWith(':')) return null;
  if (!trimmed.startsWith('data:')) return null;
  const payload = trimmed.slice(5).trim();
  if (!payload) return null;
  if (payload === '[DONE]') return { kind: 'done' };
  let obj;
  try {
    obj = JSON.parse(payload);
  } catch {
    return null;
  }
  const choice = obj?.choices?.[0];
  const delta = choice?.delta;
  if (!delta || typeof delta !== 'object') return null;

  const text = typeof delta.content === 'string' ? delta.content : '';
  const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
  if (text) return { kind: 'text_delta', text };
  if (reasoning) return { kind: 'thinking_delta', text: reasoning };
  return null;
}

function normalizeBaseUrl(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return `${clean}/chat/completions`;
}

const TEXT_FILE_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.log', '.xml', '.yaml', '.yml', '.toml', '.ini', '.env',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.swift', '.go', '.rs', '.java', '.kt', '.c', '.cpp', '.h',
  '.html', '.css', '.scss', '.sql', '.sh', '.zsh', '.bash',
]);

function encodeImageAttachment(att) {
  const target = att?.targetPath;
  if (!target || !fs.existsSync(target)) return null;
  const ext = path.extname(target).toLowerCase();
  const isImg = att.isImage !== undefined ? Boolean(att.isImage) : Boolean(MIME_BY_EXT[ext]);
  if (!isImg) return null;
  try {
    const mime = MIME_BY_EXT[ext] || 'image/png';
    const b64 = fs.readFileSync(target).toString('base64');
    return {
      type: 'image_url',
      image_url: { url: `data:${mime};base64,${b64}` },
    };
  } catch {
    return null;
  }
}

function readInlineTextAttachment(att) {
  const target = att?.targetPath;
  if (!target || !fs.existsSync(target)) return null;
  const ext = path.extname(att.originalName || target).toLowerCase();
  if (!TEXT_FILE_EXTS.has(ext) && !String(att.mimeType || '').startsWith('text/')) return null;
  try {
    const stat = fs.statSync(target);
    if (stat.size > 64 * 1024) {
      return `【附件 ${att.originalName || path.basename(target)}（文件超过 64KB，仅节选前 16KB）】\n${fs.readFileSync(target, 'utf8').slice(0, 16384)}`;
    }
    return `【附件 ${att.originalName || path.basename(target)}】\n${fs.readFileSync(target, 'utf8')}`;
  } catch {
    return null;
  }
}

/**
 * 构造 OpenAI 兼容 messages 数组（带最近多轮上下文与可选图片）
 */
export function buildOpenAiMessages({ historyMessages = [], prompt = '', attachments = [], mode = 'chat' } = {}) {
  const messages = [];
  if (mode === 'chat') {
    messages.push({
      role: 'system',
      content: 'You are a helpful AI assistant inside Trioflex. Reply clearly and concisely.',
    });
  }

  // 只取最近 24 条已完成的用户/助手消息，防止上下文无限膨胀
  const validHistory = (historyMessages || [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim())
    .slice(-24);

  for (const m of validHistory) {
    messages.push({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.text,
    });
  }

  const textExtras = (attachments || []).map(readInlineTextAttachment).filter(Boolean);
  const fullPrompt = textExtras.length > 0 ? `${prompt}\n\n${textExtras.join('\n\n')}` : prompt;
  const imageParts = (attachments || []).map(encodeImageAttachment).filter(Boolean);
  if (imageParts.length > 0) {
    messages.push({
      role: 'user',
      content: [{ type: 'text', text: fullPrompt }, ...imageParts],
    });
  } else {
    messages.push({ role: 'user', content: fullPrompt });
  }

  return messages;
}

export function resolveApiKey(modelDef) {
  if (!modelDef) return '';
  if (typeof modelDef.apiKey === 'string' && modelDef.apiKey.trim()) {
    return modelDef.apiKey.trim();
  }
  if (typeof modelDef.apiKeyEnv === 'string' && modelDef.apiKeyEnv.trim()) {
    return String(process.env[modelDef.apiKeyEnv.trim()] || '').trim();
  }
  return '';
}

export function resolveCustomModelConfig(modelId, dataDir = null) {
  const cfg = loadUserConfig(dataDir ? { dataDir } : {});
  const list = Array.isArray(cfg.customModels) ? cfg.customModels : [];
  if (!list.length) return null;
  if (modelId) {
    const exact = list.find((m) => m.id === modelId || m.model === modelId);
    if (exact) return exact;
  }
  return list[0];
}

export async function testCustomModelConnection(modelDef) {
  const endpoint = normalizeBaseUrl(modelDef?.baseUrl);
  if (!endpoint) {
    throw new Error('请填写接口地址（Base URL）');
  }
  const modelName = String(modelDef?.model || '').trim();
  if (!modelName) {
    throw new Error('请填写模型名称（Model ID）');
  }
  const apiKey = resolveApiKey(modelDef);
  const headers = {
    'Content-Type': 'application/json',
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };

  const started = Date.now();
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: modelName,
      messages: [{ role: 'user', content: 'Reply with just: OK' }],
      max_tokens: 16,
      stream: false,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const elapsedMs = Date.now() - started;
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200) || res.statusText}`);
  }
  const json = await res.json();
  const reply = json?.choices?.[0]?.message?.content || 'OK';
  return {
    ok: true,
    elapsedMs,
    reply: String(reply).trim().slice(0, 80),
  };
}

/**
 * 通用 OpenAI 兼容 / Ollama 流式对话驱动
 */
export function startOpenAiCompatRun({
  model,
  prompt,
  attachments = [],
  mode = 'chat',
  historyMessages = [],
  dataDir = null,
  callbacks = {},
}) {
  const controller = new AbortController();
  let stopped = false;
  let finished = false;

  const finishOnce = (payload) => {
    if (finished) return;
    finished = true;
    callbacks.onDone?.(payload);
  };

  (async () => {
    try {
      const modelDef = resolveCustomModelConfig(model, dataDir);
      if (!modelDef) {
        finishOnce({
          status: 'error',
          error: '尚未配置任何自定义 AI 模型，请先点击右上角「设置」添加 Ollama / DeepSeek / OpenRouter 等模型。',
        });
        return;
      }

      const endpoint = normalizeBaseUrl(modelDef.baseUrl);
      if (!endpoint) {
        finishOnce({ status: 'error', error: `模型「${modelDef.label}」缺少接口地址（Base URL）` });
        return;
      }

      const apiKey = resolveApiKey(modelDef);
      const headers = {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      };

      const messages = buildOpenAiMessages({
        historyMessages,
        prompt,
        attachments,
        mode,
      });

      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: modelDef.model,
          messages,
          stream: true,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        finishOnce({
          status: 'error',
          error: `${modelDef.label} 返回错误 (${res.status})：${errBody.slice(0, 300) || res.statusText}`,
        });
        return;
      }

      if (!res.body) {
        const json = await res.json();
        const text = json?.choices?.[0]?.message?.content || '';
        if (text) callbacks.onTextDelta?.(text);
        finishOnce({ status: 'completed', finalText: text });
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let fullText = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          const ev = parseOpenAiSseLine(line);
          if (!ev) continue;
          if (ev.kind === 'text_delta') {
            fullText += ev.text;
            callbacks.onTextDelta?.(ev.text);
          } else if (ev.kind === 'done') {
            finishOnce({ status: 'completed', finalText: fullText || undefined });
            return;
          }
        }
      }

      finishOnce({ status: 'completed', finalText: fullText || undefined });
    } catch (err) {
      if (stopped || err?.name === 'AbortError') {
        finishOnce({ status: 'interrupted' });
        return;
      }
      finishOnce({
        status: 'error',
        error: `连接自定义 AI 失败：${err?.message || String(err)}`,
      });
    }
  })();

  return {
    stop() {
      stopped = true;
      try {
        controller.abort();
      } catch {}
    },
  };
}
