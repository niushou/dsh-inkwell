/**
 * story 项目读写（真相源）。
 *
 * 真相源 = story 项目（story.md / plot / continuity / chapters / characters / style-sheet.md）。
 * oh 的「追踪」降级为派生镜像，本模块不碰它。
 * 本模块只解析与校验，不做内容改写。
 */
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from '../core/paths.js';
import { loadConfig } from '../core/config.js';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { parseYaml, splitFrontMatter } from '../core/yaml-lite.js';
import { chapterOutlineCandidates } from './outline-files.js';

/** 唯一生效稿文件名：`chapter-XX.md`（修订历史存于 .inkwell/versions，不写 .rN 旁文件进章节目录）。 */
export const EFFECTIVE_CHAPTER_RE = /^chapter-(\d+)\.md$/;

/** 生效正文目录名：显式 config.proseDir 优先，否则读项目配置，最后回退 chapters。 */
export function proseDirName(root, config = null) {
  if (config && typeof config.proseDir === 'string' && config.proseDir) return config.proseDir;
  try {
    const cfg = loadConfig(root, {});
    if (typeof cfg.proseDir === 'string' && cfg.proseDir) return cfg.proseDir;
  } catch { /* 配置读取失败时回退默认目录，配置损坏由门禁 fail-closed 处理 */ }
  return 'chapters';
}

/** 生效正文目录绝对路径（读写统一入口，避免写入用 proseDir 而读取写死 chapters）。 */
export function chaptersDirOf(root, config = null) {
  return path.join(path.resolve(String(root || '')), proseDirName(root, config));
}

export function effectiveChapterNumberFromName(name) {
  const m = EFFECTIVE_CHAPTER_RE.exec(String(name || ''));
  return m ? Number(m[1]) : null;
}

/** 判定一个目录是不是 story 项目。 */
export function isStoryProject(root) {
  try {
    return fs.existsSync(path.join(root, 'story.md'));
  } catch {
    return false;
  }
}

function readFrontMatter(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const { frontMatter, body } = splitFrontMatter(raw);
  const data = frontMatter === null ? {} : parseYaml(frontMatter);
  return { data, body, raw };
}

/** 读取 story.md。 */
export function readStoryFile(root) {
  const paths = inkwellPaths(root);
  const file = paths.story.file;
  if (!fs.existsSync(file)) {
    throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, '不是 story 项目：缺少 story.md', { root: paths.root });
  }
  const { data, body } = readFrontMatter(file);
  return { frontMatter: data, body, file };
}

