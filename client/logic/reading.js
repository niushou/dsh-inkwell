/**
 * 成书阅读/已完成章节/导出面板的纯逻辑（无 React、无 DOM 顶层依赖，可在 Node 直接单测）。
 * 阅读速记：进度按滚动比例计算；正文解析只产出结构化 token，由 React 渲染，绝不拼 HTML。
 */

export const READING_FINISHED_RATIO = 0.98;
export const READING_PREFS_DEFAULT = Object.freeze({
  fontSize: 18,
  lineHeight: 1.9,
  fontFamily: 'serif',
  theme: 'light',
  width: 'standard',
});

export const READING_FONT_FAMILIES = Object.freeze([
  { id: 'serif', label: '默认（宋体）' },
  { id: 'sans', label: '黑体' },
  { id: 'kai', label: '楷体' },
]);

export const READING_THEMES = Object.freeze([
  { id: 'light', label: '浅色' },
  { id: 'sepia', label: '护眼' },
  { id: 'dark', label: '深色' },
]);

export const READING_WIDTHS = Object.freeze([
  { id: 'narrow', label: '窄' },
  { id: 'standard', label: '适中' },
  { id: 'wide', label: '宽' },
]);

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

export function computeReadingRatio(scrollTop, scrollHeight, clientHeight) {
  const top = Number(scrollTop);
  const height = Number(scrollHeight);
  const client = Number(clientHeight);
  if (!Number.isFinite(height) || !Number.isFinite(client)) return 0;
  const maxScroll = height - client;
  if (maxScroll <= 0) return 1;
  if (!Number.isFinite(top)) return 0;
  return clamp(top / maxScroll, 0, 1);
}

export function readingProgressOf(ratio) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return 0;
  const r = clamp(ratio, 0, 1);
  if (r >= READING_FINISHED_RATIO) return 100;
  return Math.round(r * 100);
}

export function statusTextOf(item) {
  const status = typeof item === 'string'
    ? item
    : (item && (item.readingStatus || item.status)) || 'unread';
  if (status === 'finished') return '已读完';
  if (status === 'reading') return '阅读中';
  return '未读';
}

export function sortReadingItems(items) {
  const list = Array.isArray(items) ? [...items] : [];
  return list.sort((a, b) => {
    const ca = Number(a && a.chapter) || 0;
    const cb = Number(b && b.chapter) || 0;
    if (ca !== cb) return ca - cb;
    const ka = a && a.kind === 'effective' ? 0 : 1;
    const kb = b && b.kind === 'effective' ? 0 : 1;
    if (ka !== kb) return ka - kb;
    if (ka === 1) {
      const ta = String((a && a.updatedAt) || '');
      const tb = String((b && b.updatedAt) || '');
      const byTime = tb.localeCompare(ta);
      if (byTime !== 0) return byTime;
      return String((a && a.candidateId) || '').localeCompare(String((b && b.candidateId) || ''));
    }
    return String((a && a.key) || '').localeCompare(String((b && b.key) || ''));
  });
}

export function resolveAdjacentKey(orderedKeys, currentKey, direction) {
  const keys = Array.isArray(orderedKeys) ? orderedKeys : [];
  const idx = keys.indexOf(currentKey);
  if (idx < 0) return null;
  const delta = (direction === 'prev' || direction === -1) ? -1 : 1;
  const next = idx + delta;
  return next >= 0 && next < keys.length ? keys[next] : null;
}

export function pickInitialReadingKey(items, preferredKey, lastKey) {
  const list = Array.isArray(items) ? items : [];
  const keys = new Set(list.map((it) => it && it.key).filter(Boolean));
  if (preferredKey && keys.has(preferredKey)) return preferredKey;
  if (lastKey && keys.has(lastKey)) return lastKey;
  const firstEffective = list.find((it) => it && it.kind === 'effective');
  if (firstEffective && keys.has(firstEffective.key)) return firstEffective.key;
  const first = list.find((it) => it && it.key);
  return first ? first.key : null;
}

