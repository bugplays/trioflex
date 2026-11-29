import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { saveUserConfig } from '../server/lib/config.mjs';
import {
  getAvailableMachines,
  getMachineCatalog,
  isValidMachineId,
  resolveMachineTarget,
  validateSshHost,
} from '../server/lib/env.mjs';
import { TrioStore } from '../server/lib/store.mjs';

test('validateSshHost 拒绝非法命令注入字符并允许标准别名与 user@ip', () => {
  assert.equal(validateSshHost('studio'), 'studio');
  assert.equal(validateSshHost('ubuntu@192.168.1.50'), 'ubuntu@192.168.1.50');
  assert.equal(validateSshHost('dev_box-1.local'), 'dev_box-1.local');
  assert.throws(() => validateSshHost('studio; rm -rf /'), /仅支持/);
  assert.throws(() => validateSshHost('-oProxyCommand=bad'), /仅支持/);
  assert.throws(() => validateSshHost(''), /仅支持/);
});

test('自定义远程 SSH 机器可在配置层、机器目录与 TrioStore 中端到端使用', () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-machine-test-'));
  try {
    saveUserConfig(
      {
        machines: [
          { id: 'local', name: 'This Mac', short: 'L', type: 'local' },
          { id: 'gpu-box', name: 'GPU 主机', short: 'G', type: 'ssh', sshHost: 'ubuntu@10.0.0.8' },
        ],
      },
      { dataDir: tmpData },
    );

    assert.equal(isValidMachineId('gpu-box', { dataDir: tmpData }), true);
    assert.equal(isValidMachineId('unknown-box', { dataDir: tmpData }), false);

    const target = resolveMachineTarget('gpu-box', { dataDir: tmpData });
    assert.equal(target.sshHost, 'ubuntu@10.0.0.8');
    assert.equal(target.isLocal, false);
    assert.equal(target.isCustom, true);

    assert.ok(getAvailableMachines({ dataDir: tmpData }).includes('gpu-box'));
    const catalog = getMachineCatalog({ dataDir: tmpData });
    assert.ok(catalog.some((m) => m.id === 'gpu-box' && m.name === 'GPU 主机'));

    const store = new TrioStore(tmpData);
    const tab = store.createTab({
      provider: 'claude',
      machine: 'gpu-box',
      projectPath: '/home/ubuntu/demo',
      title: 'gpu-demo',
    });
    assert.equal(tab.machine, 'gpu-box');
    store.setActiveMachineTab('gpu-box', tab.id);
    assert.equal(store.getState().activeMachineTabs['gpu-box'], tab.id);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
