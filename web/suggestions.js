/**
 * 本地零消耗提取 AI 回复中的「下一步建议」
 * 用于输入框灰色幽灵提示（按 Tab 填入）与输入框上方快捷胶囊
 */

function stripCodeBlocks(text) {
  return String(text || '').replace(/```[\s\S]*?```/g, '\n');
}

function cleanSuggestionText(raw) {
  let s = String(raw || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // Markdown link -> label
    .replace(/`([^`]+)`/g, '$1') // inline code
    .replace(/\*\*([^*]+)\*\*/g, '$1') // bold
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^[\s\-*•·—–>]+/, '')
    .replace(/^\d{1,2}\s*[.)、:：]\s*/, '')
    .replace(/^[（(]\d{1,2}[)）]\s*/, '')
    .replace(/^[一二三四五六七八九十]+[、.．]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();

  // 去掉末尾多余标点
  s = s.replace(/[：:；;，,。！!？?]+$/, '').trim();

  // 如果带有「标题：说明」且整句偏长，保留更有动作感的整句或截断
  if (s.length > 56) {
    const colonIdx = s.search(/[：:]/);
    if (colonIdx >= 6 && colonIdx <= 32) {
      s = s.slice(0, colonIdx).trim();
    } else {
      s = `${s.slice(0, 52).trim()}…`;
    }
  }
  return s;
}

function isUsableSuggestion(s) {
  if (!s || s.length < 4) return false;
  if (/^https?:\/\//i.test(s)) return false;
  if (/^(cd |git |npm |pnpm |yarn |curl |ssh |launchctl |sudo )/i.test(s)) return false;
  if (/^[`~[\]{}()\-_=+*/\\|<>.,;:!?0-9\s]+$/.test(s)) return false;
  return true;
}

function normalizeActionToUserPrompt(action, isEnglish = false) {
  let a = cleanSuggestionText(action);
  if (!a) return '';
  if (isEnglish) {
    a = a.replace(/^(to\s+)/i, '').trim();
    if (!a) return '';
    return /^please\b/i.test(a) ? a : `Please ${a}`;
  }
  a = a
    .replace(/^(顺手|直接|马上|接着|继续|先)?(帮你|为你|替你|给你)/, '')
    .replace(/^(帮你|为你|替你|给你)/, '')
    .replace(/(吗|么|吧|好吗|可以吗|行吗)$/, '')
    .trim();
  if (!a || a.length < 3) return '';
  if (/^(帮我|请|继续|直接|好的)/.test(a)) return a;
  return `帮我${a}`;
}

const SECTION_HEADING_RE =
  /^(?:#{1,4}\s*)?(?:下一步(?:建议|计划|可以|操作)?|后续(?:建议|步骤|可做|可选|可以)?|接下来(?:可以|建议|你可以)?|推荐(?:下一步|操作)|可选(?:下一步|方案|操作)|建议(?:下一步|操作)?|next\s+steps?|follow[- ]?up(?:\s+suggestions?)?|suggested\s+next\s+steps?|what(?:'s| is)\s+next)\s*[：:？?]?$/i;

const LIST_ITEM_RE = /^\s*(?:[-*•·]|(?:\d{1,2}[.)、])|(?:[（(]\d{1,2}[)）])|(?:[一二三四五六七八九十]+[、.．]))\s+(.+)$/;

function extractFromNextStepsSection(cleanText, max) {
  const lines = cleanText.split(/\r?\n/);
  // 从后往前找最近的「下一步 / 建议」小节，优先取回复末尾的建议
  let sectionIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim().replace(/^\*\*|\*\*$/g, '').trim();
    if (!t) continue;
    if (SECTION_HEADING_RE.test(t) || /(?:接下来|下一步|后续)(?:可以|建议|你可以|还能|不妨)[^。\n]{0,16}[：:]$/.test(t)) {
      sectionIdx = i;
      break;
    }
  }
  if (sectionIdx < 0) return [];

  const results = [];
  let nonListCount = 0;
  for (let i = sectionIdx + 1; i < lines.length && results.length < max; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (results.length > 0) nonListCount++;
      if (nonListCount >= 2) break;
      continue;
    }
    // 遇到新标题则停止
    if (/^#{1,4}\s+/.test(trimmed)) break;
    const m = rawLine.match(LIST_ITEM_RE);
    if (m) {
      const cleaned = cleanSuggestionText(m[1]);
      if (isUsableSuggestion(cleaned)) {
        results.push(cleaned);
        nonListCount = 0;
      }
    } else if (results.length > 0) {
      break;
    }
  }
  return results;
}

function extractFromClosingOffers(cleanText, max) {
  const tail = cleanText.slice(-700).trim();
  if (!tail) return [];
  const results = [];

  // 中文提议句
  const zhPatterns = [
    /(?:如果(?:你|您)(?:愿意|需要|想)[^，,。！？\n]{0,12}[，,]?\s*)?(?:需要我|要(?:不要|么)我|是否需要我|要不要|我可以(?:顺手|继续|直接|马上)?|我能(?:顺手|继续|直接)?)([^。！？\n]{4,58}?)(?:吗|么|好吗|可以吗)?(?:[？?！!。]|$)/g,
  ];
  for (const re of zhPatterns) {
    let m;
    while ((m = re.exec(tail)) !== null) {
      const candidate = normalizeActionToUserPrompt(m[1], false);
      if (isUsableSuggestion(candidate)) {
        results.push(candidate);
      }
    }
  }

  // 英文提议句
  const enRe =
    /(?:would you like me to|do you want me to|shall i|should i|want me to|let me know if you(?:'d| would)? like me to)\s+([^.!?\n]{4,72})(?:[.!?]|$)/gi;
  let em;
  while ((em = enRe.exec(tail)) !== null) {
    const candidate = normalizeActionToUserPrompt(em[1], true);
    if (isUsableSuggestion(candidate)) {
      results.push(candidate);
    }
  }

  // 优先保留靠近结尾的提议
  return results.slice(-max);
}

function extractErrorFallback(cleanText) {
  const tail = cleanText.slice(-500);
  const hasUnresolvedErr =
    /(?:报错|出错|执行失败|构建失败|测试失败|failed|error:|exception|traceback)/i.test(tail) &&
    !/(?:已修复|已解决|全部通过|已恢复|fixed|resolved|all tests pass)/i.test(tail);
  if (hasUnresolvedErr) {
    return ['帮我定位原因并修复'];
  }
  return [];
}

export function extractNextStepSuggestions(text, { max = 3 } = {}) {
  const clean = stripCodeBlocks(text).trim();
  if (!clean || clean.length < 8) return [];

  const seen = new Set();
  const out = [];
  const pushUnique = (item) => {
    const key = item.toLowerCase();
    if (!item || seen.has(key) || out.length >= max) return;
    seen.add(key);
    out.push(item);
  };

  for (const s of extractFromNextStepsSection(clean, max)) {
    pushUnique(s);
  }
  if (out.length < max) {
    for (const s of extractFromClosingOffers(clean, max)) {
      pushUnique(s);
    }
  }
  if (out.length === 0) {
    for (const s of extractErrorFallback(clean)) {
      pushUnique(s);
    }
  }
  return out.slice(0, max);
}
