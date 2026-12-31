/**
 * YAML front matter 的最小实现（零依赖）。
 *
 * 支持的子集：`key: scalar`、块式映射/序列（任意一致缩进）、`key:\n- a` 同缩进序列、
 * 流式序列 `[a, b]` 与流式映射 `{a: 1}`（宽松：允许不加引号的中文条目）、列表项 `- {…}` / `- k: v`。
 * 目的：记忆与细纲文件人能直接手改、git 可 diff，不引第三方 YAML 依赖。
 */

/** 按顶层逗号切分流式集合的内容（尊重引号与嵌套括号）。 */
function splitFlow(inner) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (const ch of String(inner)) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch; cur += ch;
    } else if (ch === '[' || ch === '{') {
      depth += 1; cur += ch;
    } else if (ch === ']' || ch === '}') {
      depth -= 1; cur += ch;
    } else if (ch === ',' && depth === 0) {
      parts.push(cur); cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim() !== '') parts.push(cur);
  return parts;
}

function unquoteKey(k) {
  const s = String(k).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return parseScalar(s);
  return s;
}

/** 宽松解析流式序列/映射：先试 JSON，失败则按顶层逗号手工切分。 */
function parseFlow(text) {
  const isSeq = text.startsWith('[');
  const inner = text.slice(1, -1).trim();
  if (inner === '') return isSeq ? [] : {};
  if (isSeq) return splitFlow(inner).map((p) => parseScalar(p.trim()));
  const obj = {};
  for (const part of splitFlow(inner)) {
    const idx = part.indexOf(':');
    if (idx === -1) continue;
    const key = unquoteKey(part.slice(0, idx));
    if (key === '' || key === null) continue;
    obj[String(key)] = parseScalar(part.slice(idx + 1).trim());
  }
  return obj;
}

export function parseScalar(raw) {
  const text = String(raw).trim();
  if (text === '' || text === '~' || text === 'null') return null;
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?\d+$/.test(text) || /^-?\d*\.\d+$/.test(text)) return Number(text);
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    const inner = text.slice(1, -1);
    return text[0] === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner.replace(/''/g, "'");
  }
  if ((text.startsWith('[') && text.endsWith(']')) || (text.startsWith('{') && text.endsWith('}'))) {
    try { return JSON.parse(text); } catch { return parseFlow(text); }
  }
  return text;
}

function indentOf(line) {
  let n = 0;
  while (n < line.length && line[n] === ' ') n += 1;
  return n;
}

/** 从 from 起找下一个非空行；没有返回 -1。 */
function nextContentLine(lines, from) {
  for (let j = from; j < lines.length; j += 1) if (lines[j].trim() !== '') return j;
  return -1;
}

/**
 * 解析 `key:` 之后（无行内值）的嵌套块：子节点缩进由第一个子行决定（支持任意一致缩进）。
 * 没有子块时返回 emptyValue（与历史口径一致：映射键得 {}，空列表项得 []）。
 */
function parseChildBlock(lines, from, parentIndent, allowSameIndentSeq, emptyValue) {
  const j = nextContentLine(lines, from);
  if (j === -1) return [emptyValue, lines.length];
  const childIndent = indentOf(lines[j]);
  const childTrim = lines[j].trim();
  if (childIndent > parentIndent) return parseBlock(lines, j, childIndent);
  if (allowSameIndentSeq && childIndent === parentIndent && (childTrim.startsWith('- ') || childTrim === '-')) {
    return parseBlock(lines, j, childIndent);
  }
  return [emptyValue, from];
}

function parseBlock(lines, start, indent) {
  if (start >= lines.length) return [null, start];
  const trimmed = lines[start].trim();
  if (trimmed.startsWith('- ') || trimmed === '-') return parseListBlock(lines, start, indent);
  return parseMapBlock(lines, start, indent);
}

function parseMapBlock(lines, start, indent) {
  const map = {};
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') { i += 1; continue; }
    const ind = indentOf(line);
    if (ind !== indent) break;
    const idx = line.indexOf(':');
    if (idx === -1) break;
    const key = line.slice(0, idx).trim();
    const rest = line.slice(idx + 1).trim();
    if (rest !== '') {
      map[key] = parseScalar(rest);
      i += 1;
    } else {
      const [nested, next] = parseChildBlock(lines, i + 1, indent, true, {});
      map[key] = nested;
      i = next > i ? next : i + 1;
    }
  }
  return [map, i];
}

