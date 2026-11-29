import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isLocalMachine,
  isValidMachineId,
  resolveMachineTarget,
  runShellOnMachine,
  shellQuote,
  validateSshHost,
} from './env.mjs';

const MAX_RAW_BYTES = 15 * 1024 * 1024; // 15MB
const MAX_TEXT_BYTES = 512 * 1024; // 512KB
const MAX_DIR_ENTRIES = 300;

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.ico', '.avif']);
const PDF_EXTS = new Set(['.pdf']);
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.log', '.xml', '.yaml', '.yml', '.toml', '.ini', '.conf',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte', '.html', '.htm', '.css', '.scss', '.less',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.php',
  '.sh', '.zsh', '.bash', '.fish', '.sql', '.graphql', '.dockerfile', '.makefile', '.gitignore', '.editorconfig',
]);

const MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.pdf': 'application/pdf',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

const BLOCKED_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  'Keychains',
  '.trioflex-data',
  '.trio-v3-data',
]);
const BLOCKED_FILE_RE =
  /^(?:\.env(?:\..+)?|\.netrc|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|id_ecdsa(?:\.pub)?|credentials(?:\.json)?|secrets?\.json|auth\.json|.*\.pem|.*\.key|.*\.p12|.*\.pfx)$/i;

export function getMimeTypeForPath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_MAP[ext] || (TEXT_EXTS.has(ext) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
}

export function classifyFileKind(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const base = path.basename(String(filePath || '')).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (TEXT_EXTS.has(ext) || ['dockerfile', 'makefile', 'readme', 'license', 'procfile'].includes(base)) {
    return 'text';
  }
  return 'binary';
}

/**
 * 校验并规范化待读取的文件路径，强制执行白名单目录 + 敏感文件黑名单
 */