export function filterReadingItems(items, filters = {}) {
  const list = Array.isArray(items) ? items : [];
  const query = typeof filters.query === 'string' ? filters.query.trim().toLowerCase() : '';
  const statusFilter = filters.statusFilter || 'all';
  const kindFilter = filters.kind || null;
  return list.filter((it) => {
    if (!it) return false;
    if (kindFilter && it.kind !== kindFilter) return false;
    if (statusFilter === 'effective' && it.kind !== 'effective') return false;
    if (statusFilter === 'pending' && it.kind !== 'candidate') return false;
    if (!query) return true;
    const haystack = [
      it.key, it.title, it.candidateId, it.chapter,
      it.chapter !== undefined ? `第${it.chapter}章` : '',
      it.statusLabel,
    ].filter(Boolean).join(' ').toLowerCase();
    return haystack.includes(query);
  });
}

export function summarizeReading(items) {
  const list = Array.isArray(items) ? items : [];
  let effective = 0;
  let pending = 0;
  let finishedEffective = 0;
  let readingCount = 0;
  for (const it of list) {
    if (!it) continue;
    if (it.kind === 'effective') {
      effective += 1;
      if (it.readingStatus === 'finished') finishedEffective += 1;
    } else if (it.kind === 'candidate') {
      pending += 1;
    }
    if (it.readingStatus === 'reading') readingCount += 1;
  }
  return { effective, pending, finishedEffective, readingCount };
}

// ---------------------------------------------------------------------------
// 安全 Markdown 解析：只产出 token，不生成 HTML 字符串。

function pushText(tokens, text) {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last && last.type === 'text') last.text += text;
  else tokens.push({ type: 'text', text });
}

