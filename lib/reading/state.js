/**
 * 成书阅读的本地状态（进度、最后阅读时间、字体/显示偏好）。
 *
 * 只读写 `.inkwell/reading/state.json`（不属于真相源），原子写入；同步读改写避免并发丢更新。
 */
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from '../core/paths.js';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { assertRealInside } from '../core/fs-safe.js';
import { writeFileAtomic } from '../core/fs-atomic.js';

export const READING_STATE_VERSION = 1;
export const READING_FINISHED_RATIO = 0.98;
export const READING_KEYS_MAX = 5000;
export const READING_MARK_MAX = 500;

export const READING_PREFS_DEFAULT = Object.freeze({
  fontSize: 18,
  lineHeight: 1.9,
  fontFamily: 'serif',
  theme: 'light',
  width: 'standard',
});

export const READING_PREFS_SPEC = Object.freeze({
  fontSize: { type: 'int', min: 14, max: 28 },
  lineHeight: { type: 'number', min: 1.4, max: 2.4, step: 0.1 },
  fontFamily: { type: 'enum', values: ['serif', 'sans', 'kai'] },
  theme: { type: 'enum', values: ['light', 'sepia', 'dark'] },
  width: { type: 'enum', values: ['narrow', 'standard', 'wide'] },
});

const PREF_KEYS = Object.keys(READING_PREFS_SPEC);
const bad = (message, details = {}) => new InkwellError(ErrorCodes.UI_REQUEST_INVALID, message, details);
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** 解析并校验 item key：effective:<章号> 或 candidate:<candidateId>。 */
export function parseReadingKey(key) {
  if (typeof key !== 'string' || !key) throw bad('缺少阅读项 key');
  let m = /^effective:([1-9]\d*)$/.exec(key);
  if (m) {
    const chapter = Number(m[1]);
    if (!Number.isSafeInteger(chapter) || chapter < 1) throw bad(`非法章号：${key}`);
    return { kind: 'effective', chapter };
  }
  m = /^candidate:([A-Za-z0-9._-]{1,80})$/.exec(key);
  if (m && !m[1].includes('..')) return { kind: 'candidate', candidateId: m[1] };
  throw bad(`非法的阅读项 key：${String(key)}`);
}

export function defaultReadingState() {
  return {
    version: READING_STATE_VERSION,
    updatedAt: null,
    prefs: { ...READING_PREFS_DEFAULT },
    items: {},
    lastKey: null,
  };
}

function validatePrefValue(field, value) {
  const spec = READING_PREFS_SPEC[field];
  if (!spec) throw bad(`未知的阅读偏好字段：${field}`);
  if (spec.type === 'int') {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < spec.min || value > spec.max) {
      throw bad(`阅读偏好 ${field} 必须是 ${spec.min}–${spec.max} 的整数`);
    }
    return value;
  }
  if (spec.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < spec.min || value > spec.max) {
      throw bad(`阅读偏好 ${field} 必须在 ${spec.min}–${spec.max} 之间`);
    }
    const stepped = Math.round(value * 10) / 10;
    if (Math.abs(value - stepped) > 1e-9) throw bad(`阅读偏好 ${field} 必须以 ${spec.step} 为步进`);
    return stepped;
  }
  if (spec.type === 'enum') {
    if (typeof value !== 'string' || !spec.values.includes(value)) {
      throw bad(`阅读偏好 ${field} 必须是 ${spec.values.join(' / ')} 之一`);
    }
    return value;
  }
  throw bad(`无法校验阅读偏好 ${field}`);
}

/** 读取时容错：越界 clamp / 非法值回退默认，避免损坏文件阻断 UI。 */
function clampPrefOnRead(field, value) {
  const spec = READING_PREFS_SPEC[field];
  const fallback = READING_PREFS_DEFAULT[field];
  if (spec.type === 'int') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(spec.max, Math.max(spec.min, Math.round(value)));
  }
  if (spec.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    const clamped = Math.min(spec.max, Math.max(spec.min, value));
    return Math.round(clamped * 10) / 10;
  }
  return typeof value === 'string' && spec.values.includes(value) ? value : fallback;
}

