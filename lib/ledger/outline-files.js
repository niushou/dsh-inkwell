/** 细纲文件定位共享核心：纯文件名精确章号匹配，零外部依赖（避免 story-project 与 outline-contract 循环引用）。严禁 `name.includes(rawId)` 之类模糊兜底：「细纲_第1章」绝不命中「细纲_第10章」。 */
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_MAX_DEPTH = 3;
const compareCodepoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 递归列出大纲目录下的普通 .md 文件（不跟随符号链接目录/文件，防链接环与越界），返回排序后的绝对路径。 */
export function scanOutlineMdFiles(outlineDir, { maxDepth = DEFAULT_MAX_DEPTH } = {}) {
  if (!outlineDir) return [];
  const out = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (!Array.isArray(entries)) return;
    const sorted = [...entries].sort((a, b) => compareCodepoint(String(a.name), String(b.name)));
    for (const entry of sorted) {
      if (!entry || typeof entry.name !== 'string') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) out.push(full);
    }
  };
  walk(path.resolve(outlineDir), 0);
  return out.sort(compareCodepoint);
}
/** 精确章号命名规则表（tier 1 = vendor/墨井标准命名，tier 2 = 其它精确章号命名）。 */
function outlineRules(n) {
  const e = escapeRegExp(String(n));
  return [
    { tier: 1, source: 'vendor-convention', re: new RegExp(`^细纲_第0*${e}章(?:[._\\-]|$)`) },
    { tier: 2, source: 'inkwell-convention', re: new RegExp(`^细纲[_\\-]?第0*${e}章(?:[._\\-]|$)`) },
    { tier: 2, source: 'inkwell-convention', re: new RegExp(`^第0*${e}章(?:大纲|细纲)?(?:[._\\-]|$)`) },
    { tier: 2, source: 'inkwell-convention', re: new RegExp(`^chapter-0*${e}(?:-outline|_outline)?(?:[._\\-]|$)`, 'i') },
    { tier: 2, source: 'inkwell-convention', re: new RegExp(`^0*${e}\\.md$`, 'i') },
  ];
}
/** 给定章号匹配精确章号的细纲候选（确定性排序；多于一份标 ambiguousOutline）。 */
export function chapterOutlineCandidates(outlineDir, chapter) {
  const n = Number(chapter);
  if (!Number.isInteger(n) || n <= 0) return { matches: [], ambiguousOutline: false };
  const rootAbs = path.resolve(outlineDir || '');
  const rules = outlineRules(n);
  const matches = [];
  const seen = new Set();
  for (const file of scanOutlineMdFiles(rootAbs)) {
    const name = path.basename(file);
    const rule = rules.find((r) => r.re.test(name));
    if (!rule || seen.has(file)) continue;
    seen.add(file);
    const relName = path.relative(rootAbs, file).split(path.sep).join('/');
    matches.push({ file, name, relName, tier: rule.tier, source: rule.source });
  }
  matches.sort((a, b) => a.tier - b.tier
    || a.relName.split('/').length - b.relName.split('/').length
    || a.relName.length - b.relName.length || compareCodepoint(a.relName, b.relName));
  return { matches, ambiguousOutline: matches.length > 1 };
}