/** 行内 token：text / strong / em / code；未闭合标记或无空白边界的星号按文本保留。 */
export function parseInlineMarkdown(text) {
  const input = String(text == null ? '' : text);
  if (!input) return [];
  const tokens = [];
  let buf = '';
  const flush = () => { if (buf) { pushText(tokens, buf); buf = ''; } };
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '`') {
      const end = input.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        tokens.push({ type: 'code', text: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (ch === '*') {
      const isDouble = input[i + 1] === '*';
      if (isDouble) {
        const end = input.indexOf('**', i + 2);
        if (end > i + 2 && !/\s/.test(input[i + 2]) && !/\s/.test(input[end - 1])) {
          flush();
          tokens.push({ type: 'strong', text: input.slice(i + 2, end) });
          i = end + 2;
          continue;
        }
      } else if (input[i + 1] !== '*') {
        const end = input.indexOf('*', i + 1);
        if (end > i + 1 && input[end + 1] !== '*' && !/\s/.test(input[i + 1]) && !/\s/.test(input[end - 1])) {
          flush();
          tokens.push({ type: 'em', text: input.slice(i + 1, end) });
          i = end + 1;
          continue;
        }
      }
    }
    buf += ch;
    i += 1;
  }
  flush();
  return tokens;
}

const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;
const FENCE_RE = /^\s{0,3}(```+)\s*([^\s`]*)?\s*$/;
const FENCE_END_RE = /^\s{0,3}```+\s*$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const UL_RE = /^\s{0,3}[-*+]\s+(.*)$/;
const OL_RE = /^\s{0,3}(\d+)[.)]\s+(.*)$/;

function isBlockStart(line) {
  return HR_RE.test(line) || HEADING_RE.test(line) || FENCE_RE.test(line)
    || QUOTE_RE.test(line) || UL_RE.test(line) || OL_RE.test(line);
}

/** 解析正文为块结构：fencedCode / heading / hr / blockquote / list / paragraph。 */
export function parseMarkdownBlocks(markdown) {
  const raw = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n');
  if (!raw) return [];
  const lines = raw.split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !FENCE_END_RE.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'fencedCode', lang: fence[2] || '', text: codeLines.join('\n') });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const text = heading[2].replace(/\s+#+\s*$/, '').trim();
      blocks.push({
        type: 'heading',
        level: heading[1].length,
        text,
        inline: parseInlineMarkdown(text),
      });
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const quoteLines = [];
      while (i < lines.length) {
        const m = QUOTE_RE.exec(lines[i]);
        if (!m) break;
        quoteLines.push(m[1]);
        i += 1;
      }
      const text = quoteLines.join('\n');
      blocks.push({ type: 'blockquote', text, inline: parseInlineMarkdown(text) });
      continue;
    }

    const ul = UL_RE.exec(line);
    const ol = OL_RE.exec(line);
    if (ul || ol) {
      const ordered = Boolean(ol);
      const items = [];
      while (i < lines.length) {
        const cur = lines[i];
        const m = ordered ? OL_RE.exec(cur) : UL_RE.exec(cur);
        if (!m) break;
        const text = ordered ? m[2] : m[1];
        items.push({ text, inline: parseInlineMarkdown(text) });
        i += 1;
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    const paraLines = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length === 0) {
      // 防御：未知形态的行按纯文本段落消费一行，避免死循环。
      paraLines.push(lines[i]);
      i += 1;
    }
    const text = paraLines.join('\n');
    blocks.push({ type: 'paragraph', text, inline: parseInlineMarkdown(text) });
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// 导出纯逻辑（Markdown）

function asKeySet(value) {
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value);
  return new Set();
}

/**
 * 解析导出目标；整本只含生效稿，所选候选与所选生效稿不允许混合。
 */
export function resolveExportTargets(book, options = {}) {
  const items = sortReadingItems(book && book.items);
  const scope = options.scope || '';
  const selectedEffective = asKeySet(options.selectedEffective);
  const selectedPending = asKeySet(options.selectedPending);
  if (scope === 'all-effective') {
    const picked = items.filter((it) => it.kind === 'effective');
    return { scope, kind: 'effective', items: picked };
  }
  if (scope === 'selected-effective') {
    const picked = items.filter((it) => it.kind === 'effective' && selectedEffective.has(it.key));
    return { scope, kind: 'effective', items: picked };
  }
  if (scope === 'selected-pending') {
    const picked = items.filter((it) => it.kind === 'candidate' && selectedPending.has(it.key));
    return { scope, kind: 'candidate', items: picked };
  }
  if (scope === 'current') {
    const key = options.currentKey;
    const hit = items.find((it) => it.key === key);
    return { scope, kind: hit ? hit.kind : null, items: hit ? [hit] : [] };
  }
  return { scope, kind: null, items: [] };
}

function headingPrefixOf(item) {
  const n = Number(item && item.chapter);
  const title = item && typeof item.title === 'string' ? item.title.trim() : '';
  if (Number.isInteger(n) && n > 0) return `# 第${n}章${title ? ` ${title}` : ''}`;
  return `# ${title || '未命名章节'}`;
}

function firstNonEmptyLine(body) {
  for (const line of String(body || '').split(/\r?\n/)) {
    if (line.trim()) return line;
  }
  return '';
}

/**
 * 组装整本/所选 Markdown：正文原样保留（不改写内部空行与 Markdown 语法），
 * 仅当首行不是标题时在章首补 `# 第N章 标题`；不写 front matter、不加水印。
 */
export function buildManuscriptMarkdown({ title, items, includeBookTitle = true } = {}) {
  const parts = [];
  const bookTitle = typeof title === 'string' ? title.trim().replace(/^#+\s*/, '') : '';
  if (includeBookTitle && bookTitle) parts.push(`# ${bookTitle}`);
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue;
    const body = item.body == null ? '' : String(item.body);
    const firstLine = firstNonEmptyLine(body).trim();
    const hasHeading = /^#{1,6}\s+/.test(firstLine);
    const chunk = hasHeading ? body : `${headingPrefixOf(item)}\n\n${body}`;
    parts.push(chunk);
  }
  const joined = parts.join('\n\n').replace(/\n+$/, '');
  return joined ? `${joined}\n` : '';
}

