/** chapter-delta 读写与事务前置校验；防并发覆盖：delta 带 expected_state_revision，对不上就拒绝。 */
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from '../core/paths.js';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { writeFileAtomic } from '../core/fs-atomic.js';

const DELTA_FIELDS = new Set(['schema_version', 'chapter', 'chapter_title', 'expected_state_revision', 'mode', 'delta', 'context', 'character_snapshots', 'extract']);
const errMsg = (err) => (err && err.message ? err.message : String(err));
const stateFile = (root) => path.join(inkwellPaths(root).ledgerMirror, 'state.json');
const deltaDraftFile = (root, chapter) => path.join(inkwellPaths(root).ledgerMirror, 'deltas', `chapter-${String(chapter).padStart(3, '0')}.json`);

/** 读取账本状态（修订号）：仅文件不存在时返回 0，文件损坏/读取失败一律抛 LEDGER_STATE_CORRUPT。 */
export function readState(root) {
  const file = stateFile(root);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err && err.code === 'ENOENT') return { revision: 0, updatedAt: null };
    throw new InkwellError(ErrorCodes.LEDGER_STATE_CORRUPT, `账本状态文件读取失败：${errMsg(err)}`, { file });
  }
  let data;
  try { data = JSON.parse(raw); } catch (err) {
    throw new InkwellError(ErrorCodes.LEDGER_STATE_CORRUPT, `账本状态文件 JSON 损坏，拒绝按 revision=0 覆盖：${errMsg(err)}`, { file });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Number.isInteger(data.revision) || data.revision < 0) {
    throw new InkwellError(ErrorCodes.LEDGER_STATE_CORRUPT, '账本状态文件结构非法（revision 必须是非负整数），拒绝归零覆盖', { file });
  }
  return { revision: data.revision, updatedAt: data.updatedAt || null };
}

/** 写账本状态（修订号 +1，原子替换）。 */
export function bumpState(root, patch = {}) {
  const dir = inkwellPaths(root).ledgerMirror;
  fs.mkdirSync(dir, { recursive: true });
  const next = { revision: readState(root).revision + 1, updatedAt: new Date().toISOString(), ...patch };
  writeFileAtomic(path.join(dir, 'state.json'), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

/** 校验 chapter-delta，返回错误列表。 */
export function validateDelta(delta) {
  if (!delta || typeof delta !== 'object') return ['delta 必须是对象'];
  const errors = Object.keys(delta).filter((key) => !DELTA_FIELDS.has(key)).map((key) => `未知字段：${key}`);
  if (delta.schema_version !== 1) errors.push('schema_version 必须是 1');
  if (!Number.isInteger(delta.chapter) || delta.chapter < 1) errors.push('chapter 必须是 ≥1 的整数');
  if (!Number.isInteger(delta.expected_state_revision) || delta.expected_state_revision < 0) errors.push('expected_state_revision 必须是非负整数');
  if (delta.mode && !['append', 'revision'].includes(delta.mode)) errors.push('mode 只能是 append 或 revision');
  if (!delta.delta || typeof delta.delta !== 'object') errors.push('delta.delta 必须是对象');
  else if (!delta.delta.result || typeof delta.delta.result !== 'string') errors.push('delta.delta.result（本章结果）必填');
  for (const group of ['facts', 'lessons']) {
    const list = delta.extract && delta.extract[group];
    if (!Array.isArray(list)) continue;
    list.forEach((record, index) => {
      if (!record || !record.source) errors.push(`extract.${group}[${index}] 缺少 source（provenance 必填）`);
    });
  }
  return errors;
}

/** 事务前置校验：修订号必须与当前一致。 */
export function assertRevision(root, expected) {
  const current = readState(root);
  if (Number(expected) !== current.revision) {
    throw new InkwellError(ErrorCodes.LEDGER_REVISION_CONFLICT,
      `账本修订号不一致：提交方以为 ${expected}，当前是 ${current.revision}。请重读账本后再提交。`,
      { expected, current: current.revision });
  }
  return current;
}

/** 保存 delta 草稿（供审计与重放）。 */
export function saveDeltaDraft(root, delta) {
  const file = deltaDraftFile(root, delta.chapter);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(delta, null, 2), 'utf8');
  return file;
}

/** 读 delta 草稿。 */
export function readDeltaDraft(root, chapter) {
  const file = deltaDraftFile(root, chapter);
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