/** 目标字数（story.md frontmatter 的 target-words）。 */
export function targetWords(root) {
  try {
    const story = readStoryFile(root);
    const value = story.frontMatter['target-words'] ?? story.frontMatter.target_words ?? story.frontMatter.targetWords;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** 列出章节文件（只认 `^chapter-(\d+)\.md$` 唯一生效稿，按编号排序；.rN 等旁文件不计入）。 */
export function listChapters(root, options = {}) {
  const dir = chaptersDirOf(root, options && options.config);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => EFFECTIVE_CHAPTER_RE.test(name))
    .map((name) => {
      const file = path.join(dir, name);
      try { if (!fs.statSync(file).isFile()) return null; } catch { return null; }
      let frontMatter = {};
      try { frontMatter = readFrontMatter(file).data; } catch { frontMatter = {}; }
      const fileNum = effectiveChapterNumberFromName(name);
      return {
        file,
        name,
        id: frontMatter.id || name.replace(/\.md$/, ''),
        number: Number(frontMatter.number ?? fileNum ?? 0),
        fileNumber: fileNum,
        title: frontMatter.title || '',
        summary: frontMatter.summary || '',
        characters: frontMatter.characters || [],
        frontMatter,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.number - b.number || a.name.localeCompare(b.name));
}

/** 读一章的 front matter 与正文（按生效稿文件名精确章号优先）。 */
export function readChapter(root, chapterId) {
  const chapters = listChapters(root);
  let found = null;
  if (chapterId !== undefined && chapterId !== null && /^\d+$/.test(String(chapterId).trim())) {
    const n = Number(String(chapterId).trim());
    found = chapters.find((c) => c.fileNumber === n) || null;
  }
  if (!found) {
    found = chapters.find((c) => c.id === chapterId || c.name === chapterId
      || c.name === `${chapterId}.md` || String(c.number) === String(chapterId));
  }
  if (!found) {
    throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `找不到章节：${chapterId}`, {
      chapterId,
      available: chapters.map((c) => c.id).slice(0, 20),
    });
  }
  const { data, body } = readFrontMatter(found.file);
  return { ...found, frontMatter: data, body };
}

/** 本章细纲（精确章号匹配，递归大纲目录；多候选时取确定性排序第一份并标 ambiguousOutline）。 */
export function findOutline(root, chapterId) {
  const paths = inkwellPaths(root);
  const { matches, ambiguousOutline } = chapterOutlineCandidates(paths.story.outline, chapterId);
  if (matches.length === 0) return null;
  const hit = matches[0];
  try {
    const { data, body } = readFrontMatter(hit.file);
    return {
      file: hit.file,
      frontMatter: data && typeof data === 'object' ? data : {},
      body,
      source: hit.source,
      ambiguousOutline,
      candidates: matches.map((m) => m.file),
    };
  } catch (err) {
    return {
      file: hit.file,
      frontMatter: {},
      body: '',
      source: hit.source,
      ambiguousOutline,
      candidates: matches.map((m) => m.file),
      readError: err && err.message ? String(err.message) : String(err),
    };
  }
}

/** 列出角色（characters/ 目录 + 章节目录里出现过的名字）。 */
export function listCharacters(root) {
  const paths = inkwellPaths(root);
  const names = new Set();
  if (fs.existsSync(paths.story.characters)) {
    for (const name of fs.readdirSync(paths.story.characters)) {
      if (!name.endsWith('.md')) continue;
      if (/^[_.]/.test(name)) continue;
      try {
        const { data } = readFrontMatter(path.join(paths.story.characters, name));
        if (data.name) names.add(String(data.name));
        if (data.aliases) for (const alias of [].concat(data.aliases)) names.add(String(alias));
      } catch { /* 坏文件跳过 */ }
      names.add(name.replace(/\.md$/, ''));
    }
  }
  for (const chapter of listChapters(root)) {
    for (const character of [].concat(chapter.frontMatter.characters || [])) {
      names.add(String(character));
    }
  }
  return [...names].filter(Boolean);
}

/** 本章申报的角色名（本章细纲 characters ∪ 已存在的本章生效稿 characters）。 */
export function listedCharacters(root, chapterId) {
  const names = new Set();
  try {
    const outline = findOutline(root, chapterId);
    if (outline && outline.frontMatter) {
      for (const n of [].concat(outline.frontMatter.characters || [])) {
        if (n !== null && n !== undefined && String(n).trim()) names.add(String(n).trim());
      }
    }
  } catch { /* 细纲不可读按空处理 */ }
  try {
    const chapter = readChapter(root, chapterId);
    for (const n of [].concat(chapter.frontMatter.characters || [])) {
      if (n !== null && n !== undefined && String(n).trim()) names.add(String(n).trim());
    }
  } catch { /* 尚未落盘生效稿 */ }
  return [...names];
}

/** 文风指纹（style-sheet.md）。 */
export function readStyleSheet(root) {
  const paths = inkwellPaths(root);
  if (!fs.existsSync(paths.story.styleSheet)) return null;
  return fs.readFileSync(paths.story.styleSheet, 'utf8');
}

/**
 * 本章细纲要求的场景（依赖闭合的锚点）。
 * 返回原始条目：字符串（兼容旧格式）或结构化对象
 *   { text, order?, soft?, forbid?, any?: string[], regex? }，语义解析在 inkwell-rules.parseSceneRequirement。
 */
export function requiredScenes(root, chapterId) {
  const outline = findOutline(root, chapterId);
  if (!outline) return [];
  const fm = outline.frontMatter || {};
  const fromMeta = fm.required_scenes || fm.requiredScenes;
  if (Array.isArray(fromMeta)) {
    return fromMeta.filter((item) => item !== null && item !== undefined && item !== '').map((item) => (item && typeof item === 'object' ? { ...item } : String(item)));
  }
  const body = outline.body || '';
  const match = /required_scenes:\s*(\[[^\]]*\])/i.exec(body);
  if (match) {
    try {
      const parsed = JSON.parse(match[1].replace(/'/g, '"'));
      if (Array.isArray(parsed)) return parsed.filter((item) => item !== null && item !== undefined && item !== '').map((item) => (item && typeof item === 'object' ? { ...item } : String(item)));
    } catch { /* 落到下面的标题解析 */ }
  }
  // 从「场景」小节里取列表项
  const section = /(?:^|\n)#{2,4}\s*场景[^\n]*\n([\s\S]*?)(?=\n#{1,4}\s|\n*$)/.exec(body);
  if (section) {
    return section[1]
      .split('\n')
      .map((line) => /^\s*[-*]\s+(.*)$/.exec(line)?.[1]?.trim())
      .filter(Boolean);
  }
  return [];
}