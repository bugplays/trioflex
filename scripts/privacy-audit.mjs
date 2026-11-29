#!/usr/bin/env node
/**
 * 公开发布前隐私与硬编码巡检脚本（只读，不修改任何文件）
 * 用法：npm run audit:privacy
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const RULES = [
  { id: 'secret-key', label: '疑似私钥或 API Token', regex: /(sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|BEGIN (RSA |OPENSSH |EC )?PRIVATE KEY)/g, severity: 'high' },
  { id: 'tailscale-ip', label: '疑似硬编码内网 Tailscale IP', regex: /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?!0\.0\b)(?!255\.255\b)\d{1,3}\.\d{1,3}\b/g, severity: 'warn' },
  { id: 'personal-home', label: '硬编码个人家目录路径', regex: /\/Users\/(?!<|\$|username)[a-zA-Z0-9._-]+\//g, severity: 'warn' },
];

const IGNORE_FILES = new Set([
  'scripts/privacy-audit.mjs',
  'tests/v3-parsers.test.mjs',
]);

let files = [];
try {
  files = execFileSync('git', ['ls-files'], { cwd: REPO_DIR, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
} catch {
  console.error('无法列出 git 跟踪文件');
  process.exit(1);
}

const findings = [];
for (const rel of files) {
  if (IGNORE_FILES.has(rel)) continue;
  if (/\.(png|jpg|jpeg|webp|gif|ico|icns|svg)$/i.test(rel)) continue;
  const full = path.join(REPO_DIR, rel);
  let text = '';
  try {
    text = fs.readFileSync(full, 'utf8');
  } catch {
    continue;
  }
  const lines = text.split(/\r?\n/);
  lines.forEach((line, idx) => {
    for (const rule of RULES) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(line)) {
        findings.push({
          severity: rule.severity,
          rule: rule.label,
          file: rel,
          line: idx + 1,
          snippet: line.trim().slice(0, 100),
        });
      }
    }
  });
}

const highs = findings.filter((f) => f.severity === 'high');
const warns = findings.filter((f) => f.severity === 'warn');

console.log(`隐私巡检完成：共扫描 ${files.length} 个跟踪文件，高危 ${highs.length} 处，提示 ${warns.length} 处。`);
for (const f of findings) {
  console.log(`[${f.severity.toUpperCase()}] ${f.file}:${f.line} — ${f.rule}`);
  console.log(`    ${f.snippet}`);
}

if (highs.length > 0) {
  process.exit(2);
}
