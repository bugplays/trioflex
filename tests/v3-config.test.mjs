import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  formatLocalTime,
  loadUserConfig,
  maskConfigForClient,
  saveUserConfig,
} from '../server/lib/config.mjs';
import { buildDetachedCommandSpec } from '../server/lib/detached-process.mjs';

test('通用配置默认返回单机 local、英文与自动时区，且支持自定义 SSH 机器持久化', () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-cfg-data-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-cfg-home-'));
  try {
    fs.mkdirSync(path.join(tmpHome, 'Code'));
    const def = loadUserConfig({ dataDir: tmpData, homeDir: tmpHome });
    assert.equal(def.exists, false);
    assert.equal(def.language, 'en');
    assert.equal(def.timezone, 'auto');
    assert.equal(def.machines.length, 1);
    assert.equal(def.machines[0].id, 'local');
    assert.deepEqual(def.projectRoots, [path.join(tmpHome, 'Code')]);
    assert.equal(def.integrations.acc, false);

    const saved = saveUserConfig(
      {
        language: 'zh-CN',
        timezone: 'America/Edmonton',
        projectRoots: ['~/Projects', '~/Work'],
        machines: [
          { id: 'local', name: 'MacBook', short: 'B', type: 'local' },
          { id: 'studio', name: 'Studio', short: 'S', type: 'ssh', sshHost: 'studio' },
          { id: 'bad host!!', name: 'Invalid', type: 'ssh' },
        ],
        integrations: { acc: true },
      },
      { dataDir: tmpData, homeDir: tmpHome },
    );
    assert.equal(saved.exists, true);
    assert.equal(saved.machines.length, 2);
    assert.equal(saved.machines[1].sshHost, 'studio');

    const reloaded = loadUserConfig({ dataDir: tmpData, homeDir: tmpHome });
    assert.equal(reloaded.language, 'zh-CN');
    assert.equal(reloaded.timezone, 'America/Edmonton');
    assert.deepEqual(reloaded.projectRoots, [
      path.join(tmpHome, 'Projects'),
      path.join(tmpHome, 'Work'),
    ]);
    assert.equal(reloaded.integrations.acc, true);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('formatLocalTime 支持指定 IANA 时区与无效时区安全兜底', () => {
  const utc = formatLocalTime('2026-11-27T06:30:00Z', { timezone: 'UTC' });
  assert.equal(utc, '11-27 06:30');

  const shanghai = formatLocalTime('2026-11-27T06:30:00Z', { timezone: 'Asia/Shanghai' });
  assert.equal(shanghai, '11-27 14:30');

  const fallback = formatLocalTime('2026-11-27T06:30:00Z', { timezone: 'Invalid/Zone' });
  assert.equal(fallback, '11-27 06:30');
});

test('accessToken 持久化保存且对外遮罩不返回明文', () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-tok-data-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-tok-home-'));
  try {
    const saved = saveUserConfig({ accessToken: 'my-secret-passcode' }, { dataDir: tmpData, homeDir: tmpHome });
    assert.equal(saved.accessToken, 'my-secret-passcode');
    const masked = maskConfigForClient(saved);
    assert.equal(masked.hasAccessToken, true);
    assert.equal('accessToken' in masked, false);

    const cleared = saveUserConfig({ accessToken: '' }, { dataDir: tmpData, homeDir: tmpHome });
    assert.equal(cleared.accessToken, '');
    assert.equal(maskConfigForClient(cleared).hasAccessToken, false);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('buildDetachedCommandSpec 对自定义 SSH 机器使用配置中的 sshHost 并带 -- 防护', () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-ssh-data-'));
  const prevDataDir = process.env.TRIO_DATA_DIR;
  try {
    saveUserConfig(
      {
        machines: [
          { id: 'local', name: 'This Mac', short: 'L', type: 'local' },
          { id: 'gpu-box', name: 'GPU Box', short: 'G', type: 'ssh', sshHost: 'ubuntu@10.0.0.8' },
        ],
      },
      { dataDir: tmpData },
    );
    process.env.TRIO_DATA_DIR = tmpData;
    const spec = buildDetachedCommandSpec('gpu-box', '/home/ubuntu/app', 'claude', ['-p', 'hi']);
    assert.equal(spec.isRemote, true);
    assert.equal(spec.cmd, 'ssh');
    const sepIdx = spec.args.indexOf('--');
    assert.ok(sepIdx >= 0, 'ssh 参数必须包含 --');
    assert.equal(spec.args[sepIdx + 1], 'ubuntu@10.0.0.8');
  } finally {
    if (prevDataDir === undefined) delete process.env.TRIO_DATA_DIR;
    else process.env.TRIO_DATA_DIR = prevDataDir;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
