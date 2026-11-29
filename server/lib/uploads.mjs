import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isLocalMachine, isValidMachineId, runShellOnMachine, shellQuote } from './env.mjs';

const UPLOAD_DIR = '/tmp/trio-uploads';
const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const MAX_BYTES = 15 * 1024 * 1024; // 15MB

export function isImageAttachment(mimeType = '', filename = '') {
  const mime = String(mimeType).toLowerCase();
  // SVG 可内嵌脚本，不作为安全内联图片处理
  if (mime === 'image/svg+xml' || /\.svg$/i.test(String(filename))) return false;
  if (mime.startsWith('image/')) return true;
  return /\.(png|jpe?g|webp|gif|bmp|heic)$/i.test(String(filename));
}

function resolveSafeExt(mimeType, filename) {
  const fromMime = MIME_TO_EXT[String(mimeType || '').toLowerCase()];
  if (fromMime) return fromMime;
  const rawExt = path.extname(String(filename || '')).toLowerCase();
  if (/^\.[a-z0-9]{1,12}$/.test(rawExt)) return rawExt;
  return '.bin';
}

/**
 * 将前端上传的 base64 图片或任意文件落盘到目标机器（本机直接写，远端经 ssh 管道写）
 * 同时在本机保留一份预览副本供前端显示缩略图或下载。
 */
export async function saveUploadedImage({
  machine,
  filename = 'attachment.bin',
  mimeType = 'application/octet-stream',
  base64,
}) {
  if (!isValidMachineId(machine)) {
    throw new Error(`Invalid machine: ${machine}`);
  }
  const isImage = isImageAttachment(mimeType, filename);
  const ext = resolveSafeExt(mimeType, filename);
  const cleanB64 = String(base64 || '').replace(/^data:[^;]+;base64,/, '');
  const buf = Buffer.from(cleanB64, 'base64');
  if (!buf.length) throw new Error('附件内容为空');
  if (buf.length > MAX_BYTES) throw new Error('附件超过 15MB 限制');

  const prefix = isImage ? 'img' : 'att';
  const id = `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const safeName = `${id}${ext}`;
  const localPath = path.join(UPLOAD_DIR, safeName);
  fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(localPath, buf, { mode: 0o600 });

  let targetPath = localPath;
  if (!isLocalMachine(machine)) {
    targetPath = `${UPLOAD_DIR}/${safeName}`;
    const res = await runShellOnMachine(
      machine,
      `mkdir -p ${shellQuote(UPLOAD_DIR)} && cat > ${shellQuote(targetPath)}`,
      { timeoutMs: 20_000, input: buf },
    );
    if (res.code !== 0) {
      throw new Error(`同步附件到 ${machine} 失败: ${res.stderr}`);
    }
  }

  return {
    id,
    filename: safeName,
    originalName: filename,
    mimeType,
    isImage,
    size: buf.length,
    machine,
    targetPath,
    previewUrl: `/api/uploads/${encodeURIComponent(safeName)}`,
  };
}

export function resolveLocalUploadPath(filename) {
  const safe = path.basename(String(filename || ''));
  if (!safe || safe !== filename || /^(?!(?:img|att)_[0-9a-zA-Z_.-]+$)/.test(safe)) {
    return null;
  }
  const full = path.join(UPLOAD_DIR, safe);
  return fs.existsSync(full) ? full : null;
}

/**
 * 校验客户端发消息时提交的附件列表：
 * 绝不盲信客户端传来的 targetPath，强制由服务端按已上传文件名重新解析到 UPLOAD_DIR。
 */
export function sanitizeUploadedAttachments(attachments = []) {
  if (!Array.isArray(attachments) || !attachments.length) return [];
  const valid = [];
  for (const att of attachments) {
    if (!att || typeof att !== 'object') continue;
    const rawName = String(att.filename || '').trim();
    const localPath = resolveLocalUploadPath(rawName);
    if (!localPath) continue;
    const safeName = path.basename(localPath);
    const mimeType = String(att.mimeType || 'application/octet-stream');
    valid.push({
      id: String(att.id || safeName.replace(/\.[^.]+$/, '')),
      filename: safeName,
      originalName: String(att.originalName || safeName),
      mimeType,
      isImage: isImageAttachment(mimeType, safeName),
      previewUrl: `/api/uploads/${encodeURIComponent(safeName)}`,
      targetPath: `${UPLOAD_DIR}/${safeName}`,
    });
  }
  return valid;
}
