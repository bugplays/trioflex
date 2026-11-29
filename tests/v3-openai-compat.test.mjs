import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadUserConfig, maskConfigForClient, saveUserConfig } from '../server/lib/config.mjs';
import {
  buildOpenAiMessages,
  parseOpenAiSseLine,
  startOpenAiCompatRun,
  testCustomModelConnection,
} from '../server/lib/drivers/openai-compat.mjs';

test('parseOpenAiSseLine 解析标准 delta.content、reasoning_content 与 [DONE]', () => {
  assert.deepEqual(
    parseOpenAiSseLine('data: {"choices":[{"delta":{"content":"你好"}}]}'),
    { kind: 'text_delta', text: '你好' },
  );
  assert.deepEqual(
    parseOpenAiSseLine('data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}'),
    { kind: 'thinking_delta', text: '思考中' },
  );
  assert.deepEqual(parseOpenAiSseLine('data: [DONE]'), { kind: 'done' });
  assert.equal(parseOpenAiSseLine(': keepalive'), null);
});

test('buildOpenAiMessages 保留多轮历史与纯聊天 system 提示', () => {
  const msgs = buildOpenAiMessages({
    mode: 'chat',
    historyMessages: [
      { role: 'user', text: '第一句' },
      { role: 'assistant', text: '第一回复' },
    ],
    prompt: '第二句',
  });
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[1].content, '第一句');
  assert.equal(msgs[2].content, '第一回复');
  assert.equal(msgs[3].content, '第二句');
});

test('config.mjs 保存 customModels 时保留密钥且 maskConfigForClient 绝不回传明文 apiKey', () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-custom-cfg-'));
  try {
    saveUserConfig(
      {
        customModels: [
          {
            id: 'deepseek-chat',
            label: 'DeepSeek',
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
            apiKey: 'demo-secret-key-12345',
          },
        ],
      },
      { dataDir: tmpData },
    );

    const raw = loadUserConfig({ dataDir: tmpData });
    assert.equal(raw.customModels[0].apiKey, 'demo-secret-key-12345');

    const masked = maskConfigForClient(raw);
    assert.equal('apiKey' in masked.customModels[0], false);
    assert.equal(masked.customModels[0].hasApiKey, true);

    // 再次保存不带 apiKey 时应自动保留原密钥
    saveUserConfig(
      {
        customModels: [
          {
            id: 'deepseek-chat',
            label: 'DeepSeek Renamed',
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
          },
        ],
      },
      { dataDir: tmpData },
    );
    const after = loadUserConfig({ dataDir: tmpData });
    assert.equal(after.customModels[0].label, 'DeepSeek Renamed');
    assert.equal(after.customModels[0].apiKey, 'demo-secret-key-12345');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('startOpenAiCompatRun 与 testCustomModelConnection 端到端对接本地模拟 OpenAI SSE 服务', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-openai-e2e-'));
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"Trioflex!"}}]}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
      }
    });
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  try {
    saveUserConfig(
      {
        customModels: [
          { id: 'mock-ollama', label: 'Mock Ollama', baseUrl, model: 'llama3.3' },
        ],
      },
      { dataDir: tmpData },
    );

    const tested = await testCustomModelConnection({ baseUrl, model: 'llama3.3' });
    assert.equal(tested.ok, true);
    assert.equal(tested.reply, 'OK');

    const deltas = [];
    const doneResult = await new Promise((resolve) => {
      startOpenAiCompatRun({
        model: 'mock-ollama',
        prompt: 'Hi',
        dataDir: tmpData,
        callbacks: {
          onTextDelta: (d) => deltas.push(d),
          onDone: (r) => resolve(r),
        },
      });
    });
    assert.equal(doneResult.status, 'completed');
    assert.equal(deltas.join(''), 'Hello Trioflex!');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
