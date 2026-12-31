/**
 * 记忆层存储：Markdown 文件 + YAML front matter。
 *
 * 形态是 Markdown/JSON（Q4 决策）——git 友好、可手改、无需迁移。
 * 记录结构严格按 fact-record.schema.json 校验（additionalProperties: false）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from '../core/paths.js';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { joinFrontMatter, parseYaml, splitFrontMatter } from '../core/yaml-lite.js';
import { memoryLogger } from '../core/logger.js';
import { writeFileAtomic } from '../core/fs-atomic.js';

const RECORD_FIELDS = new Set([
  'id', 'scope', 'kind', 'assertion', 'quote', 'source', 'provenance',
  'importance', 'valid_from', 'superseded_by', 'supersedes',
  'conflicts_with', 'status', 'tags',
]);

const SCOPE_LEVELS = new Set(['global', 'genre', 'workflow', 'book', 'chapter', 'thread']);
const KINDS = new Set([
  'prose_style', 'story_design', 'workflow', 'delivery', 'interaction',
  'world_fact', 'character_belief', 'narrative_progress', 'hypothetical',
  'lesson', 'style_fingerprint',
]);
const SOURCE_KINDS = new Set([
  'explicit_user', 'accepted_suggestion', 'chapter_file', 'book_file', 'conversation', 'derived',
]);
const CONFIDENCES = new Set(['low', 'medium', 'high']);
const STATUSES = new Set(['active', 'superseded', 'disputed', 'withdrawn']);

const ID_PATTERN = /^mem-\d{8}-[0-9a-f]{4,}$/;

/** scope.value 会被拼进记录目录路径，必须是单层安全目录名（禁止分隔符、盘符、隐藏名与 ..）。 */
function isSafeScopeValue(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value === value.trim()
    && value !== '.' && value !== '..' && !value.startsWith('.')
    && !/[\\/:\x00-\x1f<>"|?*]/.test(value);
}

/** 记录目录：L0 用户层 / L1 书层 / L3 工艺层。 */
export function recordDir(projectRoot, scope) {
  const paths = inkwellPaths(projectRoot);
  const level = scope && scope.level ? scope.level : 'global';
  const value = scope && scope.value ? scope.value : null;
  if (value !== null && !isSafeScopeValue(value)) {
    throw new InkwellError(ErrorCodes.MEMORY_SCHEMA_INVALID, `scope.value 必须是单层安全目录名（禁止路径分隔符/..）：${String(value)}`);
  }
  switch (level) {
    case 'genre': return path.join(paths.memory, 'ap', 'genre', value || 'general');
    case 'workflow': return path.join(paths.memory, 'ap', 'workflow', value || 'default');
    case 'book': return path.join(paths.memory, 'book', value || 'default', 'records');
    case 'chapter': return path.join(paths.memory, 'book', value || 'default', 'records');
    case 'thread': return path.join(paths.memory, 'ap', 'workflow', 'thread');
    case 'global':
    default: return path.join(paths.memory, 'ap', 'global');
  }
}

/** 生成记录 id：mem-YYYYMMDD-xxxx。 */
export function newRecordId(date = new Date()) {
  const ymd = date.toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = crypto.randomBytes(3).toString('hex');
  return `mem-${ymd}-${suffix}`;
}

/**
 * 校验一条记忆记录。
 * @returns {string[]} 错误列表（空数组 = 通过）
 */
export function validateRecord(record) {
  const errors = [];
  if (!record || typeof record !== 'object') return ['记录必须是对象'];
  for (const key of Object.keys(record)) {
    if (!RECORD_FIELDS.has(key)) errors.push(`未知字段：${key}`);
  }
  for (const key of ['id', 'scope', 'kind', 'assertion', 'source', 'status', 'valid_from']) {
    if (record[key] === undefined || record[key] === null || record[key] === '') {
      errors.push(`缺少必填字段：${key}`);
    }
  }
  if (record.id && !ID_PATTERN.test(String(record.id))) {
    errors.push(`id 不符合 ^mem-\\d{8}-[0-9a-f]{4,}$：${record.id}`);
  }
  if (record.scope) {
    if (typeof record.scope !== 'object' || Array.isArray(record.scope)) errors.push('scope 必须是对象');
    else {
      if (!SCOPE_LEVELS.has(record.scope.level)) errors.push(`scope.level 非法：${record.scope.level}`);
      if (record.scope.value !== undefined && record.scope.value !== null) {
        if (typeof record.scope.value !== 'string') errors.push('scope.value 必须是字符串或 null');
        else if (record.scope.value !== '' && !isSafeScopeValue(record.scope.value)) errors.push(`scope.value 必须是单层安全目录名：${record.scope.value}`);
      }
    }
  }
  if (record.kind && !KINDS.has(record.kind)) errors.push(`kind 非法：${record.kind}`);
  if (record.assertion && String(record.assertion).length > 200) errors.push('assertion 超过 200 字');
  if (record.source) {
    if (!SOURCE_KINDS.has(record.source.kind)) errors.push(`source.kind 非法：${record.source.kind}`);
    if (!record.source.ref) errors.push('source.ref 不能为空');
    if (!CONFIDENCES.has(record.source.confidence)) errors.push(`source.confidence 非法：${record.source.confidence}`);
  }
  if (record.status && !STATUSES.has(record.status)) errors.push(`status 非法：${record.status}`);
  if (record.importance && !['low', 'medium', 'high'].includes(record.importance)) {
    errors.push(`importance 非法：${record.importance}`);
  }
  if (record.valid_from && !/^\d{4}-\d{2}-\d{2}$/.test(String(record.valid_from))) {
    errors.push(`valid_from 必须是 YYYY-MM-DD：${record.valid_from}`);
  }
  return errors;
}

function readRecordFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const { frontMatter, body } = splitFrontMatter(raw);
  if (frontMatter === null) return null;
  const data = parseYaml(frontMatter);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  // 校验前剥离内部 _body，避免读回记录再验证时误报 schema 字段
  delete data._body;
  return data;
}

