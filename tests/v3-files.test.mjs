import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { saveUserConfig } from '../server/lib/config.mjs';
import { detectLocalMachine } from '../server/lib/env.mjs';
import { inspectMachinePath, readMachineFileRaw, validateSafeFilePath } from '../server/lib/files.mjs';
import { sanitizeUploadedAttachments, saveUploadedImage } from '../server/lib/uploads.mjs';
import { renderMarkdown } from '../web/markdown.js';

test('validateSafeFilePath 放行白名单目录并拦截敏感文件与越界路径', () => {
  assert.equal(
    validateSafeFilePath('file:///tmp/demo/preview.png#L10-L20'),
    '/tmp/demo/preview.png',
  );
  const sshKeyPath = path.join(os.homedir(), '.ssh', 'id_rsa');
  assert.throws(() => validateSafeFilePath(sshKeyPath), /安全限制/);
  assert.throws(() => validateSafeFilePath('/tmp/demo/.env.local'), /安全限制/);
  assert.throws(() => validateSafeFilePath('/etc/passwd'), /允许预览/);
});

test('inspectMachinePath 与 readMachineFileRaw 支持本机目录列表与文本/二进制读取', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-files-test-'));
  const txtPath = path.join(dir, 'hello.ts');
  const subDir = path.join(dir, 'sub');
  fs.mkdirSync(subDir);
  fs.writeFileSync(txtPath, 'const a = 1;\nconst b = 2;\n', 'utf8');

  const localMachine = detectLocalMachine();
  const dirInfo = await inspectMachinePath({ machine: localMachine, filePath: dir });
  assert.equal(dirInfo.kind, 'dir');
  assert.equal(dirInfo.entries[0].name, 'sub');
  assert.equal(dirInfo.entries[0].isDir, true);
  assert.equal(dirInfo.entries[1].name, 'hello.ts');

  const fileInfo = await inspectMachinePath({ machine: localMachine, filePath: txtPath });
  assert.equal(fileInfo.kind, 'text');
  assert.match(fileInfo.content, /const a = 1/);

  const raw = await readMachineFileRaw({ machine: localMachine, filePath: txtPath });
  assert.equal(raw.name, 'hello.ts');
  assert.match(raw.buffer.toString('utf8'), /const b = 2/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('renderMarkdown 将 file:// 链接折叠为可点击文件/图片芯片并保留行号', () => {
  const sampleTsx = path.join('/tmp', 'app', 'src', 'inbox.tsx');
  const html = renderMarkdown(
    `同步了 [inbox.tsx](file://${sampleTsx}#L12-L28) 和 ![预览图](file:///tmp/shot.png)`,
  );
  assert.match(html, /class="md-file-chip is-file"/);
  assert.match(html, /data-file-path="\/tmp\/app\/src\/inbox\.tsx"/);
  assert.match(html, /data-file-lines="12-28"/);
  assert.match(html, /class="md-file-chip is-image"/);
  assert.doesNotMatch(html, /file:\/\/\/tmp/);
});

test('sanitizeUploadedAttachments 拒绝伪造路径并将 SVG 降级为非内联图片', async () => {
  const m = detectLocalMachine();
  const savedSvg = await saveUploadedImage({
    machine: m,
    filename: 'xss.svg',
    mimeType: 'image/svg+xml',
    base64: Buffer.from('<svg></svg>').toString('base64'),
  });
  assert.equal(savedSvg.isImage, false);

  const sanitized = sanitizeUploadedAttachments([
    { id: 'fake', filename: '../../etc/passwd', targetPath: '/etc/passwd' },
    { ...savedSvg, targetPath: '/etc/shadow' },
  ]);
  assert.equal(sanitized.length, 1);
  assert.equal(sanitized[0].targetPath, `/tmp/trio-uploads/${savedSvg.filename}`);
  assert.equal(sanitized[0].isImage, false);
});

test('符号链接越界与配置中恶意 SSH 主机名均被拦截', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-sec-test-'));
  const linkPath = path.join(tmpDir, 'escape.txt');
  fs.symlinkSync('/etc/hosts', linkPath);

  const localMachine = detectLocalMachine();
  await assert.rejects(
    () => inspectMachinePath({ machine: localMachine, filePath: linkPath }),
    /允许预览/,
  );
  await assert.rejects(
    () => readMachineFileRaw({ machine: localMachine, filePath: linkPath }),
    /允许预览/,
  );
  assert.throws(
    () => validateSafeFilePath(path.join(os.homedir(), '.trioflex-data', 'config.json')),
    /安全限制/,
  );

  const cfg = saveUserConfig(
    {
      machines: [
        { id: 'bad', name: 'Bad', type: 'ssh', sshHost: '-oProxyCommand=id' },
        { id: 'good', name: 'Good', type: 'ssh', sshHost: 'ubuntu@dev-box.example' },
      ],
    },
    { dataDir: tmpDir },
  );
  assert.equal(cfg.machines.some((m) => m.id === 'bad'), false);
  assert.equal(cfg.machines.some((m) => m.id === 'good'), true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