/** 导出范围标签：全本 / 第N章 / 第1-3章 / 所选N章 / 待裁决候选N篇。 */
export function scopeLabelForTargets(targets) {
  const scope = targets && targets.scope;
  const kind = targets && targets.kind;
  const items = Array.isArray(targets && targets.items) ? targets.items : [];
  if (items.length === 0) return '空导出';
  if (scope === 'all-effective') return '全本';
  if (kind === 'candidate') return `待裁决候选${items.length}篇`;
  const chapters = items.map((it) => Number(it.chapter)).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
  if (chapters.length === 1) return `第${chapters[0]}章`;
  if (chapters.length === items.length && chapters.length > 1) {
    const consecutive = chapters.every((n, idx) => idx === 0 || n === chapters[idx - 1] + 1);
    if (consecutive) return `第${chapters[0]}-${chapters[chapters.length - 1]}章`;
  }
  return `所选${items.length}章`;
}

function formatStamp(now) {
  const d = now instanceof Date ? now : new Date(now);
  const valid = d instanceof Date && !Number.isNaN(d.getTime()) ? d : new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return `${valid.getFullYear()}${p2(valid.getMonth() + 1)}${p2(valid.getDate())}-${p2(valid.getHours())}${p2(valid.getMinutes())}`;
}

export function buildExportFilename({ title, scopeLabel, now = new Date() } = {}) {
  const safeTitle = String(title || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '') || '未命名作品';
  const safeScope = String(scopeLabel || '导出')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim() || '导出';
  const stamp = formatStamp(now);
  const stampSuffix = `-${stamp}`;
  let stem = `《${safeTitle}》-${safeScope}`;
  const maxStem = 80 - 3;
  if (stem.length + stampSuffix.length > maxStem) {
    const room = Math.max(1, maxStem - stampSuffix.length);
    stem = stem.slice(0, room).replace(/[\s\-《]+$/u, '') || '未命名作品';
  }
  return `${stem}${stampSuffix}.md`;
}

function utf8Bytes(text) {
  const s = String(text == null ? '' : text);
  try {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(s).length;
  } catch { /* 回退手算 */ }
  let bytes = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
  }
  return bytes;
}

/** 触发浏览器 Markdown 下载（支持注入假 document/URL/Blob 供单测）。 */
export function downloadMarkdownFile(filename, content, env = null) {
  const pick = (name) => (env && Object.prototype.hasOwnProperty.call(env, name) ? env[name] : globalThis[name]);
  const doc = pick('document');
  const BlobCtor = pick('Blob');
  const URLImpl = pick('URL');
  if (!doc || typeof doc.createElement !== 'function' || typeof BlobCtor !== 'function'
    || !URLImpl || typeof URLImpl.createObjectURL !== 'function') {
    return { ok: false, reason: '当前环境不支持文件下载' };
  }
  try {
    const text = String(content == null ? '' : content);
    const blob = new BlobCtor([text], { type: 'text/markdown;charset=utf-8' });
    const url = URLImpl.createObjectURL(blob);
    const a = doc.createElement('a');
    a.href = url;
    a.download = filename;
    if (a.style) { a.style.display = 'none'; }
    if (doc.body && typeof doc.body.appendChild === 'function') doc.body.appendChild(a);
    if (typeof a.click === 'function') a.click();
    if (a.parentNode && typeof a.parentNode.removeChild === 'function') a.parentNode.removeChild(a);
    else if (typeof a.remove === 'function') a.remove();
    if (typeof URLImpl.revokeObjectURL === 'function') {
      const timer = setTimeout(() => {
        try { URLImpl.revokeObjectURL(url); } catch { /* 忽略 */ }
      }, 1000);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
    const bytes = typeof blob.size === 'number' && Number.isFinite(blob.size) ? blob.size : utf8Bytes(text);
    return { ok: true, filename, bytes };
  } catch (err) {
    return { ok: false, reason: err && err.message ? err.message : String(err) };
  }
}