/**
 * 写入一条记忆记录。
 * @param {string} projectRoot
 * @param {object} record
 */
export function writeRecord(projectRoot, record) {
  const errors = validateRecord(record);
  if (errors.length > 0) {
    throw new InkwellError(ErrorCodes.MEMORY_SCHEMA_INVALID, `记忆记录不符合 fact-record schema：${errors.join('；')}`, { errors });
  }
  const dir = recordDir(projectRoot, record.scope);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${record.id}.md`);
  const body = record._body !== undefined ? record._body : '';
  const { _body, ...front } = record;
  writeFileAtomic(file, joinFrontMatter(front, body), 'utf8');
  try {
    memoryLogger(projectRoot).write({
      kind: 'memory-write',
      id: record.id,
      scope: record.scope,
      memoryKind: record.kind,
      source: record.source,
    });
  } catch { /* 审计失败不阻断写入 */ }
  return file;
}

/** 读一条记录（id 必须是合法记录编号，禁止路径穿越）。 */
export function readRecord(projectRoot, id) {
  if (!ID_PATTERN.test(String(id || ''))) return null;
  for (const dir of allRecordDirs(projectRoot)) {
    const file = path.join(dir, `${id}.md`);
    if (fs.existsSync(file)) return readRecordFile(file);
  }
  return null;
}

/** 列出全部记忆记录。 */
export function listRecords(projectRoot, options = {}) {
  const out = [];
  for (const dir of allRecordDirs(projectRoot)) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.md')) continue;
      try {
        const record = readRecordFile(path.join(dir, name));
        if (record) out.push(record);
      } catch { /* 坏文件跳过，但会被 doctor 报告 */ }
    }
  }
  if (options.scope) {
    return out.filter((r) => r.scope && r.scope.level === options.scope.level
      && (options.scope.value === undefined || options.scope.value === null || r.scope.value === options.scope.value));
  }
  return out;
}

function allRecordDirs(projectRoot) {
  const paths = inkwellPaths(projectRoot);
  const memoryRoot = paths.memory;
  if (!fs.existsSync(memoryRoot)) return [];
  const dirs = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.isFile() && e.name.endsWith('.md'))) dirs.push(dir);
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
        walk(path.join(dir, entry.name), depth + 1);
      }
    }
  };
  walk(memoryRoot, 0);
  return dirs;
}