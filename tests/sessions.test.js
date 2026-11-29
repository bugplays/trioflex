import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isProviderSessionUrl,
  isNavigableProviderUrl,
  normalizeSessionUrl,
  cleanSessionTitle,
  formatSessionTime
} from '../extension/src/shared/sessions.js';

test('识别三家会话网址格式', () => {
  // ChatGPT
  assert.equal(isProviderSessionUrl('chatgpt', 'https://chatgpt.com/c/6741a2b3-c4d5-8001'), true);
  assert.equal(isProviderSessionUrl('chatgpt', 'https://chatgpt.com/g/g-p-taox/c/6741a2b3'), true);
  assert.equal(isProviderSessionUrl('chatgpt', 'https://chatgpt.com/'), false);
  assert.equal(isProviderSessionUrl('chatgpt', 'https://claude.ai/chat/abcde'), false);

  // Claude
  assert.equal(isProviderSessionUrl('claude', 'https://claude.ai/chat/12345678-abcd-ef01'), true);
  assert.equal(isProviderSessionUrl('claude', 'https://claude.ai/new'), false);
  assert.equal(isProviderSessionUrl('claude', 'https://claude.ai/projects'), false);

  // Gemini
  assert.equal(isProviderSessionUrl('gemini', 'https://gemini.google.com/app/a1b2c3d4e5'), true);
  assert.equal(isProviderSessionUrl('gemini', 'https://gemini.google.com/u/1/app/a1b2c3d4e5'), true);
  assert.equal(isProviderSessionUrl('gemini', 'https://gemini.google.com/gem/my-gem/9876abcd'), true);
  assert.equal(isProviderSessionUrl('gemini', 'https://gemini.google.com/u/0/gem/my-gem/9876abcd'), true);
  assert.equal(isProviderSessionUrl('gemini', 'https://gemini.google.com/app'), false);
});

test('排除登录与认证路径作为可记录网址', () => {
  assert.equal(isNavigableProviderUrl('chatgpt', 'https://chatgpt.com/auth/login'), false);
  assert.equal(isNavigableProviderUrl('claude', 'https://claude.ai/login'), false);
  assert.equal(isNavigableProviderUrl('chatgpt', 'https://chatgpt.com/g/g-p-taox/project'), true);
  assert.equal(isNavigableProviderUrl('gemini', 'https://accounts.google.com/signin'), false);
});

test('规范化会话 URL 与清洗标题', () => {
  assert.equal(
    normalizeSessionUrl('https://chatgpt.com/c/abcdef123/?model=o3#bottom'),
    'https://chatgpt.com/c/abcdef123'
  );
  assert.equal(cleanSessionTitle('chatgpt', '旅行计划 - ChatGPT'), '旅行计划');
  assert.equal(cleanSessionTitle('claude', 'TAOX 需求评审 | Claude'), 'TAOX 需求评审');
  assert.equal(cleanSessionTitle('gemini', '数据分析 — Google Gemini'), '数据分析');
  assert.equal(cleanSessionTitle('chatgpt', 'ChatGPT'), '未命名会话');
  assert.equal(cleanSessionTitle('claude', 'New Chat'), '未命名会话');
});

test('格式化相对时间', () => {
  const now = 1700000000000;
  assert.equal(formatSessionTime(now - 20_000, now), '刚刚');
  assert.equal(formatSessionTime(now - 5 * 60_000, now), '5 分钟前');
  assert.equal(formatSessionTime(now - 3 * 3600_000, now), '3 小时前');
  assert.match(formatSessionTime(now - 2 * 86400_000, now), /^\d{2}\/\d{2} \d{2}:\d{2}$/);
});
