import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildClaudeArgs, parseClaudeStreamLine } from '../server/lib/drivers/claude.mjs';
import { formatCodexApprovalRequest, parseCodexNotification } from '../server/lib/drivers/codex.mjs';
import { buildGeminiArgs, extractSilentGeminiFailure, parseGeminiStreamLine } from '../server/lib/drivers/gemini.mjs';
import {
  extractAuthUrlAndCode,
  parseClaudeAuthStatus,
  parseCodexLoginStatus,
} from '../server/lib/auth.mjs';
import { detectSafeBindHosts, isTailscaleIpv4 } from '../server/lib/env.mjs';
import {
  extractGeminiUserText,
  parseClaudeTranscriptJsonl,
  parseCodexThreadTurns,
  parseGeminiTranscriptJsonl,
} from '../server/lib/history.mjs';
import { parseAccProjectsOutput, validateNewProjectName } from '../server/lib/projects.mjs';
import {
  configureQuotasStore,
  parseClaudeOAuthUsage,
  parseCodexRateLimits,
  parseGeminiUsageJson,
  updateClaudeRateLimitFromEvent,
} from '../server/lib/quotas.mjs';
import { renderMarkdown } from '../web/markdown.js';

test('Claude stream-json 解析会话 ID、增量文本、工具与结果', () => {
  const ev1 = parseClaudeStreamLine(
    JSON.stringify({
      type: 'stream_event',
      session_id: 'sess-1',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '你好' } },
    }),
  );
  assert.equal(ev1[0].kind, 'session');
  assert.equal(ev1[0].sessionId, 'sess-1');
  assert.equal(ev1[1].kind, 'text_delta');
  assert.equal(ev1[1].text, '你好');

  const ev2 = parseClaudeStreamLine(
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { path: 'a.txt' } }] },
    }),
  );
  assert.equal(ev2[0].kind, 'tool');
  assert.equal(ev2[0].name, 'Read');

  const ev3 = parseClaudeStreamLine(
    JSON.stringify({
      type: 'control_request',
      request_id: 'req_123',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input: { command: 'gh pr view 104' },
        description: '查看 PR #104',
      },
    }),
  );
  assert.equal(ev3[0].kind, 'approval_request');
  assert.equal(ev3[0].requestId, 'req_123');
  assert.equal(ev3[0].command, 'gh pr view 104');
});

test('Gemini agy stream-json 解析 conversation_id、step_update.text_delta 与工具步骤', () => {
  const ev1 = parseGeminiStreamLine(
    JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-42',
        step_index: 3,
        state: 'ACTIVE',
        step_type: 'agent_response',
        text_delta: '已读取=OK',
      },
    }),
  );
  assert.equal(ev1[0].sessionId, 'conv-42');
  assert.equal(ev1[1].kind, 'text_delta');
  assert.equal(ev1[1].text, '已读取=OK');

  const ev2 = parseGeminiStreamLine(
    JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-42',
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'read_file',
        duration_seconds: 0.12,
      },
    }),
  );
  assert.equal(ev2[1].kind, 'tool_result');
  assert.equal(ev2[1].name, 'read_file');
  assert.equal(ev2[1].durationSec, 0.12);

  const errMsg = extractSilentGeminiFailure(
    'jetski: no output produced — a tool required the "write_file" permission that headless mode cannot prompt for, so it was auto-denied.',
  );
  assert.match(errMsg, /write_file/);
  assert.match(errMsg, /自动拦截/);
  assert.equal(extractSilentGeminiFailure('root agent idle; waiting up to 30m0s for 1 background task(s)'), null);
});

test('Codex app-server 通知与审批请求解析', () => {
  const delta = parseCodexNotification({
    method: 'item/agentMessage/delta',
    params: { delta: 'hi!' },
  });
  assert.deepEqual(delta, { kind: 'text_delta', text: 'hi!' });

  const apr = formatCodexApprovalRequest({
    id: 9,
    method: 'item/commandExecution/requestApproval',
    params: { command: 'rm -rf /tmp/demo', cwd: '/tmp' },
  });
  assert.equal(apr.rpcId, 9);
  assert.equal(apr.kind, 'command');
  assert.equal(apr.command, 'rm -rf /tmp/demo');
});

test('安全监听地址只绑定 127.0.0.1 与 Tailscale 100.64.0.0/10，排除公网和局域网 IP', () => {
  assert.equal(isTailscaleIpv4('100.104.128.109'), true);
  assert.equal(isTailscaleIpv4('100.64.0.1'), true);
  assert.equal(isTailscaleIpv4('192.168.1.10'), false);
  assert.equal(isTailscaleIpv4('8.8.8.8'), false);

  const hosts = detectSafeBindHosts({
    en0: [{ family: 'IPv4', internal: false, address: '192.168.1.55' }],
    utun5: [{ family: 'IPv4', internal: false, address: '100.104.128.109' }],
    lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
  });
  assert.deepEqual(hosts, ['127.0.0.1', '100.104.128.109']);
});

