/**
 * 成书阅读/导出所需的章节与候选读取服务（只读真相源与候选区，不写任何正文/候选文件）。
 *
 * 有效章节来自 chapters/chapter-N.md（或配置的 proseDir），待裁决稿来自候选区 awaiting_author；
 * 阅读进度由 state.js 合并进列表项。所有读取均做真实路径与大小上限校验。
 */
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from '../core/paths.js';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { assertRealInside, isInside, resolveRealPath, toPosix } from '../core/fs-safe.js';
import { sha256Hex } from '../core/ack-store.js';
import { parseYaml, splitFrontMatter } from '../core/yaml-lite.js';
import { chaptersDirOf, isStoryProject, listChapters, readStoryFile } from '../ledger/story-project.js';
import { listCandidates, loadCandidate } from '../ledger/candidates.js';
import {
  loadReadingState, parseReadingKey, READING_PREFS_DEFAULT,
} from './state.js';

export { parseReadingKey };

export const READING_CHAPTER_MAX_BYTES = 5 * 1024 * 1024;

const bad = (message, details = {}) => new InkwellError(ErrorCodes.UI_REQUEST_INVALID, message, details);
const projectErr = (message, details = {}) => new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, message, details);
const errText = (err) => (err && err.message ? err.message : String(err));

function requireStory(root) {
  if (!isStoryProject(root)) throw projectErr('当前目录还不是墨井故事项目：缺少 story.md');
}

/** 作品显示标题：.inkwell/display-title.txt > story.md title > 未命名作品。 */
export function bookTitleOf(root) {
  try {
    const display = path.join(path.resolve(String(root || '')), '.inkwell', 'display-title.txt');
    if (fs.existsSync(display)) {
      const text = fs.readFileSync(display, 'utf8').trim();
      if (text) return text.split(/\r?\n/)[0].trim();
    }
  } catch { /* 忽略显示标题读取失败 */ }
  try {
    const story = readStoryFile(root);
    const title = story && story.frontMatter && story.frontMatter.title;
    if (typeof title === 'string' && title.trim()) return title.trim();
  } catch { /* 忽略 story.md 解析失败，回退默认 */ }
  return '未命名作品';
}

function parseDoc(raw) {
  const split = splitFrontMatter(String(raw || ''));
  let frontMatter = {};
  if (split.frontMatter !== null) {
    try {
      const parsed = parseYaml(split.frontMatter);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) frontMatter = parsed;
    } catch { frontMatter = {}; }
  }
  return { frontMatter, body: split.body };
}

function firstHeading(body) {
  for (const line of String(body || '').split(/\r?\n/)) {
    const m = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m && m[2].trim()) return m[2].trim();
  }
  return '';
}

function titleOf(frontMatter, body, chapter) {
  if (frontMatter && typeof frontMatter.title === 'string' && frontMatter.title.trim()) return frontMatter.title.trim();
  const heading = firstHeading(body);
  if (heading) return heading;
  return `第${chapter}章`;
}

function charCountOf(body) {
  return Array.from(String(body || '').replace(/\s+/g, '')).length;
}

function safeChapterFile(root, file, chaptersDir) {
  const abs = path.resolve(file);
  let st = null;
  try { st = fs.lstatSync(abs); } catch { st = null; }
  if (!st || !st.isFile() || st.isSymbolicLink()) {
    throw new InkwellError(ErrorCodes.PATH_DENIED, `章节文件不是普通文件：${abs}`);
  }
  let real;
  try {
    real = assertRealInside(root, abs, { allowNonExistent: false });
  } catch (err) {
    if (err instanceof InkwellError) throw err;
    throw new InkwellError(ErrorCodes.PATH_DENIED, `章节路径不安全：${errText(err)}`);
  }
  let dirReal;
  try { dirReal = resolveRealPath(chaptersDir); } catch (err) {
    throw new InkwellError(ErrorCodes.PATH_DENIED, `正文章节目录不可解析：${errText(err)}`);
  }
  if (!isInside(real, dirReal)) {
    throw new InkwellError(ErrorCodes.PATH_ESCAPE, '章节真实路径越出正文目录');
  }
  return real;
}