function sanitizePrefsOnRead(raw) {
  const out = { ...READING_PREFS_DEFAULT };
  if (!isPlainObject(raw)) return out;
  for (const field of PREF_KEYS) {
    if (raw[field] !== undefined) out[field] = clampPrefOnRead(field, raw[field]);
  }
  return out;
}

function normalizeStoredEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const rawStatus = raw.status === 'finished' || raw.status === 'reading' ? raw.status : 'unread';
  if (rawStatus === 'unread') {
    return { progress: 0, ratio: 0, status: 'unread', lastReadAt: null, finishedAt: null };
  }
  const progress = typeof raw.progress === 'number' && Number.isFinite(raw.progress)
    ? Math.min(100, Math.max(0, Math.round(raw.progress))) : 0;
  const ratioRaw = typeof raw.ratio === 'number' && Number.isFinite(raw.ratio)
    ? Math.min(1, Math.max(0, raw.ratio)) : progress / 100;
  const lastReadAt = typeof raw.lastReadAt === 'string' && raw.lastReadAt ? raw.lastReadAt : null;
  if (rawStatus === 'finished' || ratioRaw >= READING_FINISHED_RATIO) {
    return {
      progress: 100, ratio: 1, status: 'finished', lastReadAt,
      finishedAt: typeof raw.finishedAt === 'string' && raw.finishedAt ? raw.finishedAt : lastReadAt,
    };
  }
  return {
    progress, ratio: Math.round(ratioRaw * 10000) / 10000, status: 'reading', lastReadAt, finishedAt: null,
  };
}

function normalizeState(raw) {
  const base = defaultReadingState();
  if (!isPlainObject(raw)) return base;
  const items = {};
  let count = 0;
  if (isPlainObject(raw.items)) {
    for (const [key, value] of Object.entries(raw.items)) {
      if (count >= READING_KEYS_MAX) break;
      try { parseReadingKey(key); } catch { continue; }
      const entry = normalizeStoredEntry(value);
      if (!entry) continue;
      items[key] = entry;
      count += 1;
    }
  }
  let lastKey = null;
  if (typeof raw.lastKey === 'string') {
    try { parseReadingKey(raw.lastKey); lastKey = raw.lastKey; } catch { lastKey = null; }
  }
  return {
    version: READING_STATE_VERSION,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null,
    prefs: sanitizePrefsOnRead(raw.prefs),
    items,
    lastKey,
  };
}

function assertSafeStateFile(root) {
  const file = inkwellPaths(root).readingState;
  let st = null;
  try { st = fs.lstatSync(file); } catch { st = null; }
  if (st && (st.isSymbolicLink() || !st.isFile())) {
    throw new InkwellError(ErrorCodes.PATH_DENIED, '阅读状态文件必须是普通文件（不接受符号链接）', { file });
  }
  try {
    assertRealInside(root, file, { allowNonExistent: !st });
  } catch (err) {
    if (err instanceof InkwellError) throw err;
    throw new InkwellError(ErrorCodes.PATH_DENIED, `阅读状态路径不安全：${err && err.message ? err.message : String(err)}`, { file });
  }
  return file;
}

/**
 * 读取阅读状态。
 * @returns {{state: object, corrupt: boolean, error: string|null}}
 */
export function loadReadingState(root) {
  const file = assertSafeStateFile(root);
  if (!fs.existsSync(file)) return { state: defaultReadingState(), corrupt: false, error: null };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { state: normalizeState(raw), corrupt: false, error: null };
  } catch (err) {
    return {
      state: defaultReadingState(),
      corrupt: true,
      error: err && err.message ? err.message : String(err),
    };
  }
}

export function saveReadingState(root, state) {
  const file = assertSafeStateFile(root);
  const normalized = normalizeState(state);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 创建目录后再校验一次，避免 `.inkwell/reading` 被并发替换为越界链接。
  assertSafeStateFile(root);
  writeFileAtomic(file, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  return normalized;
}

function allowedKeysOnly(obj, allowed, label) {
  if (!isPlainObject(obj)) throw bad(`${label} 必须是对象`);
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key) && obj[key] !== undefined) throw bad(`${label} 包含未知字段：${key}`);
  }
}

/**
 * 保存单章/单篇阅读进度；ratio 优先，progress 可单独提供。
 */