test('ACC 项目分工与额度解析', () => {
  const accOut = `
项目（2）
  #17 trio［进行中］
     Chrome 扩展：mini · Gemini
  #15 EyeRecess［进行中］
     iOS / Mac：mini · Codex
  #5 TAOX［进行中］
     网站：Studio · Gemini；Second Number App：Studio · Gemini
`;
  const parsed = parseAccProjectsOutput(accOut);
  assert.equal(parsed.length, 4);
  assert.equal(parsed[0].machine, 'mini');
  assert.equal(parsed[0].provider, 'gemini');
  assert.equal(parsed[3].machine, 'studio');

  const gq = parseGeminiUsageJson({
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { label: 'Five Hour Limit', remaining_fraction: 0.94, reset_time: '2026-11-26T18:49:13Z' },
              { label: 'Weekly Limit', remaining_fraction: 0.98, reset_time: '2026-12-03T07:01:49Z' },
            ],
          },
        ],
      },
    },
  });
  assert.equal(gq.summary, '5h 94% · 周 98%');

  const cq = parseCodexRateLimits({
    rateLimits: {
      planType: 'pro',
      primary: { windowDurationMins: 10080, usedPercent: 15, resetsAt: 1796000000 },
    },
    ordinaryUsageAllowed: true,
  });
  assert.equal(cq.summary, '周 85%');
});

test('Markdown 渲染转义 HTML 防止 XSS 并支持代码块与表格', () => {
  const html = renderMarkdown('**加粗** <script>alert(1)</script>\n\n```js\nconst a = 1;\n```');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('<strong>加粗</strong>'));
  assert.ok(html.includes('copy-code-btn'));
});

test('三家历史记录解析器（Gemini / Claude / Codex）', () => {
  assert.equal(extractGeminiUserText('<USER_REQUEST>\n你好世界\n</USER_REQUEST>'), '你好世界');

  const gemMsgs = parseGeminiTranscriptJsonl(
    [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n测试问题\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ id: 't1', name: 'read_file' }] }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '这是回复内容', model: 'gemini-4-neon-medium' }),
    ].join('\n'),
  );
  assert.equal(gemMsgs.length, 2);
  assert.equal(gemMsgs[0].text, '测试问题');
  assert.equal(gemMsgs[1].text, '这是回复内容');
  assert.equal(gemMsgs[1].tools.length, 1);

  const claMsgs = parseClaudeTranscriptJsonl(
    [
      JSON.stringify({ uuid: 'u1', type: 'user', message: { role: 'user', content: '检查代码' } }),
      JSON.stringify({ uuid: 'a1', type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Read' }] } }),
      JSON.stringify({ uuid: 'u2', type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } }),
      JSON.stringify({ uuid: 'a2', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '检查完成' }] } }),
    ].join('\n'),
  );
  assert.equal(claMsgs.length, 2);
  assert.equal(claMsgs[0].text, '检查代码');
  assert.equal(claMsgs[1].text, '检查完成');
  assert.equal(claMsgs[1].tools.length, 1);

  const cdxMsgs = parseCodexThreadTurns({
    turns: [
      {
        status: 'completed',
        items: [
          { id: 'i1', type: 'userMessage', content: [{ type: 'text', text: '查版本号' }] },
          { id: 'i2', type: 'commandExecution', command: 'cat package.json', status: 'completed' },
          { id: 'i3', type: 'agentMessage', text: '版本是 1.0.0' },
        ],
      },
    ],
  });
  assert.equal(cdxMsgs.length, 2);
  assert.equal(cdxMsgs[0].text, '查版本号');
  assert.equal(cdxMsgs[1].text, '版本是 1.0.0');
  assert.equal(cdxMsgs[1].tools.length, 1);
});

test('认证状态与设备登录链接/验证码解析', () => {
  const cOk = parseClaudeAuthStatus('{"loggedIn":true,"authMethod":"oauth_token"}');
  assert.equal(cOk.loggedIn, true);
  assert.equal(cOk.authMethod, 'oauth_token');

  const cRemoteOff = parseClaudeAuthStatus('{"loggedIn":false,"authMethod":"none"}', { isRemote: true });
  assert.equal(cRemoteOff.loggedIn, false);
  assert.ok(cRemoteOff.detail.includes('钥匙串'));

  const xOk = parseCodexLoginStatus('Logged in using ChatGPT', '', 0);
  assert.equal(xOk.loggedIn, true);
  assert.equal(xOk.authMethod, 'ChatGPT');

  const parsed = extractAuthUrlAndCode('Open https://auth.openai.com/codex/device and enter code: AB12-CD34.');
  assert.equal(parsed.url, 'https://auth.openai.com/codex/device');
  assert.equal(parsed.deviceCode, 'AB12-CD34');
});

test('快速新建项目名称安全校验（拒绝路径穿越和非法字符）', () => {
  assert.equal(validateNewProjectName('my-new-app_2'), 'my-new-app_2');
  assert.throws(() => validateNewProjectName('../etc'), /仅支持/);
  assert.throws(() => validateNewProjectName('a/b'), /仅支持/);
  assert.throws(() => validateNewProjectName(''), /请输入/);
});