function parseListBlock(lines, start, indent) {
  const items = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') { i += 1; continue; }
    if (indentOf(line) !== indent || !line.trim().startsWith('-')) break;
    const item = line.trim().slice(1).trim();
    if (item === '') {
      const [nested, next] = parseChildBlock(lines, i + 1, indent, false, []);
      items.push(nested);
      i = next > i ? next : i + 1;
      continue;
    }
    // 块式映射列表项：`- key: value` 后可续写更深缩进的 `key2: value2`
    // （只认「键名 = 字母/数字/下划线/连字符/汉字 + 冒号后空格或行尾」，避免把 http:// 误当键）
    const km = /^([\w\u4e00-\u9fa5-]+)\s*:(\s+|$)(.*)$/.exec(item);
    if (!km) {
      items.push(parseScalar(item));
      i += 1;
      continue;
    }
    const obj = {};
    const k0 = km[1];
    const r0 = km[3].trim();
    if (r0 !== '') {
      obj[k0] = parseScalar(r0);
      i += 1;
    } else {
      const [nested, next] = parseChildBlock(lines, i + 1, indent, false, {});
      obj[k0] = nested;
      i = next > i ? next : i + 1;
    }
    while (i < lines.length) {
      const l = lines[i];
      if (l.trim() === '') { i += 1; continue; }
      const ind2 = indentOf(l);
      if (ind2 <= indent) break;
      const idx2 = l.indexOf(':');
      if (idx2 === -1) break;
      const k2 = l.slice(0, idx2).trim();
      const r2 = l.slice(idx2 + 1).trim();
      if (r2 !== '') {
        obj[k2] = parseScalar(r2);
        i += 1;
      } else {
        const [nested, next] = parseChildBlock(lines, i + 1, ind2, true, {});
        obj[k2] = nested;
        i = next > i ? next : i + 1;
      }
    }
    items.push(obj);
  }
  return [items, i];
}

/** 解析 front matter 文本（不含 --- 分隔符）。 */
export function parseYaml(text) {
  const lines = String(text || '').split(/\r?\n/);
  const [value] = parseBlock(lines, 0, 0);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function needsQuote(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  const s = String(value);
  if (s === '') return '""';
  if (/^[\s]|[\s]$/.test(s)) return JSON.stringify(s);
  if (/[:#\[\]{}&*!|>'"%@`,]/.test(s)) return JSON.stringify(s);
  if (/^(true|false|null|yes|no|on|off|~)$/i.test(s)) return JSON.stringify(s);
  if (/^-?\d+(\.\d+)?$/.test(s)) return JSON.stringify(s);
  if (s.includes('\n')) return JSON.stringify(s);
  return s;
}

function inlineValue(value) {
  if (Array.isArray(value)) return `[${value.map(inlineValue).join(', ')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${inlineValue(v)}`).join(', ')}}`;
  }
  return needsQuote(value);
}

function emit(value, indent, lines) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    for (const item of value) {
      // 列表项统一写成流式映射/序列，保证 dumpYaml → parseYaml 往返一致
      lines.push(`${pad}- ${item !== null && typeof item === 'object' ? inlineValue(item) : needsQuote(item)}`);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, val] of Object.entries(value)) {
      if (val === undefined) continue;
      if (val !== null && typeof val === 'object') {
        lines.push(`${pad}${key}:`);
        emit(val, indent + 2, lines);
      } else {
        lines.push(`${pad}${key}: ${needsQuote(val)}`);
      }
    }
    return;
  }
  lines.push(`${pad}${needsQuote(value)}`);
}

/** 把对象序列化成 front matter 文本。 */
export function dumpYaml(obj) {
  const lines = [];
  emit(obj || {}, 0, lines);
  return lines.join('\n');
}

/** 从完整 Markdown 文件里切出 front matter 与正文（容忍 BOM 与空 front matter）。 */
export function splitFrontMatter(content) {
  const raw = String(content || '');
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const match = /^---[ \t]*\r?\n([\s\S]*?)(?:\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return { frontMatter: null, body: text };
  return { frontMatter: match[1], body: text.slice(match[0].length) };
}

/** 把 front matter 与正文拼回完整文件。 */
export function joinFrontMatter(obj, body) {
  return `---\n${dumpYaml(obj)}\n---\n${String(body == null ? '' : body)}`;
}