function safeCandidateFile(root, manifest) {
  const candRoot = inkwellPaths(root).candidates;
  const raw = manifest && (manifest.candidatePath || manifest.file);
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InkwellError(ErrorCodes.PATH_DENIED, '候选清单缺少 candidatePath');
  }
  let candDirReal;
  try {
    if (!fs.existsSync(candRoot)) throw new InkwellError(ErrorCodes.PATH_DENIED, '候选目录不存在');
    candDirReal = resolveRealPath(candRoot);
  } catch (err) {
    if (err instanceof InkwellError) throw err;
    throw new InkwellError(ErrorCodes.PATH_DENIED, `候选目录不可解析：${errText(err)}`);
  }
  const abs = path.resolve(root, raw);
  if (!isInside(abs, path.resolve(root))) {
    throw new InkwellError(ErrorCodes.PATH_ESCAPE, '候选稿路径越出项目根目录');
  }
  let st = null;
  try { st = fs.lstatSync(abs); } catch { st = null; }
  if (!st || !st.isFile() || st.isSymbolicLink()) {
    throw new InkwellError(ErrorCodes.PATH_ESCAPE, '候选稿不是普通文件（或不接受符号链接）');
  }
  let real;
  try {
    real = assertRealInside(root, abs, { allowNonExistent: false });
  } catch (err) {
    if (err instanceof InkwellError) throw err;
    throw new InkwellError(ErrorCodes.PATH_ESCAPE, `候选稿路径不安全：${errText(err)}`);
  }
  if (!isInside(real, candDirReal)) {
    throw new InkwellError(ErrorCodes.PATH_ESCAPE, '候选稿真实路径越出候选目录');
  }
  return real;
}

function progressOf(state, key) {
  const entry = state.items[key];
  if (!entry) return { progress: 0, ratio: 0, readingStatus: 'unread', lastReadAt: null, finishedAt: null };
  return {
    progress: entry.progress,
    ratio: entry.ratio,
    readingStatus: entry.status,
    lastReadAt: entry.lastReadAt || null,
    finishedAt: entry.finishedAt || null,
  };
}

function safeStringOrNull(value) {
  return typeof value === 'string' && value ? value : null;
}

function compareReadingItems(a, b) {
  if (a.chapter !== b.chapter) return a.chapter - b.chapter;
  if (a.kind !== b.kind) return a.kind === 'effective' ? -1 : 1;
  if (a.kind === 'candidate' && b.kind === 'candidate') {
    const byTime = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    if (byTime !== 0) return byTime;
    return String(a.candidateId || '').localeCompare(String(b.candidateId || ''));
  }
  return 0;
}

/**
 * 成书阅读总览：生效稿 + awaiting_author 候选稿合并排序并附阅读进度/偏好。
 */
export function readingBook(root) {
  const projectRoot = path.resolve(String(root || ''));
  requireStory(projectRoot);
  const loaded = loadReadingState(projectRoot);
  const state = loaded.state;
  const chaptersDir = chaptersDirOf(projectRoot);
  const effective = [];
  const effectiveChapters = new Set();
  for (const ch of listChapters(projectRoot)) {
    const chapter = Number(ch.fileNumber);
    if (!Number.isInteger(chapter) || chapter < 1) continue;
    let real;
    try { real = safeChapterFile(projectRoot, ch.file, chaptersDir); } catch { continue; }
    let raw;
    try { raw = fs.readFileSync(real, 'utf8'); } catch { continue; }
    let st = null;
    try { st = fs.statSync(real); } catch { st = null; }
    const { frontMatter, body } = parseDoc(raw);
    const key = `effective:${chapter}`;
    const bytes = Buffer.byteLength(raw, 'utf8');
    effective.push({
      key,
      kind: 'effective',
      status: 'completed',
      statusLabel: '已完成',
      chapter,
      title: titleOf(frontMatter, body, chapter),
      fileName: ch.name || path.basename(real),
      relativePath: toPosix(path.relative(projectRoot, real)),
      bytes,
      chars: charCountOf(body),
      mtimeMs: st ? st.mtimeMs : null,
      sha256: sha256Hex(raw),
      hasPendingCandidate: false,
      ...progressOf(state, key),
    });
    effectiveChapters.add(chapter);
  }

  const candidates = [];
  const pendingChapters = new Set();
  let manifests = [];
  try { manifests = listCandidates(projectRoot, { status: 'awaiting_author' }); } catch { manifests = []; }
  for (const manifest of manifests) {
    try {
      const chapter = Number(manifest.chapter);
      if (!Number.isInteger(chapter) || chapter < 1) continue;
      if (typeof manifest.candidateId !== 'string' || !manifest.candidateId) continue;
      let key;
      try { key = `candidate:${parseReadingKey(`candidate:${manifest.candidateId}`).candidateId}`; } catch { continue; }
      const real = safeCandidateFile(projectRoot, manifest);
      const raw = fs.readFileSync(real, 'utf8');
      const st = fs.statSync(real);
      const { frontMatter, body } = parseDoc(raw);
      const bytes = Buffer.byteLength(raw, 'utf8');
      const candidateId = manifest.candidateId;
      candidates.push({
        key,
        kind: 'candidate',
        status: 'pending',
        statusLabel: '待裁决',
        chapter,
        candidateId,
        title: titleOf(frontMatter, body, chapter),
        mode: manifest.mode === 'revision' ? 'revision' : 'append',
        verdict: typeof manifest.verdict === 'string' ? manifest.verdict : null,
        fileName: path.basename(real),
        relativePath: toPosix(path.relative(projectRoot, real)),
        bytes,
        chars: charCountOf(body),
        mtimeMs: st.mtimeMs,
        sha256: typeof manifest.candidateSha256 === 'string' && manifest.candidateSha256
          ? manifest.candidateSha256 : sha256Hex(raw),
        createdAt: safeStringOrNull(manifest.createdAt),
        updatedAt: safeStringOrNull(manifest.updatedAt),
        hasEffective: effectiveChapters.has(chapter),
        ...progressOf(state, key),
      });
      pendingChapters.add(chapter);
    } catch { /* 损坏/越界候选不影响整本列表 */ }
  }
  for (const item of effective) item.hasPendingCandidate = pendingChapters.has(item.chapter);

  const items = [...effective, ...candidates].sort(compareReadingItems);
  return {
    title: bookTitleOf(projectRoot),
    projectRoot,
    items,
    prefs: { ...READING_PREFS_DEFAULT, ...state.prefs },
    lastKey: state.lastKey || null,
    counts: { effective: effective.length, pending: candidates.length, total: items.length },
    state: {
      version: state.version,
      updatedAt: state.updatedAt || null,
      corrupt: Boolean(loaded.corrupt),
      error: loaded.error || null,
    },
  };
}

