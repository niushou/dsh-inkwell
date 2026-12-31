/** 派生镜像：story → oh 追踪格式（单向；铁律 1：真相源唯一，禁止反向同步；字段映射见 lib/schema/ledger-mapping.md）。 */
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from '../core/paths.js';
import { isInside, relativeInside } from '../core/fs-safe.js';
import { writeFileAtomic } from '../core/fs-atomic.js';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { listChapters, listCharacters, readStyleSheet } from './story-project.js';
import { readState } from './delta.js';
import { sha256Hex } from '../core/ack-store.js';

const mirrorFile = (root) => path.join(inkwellPaths(root).ledgerMirror, '_tracking-state.json');

/** 生成 oh 格式的追踪状态（@param {string} root story 项目根）。 */
export function buildOhTrackingState(root) {
  const chapters = listChapters(root);
  const characters = listCharacters(root);
  const chaptersSha256 = sha256Hex(chapters.map((c) => {
    try { return `${c.id}:${sha256Hex(fs.readFileSync(c.file))}`; } catch { return `${c.id}:missing`; }
  }).join('\n'));
  return {
    schema_version: 1,
    source: 'story',
    revision: readState(root).revision,
    chapters_count: chapters.length,
    chapters_sha256: chaptersSha256,
    generated_at: new Date().toISOString(),
    context: {
      position: {
        volume: null,
        chapter: chapters.length > 0 ? chapters[chapters.length - 1].id : null,
        story_time: null,
        scene: null,
      },
      long_term_constraints: [], continuity_risks: [],
      active_character_names: characters.slice(0, 20),
      recent_chapters: chapters.slice(-3).map((c) => ({ id: c.id, number: c.number, title: c.title, summary: c.summary })),
      next_chapter_commitments: [],
    },
    character_snapshots: {}, foreshadow: [], timeline_events: [], delta: {},
  };
}

/** 运行时守门：镜像只允许落在 墨井/ledger/mirror 之下，越界直接抛错而不是静默写到真相源（铁律 1 的运行时兜底）。 */
export function assertMirrorWriteTarget(root, file) {
  const paths = inkwellPaths(root);
  const target = path.resolve(String(file || ''));
  if (!isInside(target, paths.ledgerMirror)) {
    throw new InkwellError(ErrorCodes.PATH_DENIED,
      `派生镜像只能写到 墨井/ledger/mirror 之下（拒绝：${relativeInside(target, paths.root) || target}）`,
      { target, mirrorDir: paths.ledgerMirror });
  }
  return target;
}

/** 把派生镜像写到 墨井/ledger/mirror/，返回写入的文件路径。 */
export function writeOhMirror(root, state = null) {
  fs.mkdirSync(inkwellPaths(root).ledgerMirror, { recursive: true });
  const file = assertMirrorWriteTarget(root, mirrorFile(root));
  writeFileAtomic(file, JSON.stringify(state || buildOhTrackingState(root), null, 2), 'utf8');
  return file;
}

/** 校验镜像与 story 是否一致（keeper 提交后 story 项目与派生镜像的 diff 校验）。 */
export function diffMirror(root) {
  const file = mirrorFile(root);
  if (!fs.existsSync(file)) return { ok: false, reason: 'missing-mirror', differences: [] };
  let mirror;
  try { mirror = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
    return { ok: false, reason: 'unreadable-mirror', differences: [{ field: 'file', expected: '合法 JSON', actual: String(err.message) }] };
  }
  const expected = buildOhTrackingState(root);
  const differences = [];
  const checks = [
    ['context.recent_chapters', expected.context.recent_chapters.map((c) => c.id), (mirror.context?.recent_chapters || []).map((c) => c.id)],
    ['context.active_character_names', expected.context.active_character_names, mirror.context?.active_character_names || []],
  ];
  for (const [field, exp, actual] of checks) {
    if (JSON.stringify(exp) !== JSON.stringify(actual)) differences.push({ field, expected: exp, actual });
  }
  if ((mirror.source || '') !== 'story') differences.push({ field: 'source', expected: 'story', actual: mirror.source ?? null });
  for (const field of ['revision', 'chapters_count', 'chapters_sha256']) {
    if (mirror[field] !== expected[field]) differences.push({ field, expected: expected[field], actual: mirror[field] ?? null });
  }
  return { ok: differences.length === 0, reason: differences.length === 0 ? 'consistent' : 'drift', differences };
}

/** 供宿主侧审阅的镜像摘要。 */
export function mirrorSummary(root) {
  const file = mirrorFile(root);
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export { readStyleSheet };