export function validateSafeFilePath(rawPath, { dataDir } = {}) {
  let s = String(rawPath || '').trim();
  if (!s) throw new Error('文件路径不能为空');
  if (s.includes('\0')) throw new Error('非法文件路径');

  // 去掉 file:// 前缀与行号锚点
  s = s.replace(/^file:\/\//i, '');
  s = s.replace(/#.*$/, '');
  try {
    s = decodeURIComponent(s);
  } catch {
    // 保留原字符串
  }

  if (s.startsWith('~/')) {
    s = path.posix.join(os.homedir(), s.slice(2));
  }
  if (!s.startsWith('/')) {
    throw new Error('仅支持绝对路径');
  }

  const normalized = path.posix.normalize(s);
  if (normalized === '/' || normalized.split('/').includes('..')) {
    throw new Error('路径不合法');
  }

  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    if (BLOCKED_DIR_SEGMENTS.has(seg)) {
      throw new Error('出于安全限制，禁止读取敏感目录');
    }
  }
  const base = segments[segments.length - 1] || '';
  if (BLOCKED_FILE_RE.test(base)) {
    throw new Error('出于安全限制，禁止读取密钥或凭证文件');
  }

  // 允许的固定白名单根路径（不信任可被配置接口动态改写的任意路径）
  const allowedPrefixes = [
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
  ];

  const homeProjectsRe = /^\/(?:Users|home)\/[^/]+\/(?:Projects|Desktop|Downloads|Documents|\.gemini\/antigravity-cli\/brain|\.claude\/projects)(?:\/|$)/;
  const inPrefix = allowedPrefixes.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix.replace(/\/+$/, '')}/`),
  );

  if (!inPrefix && !homeProjectsRe.test(normalized)) {
    throw new Error('该路径不在允许预览的目录范围内（仅支持项目目录、临时目录与产物目录）');
  }

  return normalized;
}

function resolveAndValidateLocalRealPath(safePath) {
  let realPath;
  try {
    realPath = fs.realpathSync(safePath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      const e = new Error('文件或目录不存在');
      e.statusCode = 404;
      throw e;
    }
    throw err;
  }
  // 二次校验符号链接解析后的真实路径，防止 symlink 越界读取敏感文件
  validateSafeFilePath(realPath);
  return realPath;
}

function inspectLocalPath(safePath) {
  const realPath = resolveAndValidateLocalRealPath(safePath);
  const stat = fs.statSync(realPath);

  const name = path.posix.basename(safePath);
  if (stat.isDirectory()) {
    const rawEntries = fs.readdirSync(realPath, { withFileTypes: true });
    const entries = rawEntries
      .map((ent) => {
        const full = path.posix.join(realPath, ent.name);
        let size = null;
        try {
          if (!ent.isDirectory()) size = fs.statSync(full).size;
        } catch {}
        return {
          name: ent.name,
          path: full,
          isDir: ent.isDirectory(),
          kind: ent.isDirectory() ? 'dir' : classifyFileKind(full),
          size,
        };
      })
      .sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    return {
      kind: 'dir',
      path: realPath,
      name,
      parentPath: path.posix.dirname(realPath),
      total: entries.length,
      truncated: entries.length > MAX_DIR_ENTRIES,
      entries: entries.slice(0, MAX_DIR_ENTRIES),
    };
  }

  let kind = classifyFileKind(realPath);
  const mimeType = getMimeTypeForPath(realPath);
  if (kind === 'image' || kind === 'pdf') {
    return { kind, path: realPath, name, size: stat.size, mimeType };
  }

  // 直接打开校验后的 realPath，避免校验与打开之间符号链接变化
  const readLen = Math.min(stat.size, MAX_TEXT_BYTES);
  const fd = fs.openSync(realPath, 'r');
  const buf = Buffer.alloc(readLen);
  try {
    fs.readSync(fd, buf, 0, readLen, 0);
  } finally {
    fs.closeSync(fd);
  }

  if (kind === 'binary') {
    const hasNull = buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
    if (!hasNull) kind = 'text';
  }

  if (kind === 'text') {
    return {
      kind: 'text',
      path: safePath,
      name,
      size: stat.size,
      mimeType: 'text/plain; charset=utf-8',
      truncated: stat.size > MAX_TEXT_BYTES,
      content: buf.toString('utf8'),
    };
  }

  return { kind: 'binary', path: safePath, name, size: stat.size, mimeType };
}

async function inspectRemotePath(machine, safePath, { dataDir } = {}) {
  const pyScript = `
import json, os, re, sys
p = sys.argv[1]
if not os.path.exists(p):
    print(json.dumps({"error": "文件或目录不存在", "statusCode": 404}))
    sys.exit(0)
real = os.path.realpath(p)
segs = [s for s in real.split("/") if s]
blocked_dirs = {".ssh", ".aws", ".gnupg", ".kube", "Keychains", ".trioflex-data", ".trio-v3-data"}
if any(s in blocked_dirs for s in segs):
    print(json.dumps({"error": "出于安全限制，禁止读取敏感目录", "statusCode": 403}))
    sys.exit(0)
base = segs[-1] if segs else ""
if re.match(r"^(?:\\.env(?:\\..+)?|\\.netrc|id_rsa(?:\\.pub)?|id_ed25519(?:\\.pub)?|id_ecdsa(?:\\.pub)?|credentials(?:\\.json)?|secrets?\\.json|auth\\.json|.*\\.pem|.*\\.key|.*\\.p12|.*\\.pfx)$", base, re.I):
    print(json.dumps({"error": "出于安全限制，禁止读取密钥或凭证文件", "statusCode": 403}))
    sys.exit(0)
allowed = ("/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/")
home_ok = re.match(r"^/(?:Users|home)/[^/]+/(?:Projects|Desktop|Downloads|Documents|\\.gemini/antigravity-cli/brain|\\.claude/projects)(?:/|$)", real)
if not (real.startswith(allowed) or real in ("/tmp", "/private/tmp") or home_ok):
    print(json.dumps({"error": "该路径不在允许预览的目录范围内", "statusCode": 403}))
    sys.exit(0)
st = os.stat(real)
name = os.path.basename(real)
if os.path.isdir(real):
    items = []
    for ent in os.scandir(real):
        try:
            is_dir = ent.is_dir()
            sz = None if is_dir else ent.stat().st_size
        except Exception:
            is_dir = False
            sz = None
        items.append({"name": ent.name, "path": os.path.join(real, ent.name), "isDir": is_dir, "size": sz})
    items.sort(key=lambda x: (0 if x["isDir"] else 1, x["name"].lower()))
    print(json.dumps({
        "kind": "dir",
        "path": real,
        "realPath": real,
        "name": name,
        "parentPath": os.path.dirname(real),
        "total": len(items),
        "truncated": len(items) > 300,
        "entries": items[:300]
    }))
    sys.exit(0)
max_text = 524288
with open(real, "rb") as f:
    raw = f.read(max_text)
has_null = b"\\x00" in raw[:4096]
print(json.dumps({
    "kind": "file",
    "path": real,
    "realPath": real,
    "name": name,
    "size": st.st_size,
    "truncated": st.st_size > max_text,
    "isBinary": has_null,
    "content": None if has_null else raw.decode("utf-8", errors="replace")
}))
`.trim();

  const cmd = `python3 -c ${shellQuote(pyScript)} ${shellQuote(safePath)}`;
  const res = await runShellOnMachine(machine, cmd, { timeoutMs: 12_000, dataDir });
  if (res.code !== 0) {
    throw new Error(`读取远程机器 ${machine} 文件失败: ${res.stderr.trim() || 'SSH 执行错误'}`);
  }
  const parsed = JSON.parse(res.stdout.trim() || '{}');
  if (parsed.error) {
    const e = new Error(parsed.error);
    e.statusCode = parsed.statusCode || 400;
    throw e;
  }
  // 二次校验远端解析 symlink 后的真实路径
  if (parsed.realPath) {
    validateSafeFilePath(parsed.realPath);
  }
  if (parsed.kind === 'dir') {
    parsed.entries = (parsed.entries || []).map((e) => ({
      ...e,
      kind: e.isDir ? 'dir' : classifyFileKind(e.path),
    }));
    return parsed;
  }

  let kind = classifyFileKind(safePath);
  const mimeType = getMimeTypeForPath(safePath);
  if (kind === 'image' || kind === 'pdf') {
    return { kind, path: safePath, name: parsed.name, size: parsed.size, mimeType };
  }
  if (kind === 'binary' && !parsed.isBinary) {
    kind = 'text';
  }
  if (kind === 'text') {
    return {
      kind: 'text',
      path: safePath,
      name: parsed.name,
      size: parsed.size,
      mimeType: 'text/plain; charset=utf-8',
      truncated: Boolean(parsed.truncated),
      content: parsed.content || '',
    };
  }
  return { kind: 'binary', path: safePath, name: parsed.name, size: parsed.size, mimeType };
}

export async function inspectMachinePath({ machine, filePath, dataDir } = {}) {
  if (!isValidMachineId(machine, { dataDir })) {
    const e = new Error(`无效机器: ${machine}`);
    e.statusCode = 400;
    throw e;
  }
  const safePath = validateSafeFilePath(filePath, { dataDir });
  if (isLocalMachine(machine)) {
    return { machine, ...inspectLocalPath(safePath) };
  }
  const data = await inspectRemotePath(machine, safePath, { dataDir });
  return { machine, ...data };
}

function readRemoteFileBuffer(machine, safePath, { dataDir } = {}) {
  const target = resolveMachineTarget(machine, { dataDir });
  const sshHost = validateSshHost(target?.sshHost || machine);
  // 远端先解析 realpath 并校验边界与敏感目录，再输出字节，防 symlink 越界
  const pyRead = `
import os, re, sys
p = sys.argv[1]
if not os.path.exists(p):
    sys.stderr.write("No such file")
    sys.exit(2)
real = os.path.realpath(p)
if os.path.isdir(real):
    sys.stderr.write("Is a directory")
    sys.exit(3)
segs = [s for s in real.split("/") if s]
blocked_dirs = {".ssh", ".aws", ".gnupg", ".kube", "Keychains", ".trioflex-data", ".trio-v3-data"}
if any(s in blocked_dirs for s in segs):
    sys.stderr.write("Blocked path")
    sys.exit(4)
base = segs[-1] if segs else ""
if re.match(r"^(?:\\.env(?:\\..+)?|\\.netrc|id_rsa(?:\\.pub)?|id_ed25519(?:\\.pub)?|id_ecdsa(?:\\.pub)?|credentials(?:\\.json)?|secrets?\\.json|auth\\.json|.*\\.pem|.*\\.key|.*\\.p12|.*\\.pfx)$", base, re.I):
    sys.stderr.write("Blocked file")
    sys.exit(4)
allowed = ("/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/")
home_ok = re.match(r"^/(?:Users|home)/[^/]+/(?:Projects|Desktop|Downloads|Documents|\\.gemini/antigravity-cli/brain|\\.claude/projects)(?:/|$)", real)
if not (real.startswith(allowed) or home_ok):
    sys.stderr.write("Out of allowed scope")
    sys.exit(4)
with open(real, "rb") as f:
    while True:
        chunk = f.read(65536)
        if not chunk:
            break
        sys.stdout.buffer.write(chunk)
`.trim();
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ssh',
      [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=8',
        '-o', 'ServerAliveInterval=15',
        '--',
        sshHost,
        `python3 -c ${shellQuote(pyRead)} ${shellQuote(safePath)}`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const chunks = [];
    let total = 0;
    let errText = '';
    let settled = false;
    const done = (err, buf) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(buf);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
      done(new Error('读取远程文件超时'));
    }, 20_000);

    child.stdout.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_RAW_BYTES) {
        try {
          child.kill('SIGTERM');
        } catch {}
        done(new Error('文件超过 15MB 预览限制'));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (d) => {
      errText += d.toString('utf8');
    });
    child.on('error', (err) => done(err));
    child.on('close', (code) => {
      if (code !== 0) {
        const e = new Error(errText.trim() || `远程读取文件失败 (code ${code})`);
        e.statusCode = /No such file/i.test(errText) ? 404 : 500;
        done(e);
      } else {
        done(null, Buffer.concat(chunks));
      }
    });
  });
}

export async function readMachineFileRaw({ machine, filePath, dataDir } = {}) {
  if (!isValidMachineId(machine, { dataDir })) {
    const e = new Error(`无效机器: ${machine}`);
    e.statusCode = 400;
    throw e;
  }
  const safePath = validateSafeFilePath(filePath, { dataDir });
  const name = path.posix.basename(safePath);
  const mimeType = getMimeTypeForPath(safePath);

  if (isLocalMachine(machine)) {
    const realPath = resolveAndValidateLocalRealPath(safePath);
    const stat = fs.statSync(realPath);
    if (stat.isDirectory()) {
      const e = new Error('不能直接下载目录');
      e.statusCode = 400;
      throw e;
    }
    if (stat.size > MAX_RAW_BYTES) {
      const e = new Error('文件超过 15MB 预览限制');
      e.statusCode = 413;
      throw e;
    }
    return {
      name,
      mimeType,
      buffer: fs.readFileSync(realPath),
    };
  }

  const buffer = await readRemoteFileBuffer(machine, safePath, { dataDir });
  return { name, mimeType, buffer };
}