test('Claude OAuth 额度解析支持新旧两种格式并计算剩余百分比', () => {
  const legacy = parseClaudeOAuthUsage({
    five_hour: { utilization: 22.4, resets_at: '2026-11-27T07:00:00Z' },
    seven_day: { utilization: 36, resets_at: '2026-11-30T18:00:00Z' },
    seven_day_opus: { utilization: 10, resets_at: '2026-11-30T18:00:00Z' },
  });
  assert.equal(legacy.summary, '5h 78% · 周 64%');
  assert.equal(legacy.hasPercent, true);
  assert.equal(legacy.source, 'oauth');
  assert.ok(legacy.detail.includes('5 小时剩余 78%'));
  assert.ok(legacy.detail.includes('每周剩余 64%'));
  assert.ok(legacy.detail.includes('Opus 每周剩余 90%'));

  const modern = parseClaudeOAuthUsage({
    limits: [
      { kind: 'five_hour', percent: 15, resets_at: '2026-11-27T07:00:00Z' },
      { kind: 'weekly', percent: 40, resets_at: '2026-11-30T18:00:00Z' },
      {
        kind: 'weekly',
        percent: 5,
        resets_at: '2026-11-30T18:00:00Z',
        scope: { model: { display_name: 'Fable' } },
      },
    ],
  });
  assert.equal(modern.summary, '5h 85% · 周 60%');
  assert.ok(modern.detail.includes('Fable 每周剩余 95%'));
});

test('Claude 限额事件持久化且普通 allowed 事件不会覆盖已有百分比', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-quota-test-'));
  try {
    configureQuotasStore(tmpDir);

    const q1 = updateClaudeRateLimitFromEvent({
      rate_limit_info: {
        status: 'allowed',
        rateLimitType: 'five_hour',
        utilization: 0.3,
        resetsAt: 1795676400,
      },
    });
    assert.equal(q1.summary, '5h 70%');
    assert.equal(q1.hasPercent, true);
    assert.ok(fs.existsSync(path.join(tmpDir, 'claude-quota.json')));

    // 普通 allowed 不带 utilization，不应把 5h 70% 覆盖成「会员正常」
    const q2 = updateClaudeRateLimitFromEvent({
      rate_limit_info: { status: 'allowed' },
    });
    assert.equal(q2, null);

    // 模拟重启后重新加载磁盘缓存，依然保留 5h 70%
    configureQuotasStore(tmpDir);
    const q3 = updateClaudeRateLimitFromEvent({
      rate_limit_info: { status: 'allowed' },
    });
    assert.equal(q3, null);
  } finally {
    configureQuotasStore(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('纯聊天（Chat）模式下 Claude 与 Gemini 驱动参数只对话不动文件', () => {
  const cNoAtt = buildClaudeArgs({ mode: 'chat', model: 'sonnet', hasAttachments: false });
  assert.equal(cNoAtt[cNoAtt.indexOf('--model') + 1], 'sonnet');
  assert.ok(cNoAtt.includes('--permission-mode'));
  assert.equal(cNoAtt[cNoAtt.indexOf('--permission-mode') + 1], 'plan');
  assert.equal(cNoAtt[cNoAtt.indexOf('--tools') + 1], '');
  assert.ok(cNoAtt.includes('--append-system-prompt'));

  const cWithAtt = buildClaudeArgs({ mode: 'chat', hasAttachments: true });
  assert.equal(cWithAtt[cWithAtt.indexOf('--tools') + 1], 'Read');

  const cProj = buildClaudeArgs({ mode: 'project' });
  assert.equal(buildClaudeArgs({ mode: 'chat', model: 'default' }).includes('--model'), false);
  assert.equal(cProj[cProj.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.equal(cProj.includes('--tools'), false);

  const gFirst = buildGeminiArgs({ mode: 'chat', prompt: '你好' });
  assert.equal(gFirst[gFirst.indexOf('--mode') + 1], 'plan');
  assert.ok(gFirst[gFirst.indexOf('-p') + 1].includes('纯聊天模式'));
  assert.equal(buildGeminiArgs({ model: 'default' }).includes('--model'), false);
  const gSelected = buildGeminiArgs({ model: 'gemini-from-cli' });
  assert.equal(gSelected[gSelected.indexOf('--model') + 1], 'gemini-from-cli');

  const gResume = buildGeminiArgs({ mode: 'chat', sessionId: 'conv-1', prompt: '继续' });
  assert.equal(gResume[gResume.indexOf('--mode') + 1], 'plan');
  assert.equal(gResume[gResume.indexOf('--print-timeout') + 1], '30m');
  assert.equal(gResume[gResume.indexOf('-p') + 1], '继续');

  const unkCtrl = parseClaudeStreamLine(
    JSON.stringify({
      type: 'control_request',
      request_id: 'req_unk_1',
      request: { subtype: 'hook_callback' },
    }),
  );
  assert.equal(unkCtrl[0].kind, 'unknown_control_request');
  assert.equal(unkCtrl[0].requestId, 'req_unk_1');
  assert.equal(unkCtrl[0].subtype, 'hook_callback');
});