export function applyReadingProgress(root, payload) {
  allowedKeysOnly(payload, ['key', 'ratio', 'progress'], '阅读进度请求');
  const key = payload.key;
  parseReadingKey(key);
  const hasRatio = payload.ratio !== undefined;
  const hasProgress = payload.progress !== undefined;
  if (!hasRatio && !hasProgress) throw bad('阅读进度必须提供 ratio 或 progress');
  let ratio = null;
  let percent = null;
  if (hasRatio) {
    if (typeof payload.ratio !== 'number' || !Number.isFinite(payload.ratio) || payload.ratio < 0 || payload.ratio > 1) {
      throw bad('ratio 必须是 0–1 的数字');
    }
    ratio = payload.ratio;
    percent = Math.round(ratio * 100);
  }
  if (hasProgress) {
    if (typeof payload.progress !== 'number' || !Number.isFinite(payload.progress) || payload.progress < 0 || payload.progress > 100) {
      throw bad('progress 必须是 0–100 的数字');
    }
    if (!hasRatio) {
      percent = Math.round(payload.progress);
      ratio = percent / 100;
    }
  }
  const now = new Date().toISOString();
  let entry;
  if (hasRatio ? ratio >= READING_FINISHED_RATIO : percent >= 98) {
    entry = { progress: 100, ratio: 1, status: 'finished', lastReadAt: now, finishedAt: now };
  } else {
    entry = {
      progress: percent,
      ratio: Math.round(ratio * 10000) / 10000,
      status: 'reading',
      lastReadAt: now,
      finishedAt: null,
    };
  }
  const loaded = loadReadingState(root);
  const state = loaded.state;
  state.items[key] = entry;
  state.lastKey = key;
  state.updatedAt = now;
  saveReadingState(root, state);
  return { key, entry, lastKey: key, updatedAt: now };
}

/** 保存字体/显示偏好（严格校验，不静默纠正非法值）。 */
export function saveReadingPrefs(root, payload) {
  let patch;
  if (isPlainObject(payload) && Object.prototype.hasOwnProperty.call(payload, 'prefs')) {
    allowedKeysOnly(payload, ['prefs'], '阅读偏好请求');
    patch = payload.prefs;
  } else {
    patch = payload;
  }
  if (!isPlainObject(patch)) throw bad('阅读偏好必须是对象');
  const keys = Object.keys(patch);
  if (keys.length === 0) throw bad('阅读偏好至少提供一个字段');
  for (const key of keys) {
    if (!PREF_KEYS.includes(key)) throw bad(`未知的阅读偏好字段：${key}`);
  }
  const nextPrefs = { ...loadReadingState(root).state.prefs };
  for (const key of keys) nextPrefs[key] = validatePrefValue(key, patch[key]);
  const now = new Date().toISOString();
  const loaded = loadReadingState(root);
  const state = loaded.state;
  state.prefs = nextPrefs;
  state.updatedAt = now;
  saveReadingState(root, state);
  return { prefs: nextPrefs, updatedAt: now };
}

/** 批量标记已读/未读（标记未读会清空进度与最后阅读时间）。 */
export function markReadingKeys(root, payload) {
  allowedKeysOnly(payload, ['keys', 'finished'], '批量标记请求');
  if (!Array.isArray(payload.keys) || payload.keys.length === 0) throw bad('keys 必须是非空数组');
  if (payload.keys.length > READING_MARK_MAX) throw bad(`一次最多标记 ${READING_MARK_MAX} 项`);
  if (typeof payload.finished !== 'boolean') throw bad('finished 必须是布尔值');
  const keys = [];
  const seen = new Set();
  for (const key of payload.keys) {
    parseReadingKey(key);
    if (!seen.has(key)) { seen.add(key); keys.push(key); }
  }
  const now = new Date().toISOString();
  const loaded = loadReadingState(root);
  const state = loaded.state;
  for (const key of keys) {
    if (payload.finished) {
      state.items[key] = { progress: 100, ratio: 1, status: 'finished', lastReadAt: now, finishedAt: now };
    } else {
      state.items[key] = { progress: 0, ratio: 0, status: 'unread', lastReadAt: null, finishedAt: null };
    }
  }
  if (!payload.finished && state.lastKey && seen.has(state.lastKey)) state.lastKey = null;
  state.updatedAt = now;
  saveReadingState(root, state);
  return { updated: keys.length, finished: payload.finished, updatedAt: now };
}
