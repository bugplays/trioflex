/**
 * 轻量零依赖、安全转义的 Markdown + 代码高亮渲染器
 */

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function highlightCode(code, lang = '') {
  let html = escapeHtml(code);
  const l = String(lang || '').toLowerCase();
  if (!l || l === 'text' || l === 'plain') return html;

  // 字符串与注释先占位，避免互相覆盖
  const tokens = [];
  const stash = (cls, text) => {
    const idx = tokens.length;
    tokens.push(`<span class="tok-${cls}">${text}</span>`);
    return `\u0000TOK${idx}\u0000`;
  };

  // 单行注释 & 块注释
  html = html.replace(/(\/\*[\s\S]*?\*\/|\/\/[^\n]*|(?<![&;])#[^\n]*)/g, (m) => stash('comment', m));
  // 字符串
  html = html.replace(/(&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;|&#39;(?:\\.|[^&]|&(?!#39;))*?&#39;|`[^`]*`)/g, (m) =>
    stash('string', m),
  );
  // 关键字
  html = html.replace(
    /\b(const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|import|export|from|default|class|new|try|catch|finally|throw|true|false|null|undefined|def|elif|pass|with|as|in|not|and|or|struct|enum|func|public|private|static|void)\b/g,
    '<span class="tok-kw">$1</span>',
  );
  // 数字
  html = html.replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="tok-num">$1</span>');

  html = html.replace(/\u0000TOK(\d+)\u0000/g, (_, idx) => tokens[Number(idx)]);
  return html;
}

function buildLocalFileChip(label, rawUrl) {
  const cleanUrl = String(rawUrl || '').replace(/&amp;/g, '&');
  const withoutScheme = cleanUrl.replace(/^file:\/\//i, '');
  const hashIdx = withoutScheme.indexOf('#');
  const rawPath = hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme;
  const hash = hashIdx >= 0 ? withoutScheme.slice(hashIdx + 1) : '';
  const lineMatch = hash.match(/^L(\d+)(?:-L?(\d+))?$/i);
  const linesAttr = lineMatch ? (lineMatch[2] ? `${lineMatch[1]}-${lineMatch[2]}` : lineMatch[1]) : '';
  const isImage = /\.(png|jpe?g|webp|gif|bmp|svg|avif)$/i.test(rawPath);
  const isDir = rawPath.endsWith('/');
  const icon = isImage ? '🖼' : isDir ? '📁' : '📄';
  const kind = isImage ? 'image' : isDir ? 'dir' : 'file';
  const lineBadge = linesAttr ? `<span class="md-file-lines">:${linesAttr}</span>` : '';
  const display = label || rawPath.split('/').filter(Boolean).pop() || rawPath;
  const titlePath = linesAttr ? `${rawPath}#L${linesAttr}` : rawPath;
  return `<button type="button" class="md-file-chip is-${kind}" data-file-path="${escapeHtml(rawPath)}" data-file-kind="${kind}"${linesAttr ? ` data-file-lines="${linesAttr}"` : ''} title="点击预览：${escapeHtml(titlePath)}"><span class="md-file-icon">${icon}</span><span class="md-file-label">${display}</span>${lineBadge}</button>`;
}

function renderInline(text) {
  const codeSlots = [];
  let s = escapeHtml(text);

  // 行内代码占位
  s = s.replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code class="inline-code">${code}</code>`);
    return `\u0001IC${idx}\u0001`;
  });

  // 粗体 / 斜体 / 删除线
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');

  // 本地 file:// 图片或文件链接 -> 折叠为可点击跨机器预览芯片
  s = s.replace(/!?\[([^\]]*)\]\((file:\/\/[^\s)]+)\)/gi, (_, label, url) => buildLocalFileChip(label, url));

  // 安全图片（允许 http/https 或站内 /api/ 路径）
  s = s.replace(
    /!\[([^\]]*)\]\(((?:https?:\/\/|\/api\/)[^\s)]+)\)/g,
    '<img class="md-inline-img" src="$2" alt="$1" />',
  );

  // 安全链接（只允许 http/https）
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');

  s = s.replace(/\u0001IC(\d+)\u0001/g, (_, idx) => codeSlots[Number(idx)]);
  return s;
}

export function renderMarkdown(md) {
  if (!md) return '';
  const blocks = [];
  const text = String(md).replace(/\r\n/g, '\n');

  // 提取围栏代码块
  const fenceRegex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;
  while ((match = fenceRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      blocks.push({ type: 'text', content: text.slice(lastIndex, match.index) });
    }
    blocks.push({ type: 'code', lang: match[1] || '', content: match[2] });
    lastIndex = fenceRegex.lastIndex;
  }
  if (lastIndex < text.length) {
    blocks.push({ type: 'text', content: text.slice(lastIndex) });
  }

  return blocks
    .map((b) => {
      if (b.type === 'code') {
        const lowerLang = String(b.lang || '').toLowerCase();
        const isPromptText = ['text', 'txt', 'plain', 'prompt'].includes(lowerLang);
        const langLabel = isPromptText ? '📋 可转发文本' : escapeHtml(b.lang || 'code');
        const encoded = encodeURIComponent(b.content);
        const cls = isPromptText ? 'code-block is-text-block' : 'code-block';
        const isEnDoc = typeof document !== 'undefined' && document.documentElement?.lang === 'en';
        return `<div class="${cls}"><div class="code-header"><span class="code-lang-label">${langLabel}</span><div class="code-actions"><button type="button" class="copy-code-btn" data-later-code="${encoded}" title="${isEnDoc ? 'Save snippet to Inbox' : '将这段内容存入待处理'}">${isEnDoc ? '+ Inbox' : '＋待处理'}</button><button type="button" class="copy-code-btn" data-forward-code="${encoded}" title="${isEnDoc ? 'Forward snippet to another AI' : '仅将这段内容转发到其他 AI'}">${isEnDoc ? 'Handoff…' : '转发到…'}</button><button type="button" class="copy-code-btn" data-copy-code="${encoded}">${isEnDoc ? 'Copy' : '复制'}</button></div></div><pre><code>${highlightCode(b.content, b.lang)}</code></pre></div>`;
      }
      return renderTextBlocks(b.content);
    })
    .join('');
}

function renderTextBlocks(raw, { allowQuoteActions = true } = {}) {
  const lines = raw.split('\n');
  const html = [];
  let inUl = false;
  let inOl = false;
  let para = [];

  const flushPara = () => {
    if (para.length) {
      html.push(`<p>${para.map(renderInline).join('<br>')}</p>`);
      para = [];
    }
  };
  const closeLists = () => {
    if (inUl) {
      html.push('</ul>');
      inUl = false;
    }
    if (inOl) {
      html.push('</ol>');
      inOl = false;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      flushPara();
      closeLists();
      continue;
    }

    // 标题
    const h = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (h) {
      flushPara();
      closeLists();
      const lvl = h[1].length;
      html.push(`<h${lvl + 1}>${renderInline(h[2])}</h${lvl + 1}>`);
      continue;
    }

    // 分隔线
    if (/^[-*_]{3,}$/.test(trimmed)) {
      flushPara();
      closeLists();
      html.push('<hr>');
      continue;
    }

    // 引用（合并连续多行 > 块，内部支持标题/列表排版；多行或较长引用底部自带 + Inbox / 转发 / 复制按钮）
    if (trimmed === '>' || trimmed.startsWith('> ')) {
      flushPara();
      closeLists();
      const quoteLines = [];
      while (i < lines.length) {
        const curTrim = lines[i].trim();
        if (curTrim === '>') {
          quoteLines.push('');
          i++;
        } else if (curTrim.startsWith('> ')) {
          quoteLines.push(curTrim.slice(2));
          i++;
        } else {
          break;
        }
      }
      i--; // 回退一行交给外层 for 自增
      const innerRaw = quoteLines.join('\n').trim();
      const innerHtml = innerRaw ? renderTextBlocks(innerRaw, { allowQuoteActions: false }) : '';
      const isActionable = allowQuoteActions && (quoteLines.length >= 2 || innerRaw.length >= 40);
      if (isActionable) {
        const encoded = encodeURIComponent(innerRaw);
        const isEnDoc = typeof document !== 'undefined' && document.documentElement?.lang === 'en';
        html.push(
          `<div class="md-quote-card"><blockquote>${innerHtml}</blockquote><div class="md-quote-actions"><button type="button" class="copy-code-btn" data-later-code="${encoded}" title="${isEnDoc ? 'Save quote to Inbox' : '将这段引用存入待处理'}">${isEnDoc ? '+ Inbox' : '＋待处理'}</button><button type="button" class="copy-code-btn" data-forward-code="${encoded}" title="${isEnDoc ? 'Forward quote to another AI' : '将这段引用转发到其他 AI'}">${isEnDoc ? 'Handoff…' : '转发到…'}</button><button type="button" class="copy-code-btn" data-copy-code="${encoded}">${isEnDoc ? 'Copy' : '复制'}</button></div></div>`,
        );
      } else {
        html.push(`<blockquote>${innerHtml}</blockquote>`);
      }
      continue;
    }

    // 简单表格
    if (trimmed.startsWith('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1])) {
      flushPara();
      closeLists();
      const parseCells = (row) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = parseCells(trimmed);
      i++; // 跳过分隔行
      const rows = [];
      while (i + 1 < lines.length && lines[i + 1].trim().startsWith('|')) {
        i++;
        rows.push(parseCells(lines[i]));
      }
      html.push(
        `<div class="table-wrap"><table><thead><tr>${headers.map((c) => `<th>${renderInline(c)}</th>`).join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`,
      );
      continue;
    }

    // 无序列表
    const ul = line.match(/^\s*[-*+]\s+(.+)$/);
    if (ul) {
      flushPara();
      if (inOl) {
        html.push('</ol>');
        inOl = false;
      }
      if (!inUl) {
        html.push('<ul>');
        inUl = true;
      }
      html.push(`<li>${renderInline(ul[1])}</li>`);
      continue;
    }

    // 有序列表
    const ol = line.match(/^\s*\d+\.\s+(.+)$/);
    if (ol) {
      flushPara();
      if (inUl) {
        html.push('</ul>');
        inUl = false;
      }
      if (!inOl) {
        html.push('<ol>');
        inOl = true;
      }
      html.push(`<li>${renderInline(ol[1])}</li>`);
      continue;
    }

    closeLists();
    para.push(line);
  }

  flushPara();
  closeLists();
  return html.join('');
}