/**
 * 按阅读项 key 读取完整正文（front matter 已剥离，body 原样保留）。
 */
export function readReadingChapter(root, payload = {}) {
  const projectRoot = path.resolve(String(root || ''));
  requireStory(projectRoot);
  const key = payload && payload.key;
  const parsed = parseReadingKey(key);
  if (parsed.kind === 'effective') {
    const chaptersDir = chaptersDirOf(projectRoot);
    const ch = listChapters(projectRoot).find((c) => Number(c.fileNumber) === parsed.chapter);
    if (!ch) throw projectErr(`找不到生效章节：第 ${parsed.chapter} 章`);
    const real = safeChapterFile(projectRoot, ch.file, chaptersDir);
    let st = null;
    try { st = fs.statSync(real); } catch { st = null; }
    if (st && st.size > READING_CHAPTER_MAX_BYTES) {
      throw bad(`章节文件过大（${st.size} 字节，超过 ${READING_CHAPTER_MAX_BYTES} 上限）`);
    }
    const raw = fs.readFileSync(real, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > READING_CHAPTER_MAX_BYTES) {
      throw bad(`章节文件过大（超过 ${READING_CHAPTER_MAX_BYTES} 字节上限）`);
    }
    const { frontMatter, body } = parseDoc(raw);
    return {
      key,
      kind: 'effective',
      chapter: parsed.chapter,
      title: titleOf(frontMatter, body, parsed.chapter),
      fileName: ch.name || path.basename(real),
      relativePath: toPosix(path.relative(projectRoot, real)),
      body,
      frontMatter,
      bytes: Buffer.byteLength(raw, 'utf8'),
      chars: charCountOf(body),
      mtimeMs: st ? st.mtimeMs : null,
      sha256: sha256Hex(raw),
    };
  }

  const manifest = loadCandidate(projectRoot, parsed.candidateId);
  if (!manifest) throw projectErr(`候选稿不存在：${parsed.candidateId}`);
  if (manifest.status !== 'awaiting_author') {
    throw projectErr(`候选稿状态不是待裁决（${String(manifest.status || 'unknown')}）：${parsed.candidateId}`);
  }
  const chapter = Number(manifest.chapter);
  if (!Number.isInteger(chapter) || chapter < 1) throw projectErr(`候选稿章号非法：${String(manifest.chapter)}`);
  const real = safeCandidateFile(projectRoot, manifest);
  let st = null;
  try { st = fs.statSync(real); } catch { st = null; }
  if (st && st.size > READING_CHAPTER_MAX_BYTES) {
    throw bad(`候选稿文件过大（${st.size} 字节，超过 ${READING_CHAPTER_MAX_BYTES} 上限）`);
  }
  const raw = fs.readFileSync(real, 'utf8');
  if (Buffer.byteLength(raw, 'utf8') > READING_CHAPTER_MAX_BYTES) {
    throw bad(`候选稿文件过大（超过 ${READING_CHAPTER_MAX_BYTES} 字节上限）`);
  }
  const { frontMatter, body } = parseDoc(raw);
  return {
    key,
    kind: 'candidate',
    chapter,
    candidateId: manifest.candidateId,
    title: titleOf(frontMatter, body, chapter),
    mode: manifest.mode === 'revision' ? 'revision' : 'append',
    verdict: typeof manifest.verdict === 'string' ? manifest.verdict : null,
    status: manifest.status,
    fileName: path.basename(real),
    relativePath: toPosix(path.relative(projectRoot, real)),
    body,
    frontMatter,
    bytes: Buffer.byteLength(raw, 'utf8'),
    chars: charCountOf(body),
    mtimeMs: st ? st.mtimeMs : null,
    sha256: typeof manifest.candidateSha256 === 'string' && manifest.candidateSha256
      ? manifest.candidateSha256 : sha256Hex(raw),
    createdAt: safeStringOrNull(manifest.createdAt),
    updatedAt: safeStringOrNull(manifest.updatedAt),
  };
}
