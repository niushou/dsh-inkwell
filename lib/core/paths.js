/**
 * 墨井目录布局与「谁能写哪里」的兼容出口。
 *
 * 唯一可执行事实源在 ./role-policy.js；本文件只做路径拼接与兼容查询，
 * 不再维护第二份平行角色矩阵。
 */
import path from 'node:path';
import { displayPath, isInside, normalizePath, relativeInside, safeResolve } from './fs-safe.js';
import {
  DEFAULT_PROSE_DIR,
  ROLE_FS_WRITE_SCOPE,
  ROLE_IDS,
  ROLE_READ_SCOPE,
  ROLE_WRITE_SCOPE,
  TRUTH_SOURCE_DIRS,
  TRUTH_SOURCE_FILES,
} from './role-policy.js';

export {
  DEFAULT_PROSE_DIR,
  ROLE_FS_WRITE_SCOPE,
  ROLE_IDS,
  ROLE_READ_SCOPE,
  ROLE_WRITE_SCOPE,
  TRUTH_SOURCE_DIRS,
  TRUTH_SOURCE_FILES,
};

/**
 * 解析项目内的墨井相关路径。
 * @param {string} projectRoot 绝对路径（story 项目根）
 */
export function inkwellPaths(projectRoot) {
  const root = path.resolve(projectRoot);
  const join = (...parts) => path.join(root, ...parts);
  return {
    root,
    inkwell: join('墨井'),
    audit: join('墨井', 'audit'),
    gatesLog: join('墨井', 'audit', 'gates.log'),
    decisionsLog: join('墨井', 'audit', 'decisions.log'),
    memoryLog: join('墨井', 'audit', 'memory.log'),
    acks: join('墨井', 'audit', 'acks.json'),
    memory: join('墨井', 'memory'),
    ledger: join('墨井', 'ledger'),
    ledgerMirror: join('墨井', 'ledger', 'mirror'),
    work: join('.inkwell', 'work'),
    staging: join('.inkwell', 'staging'),
    candidates: join('.inkwell', 'candidates'),
    versions: join('.inkwell', 'versions'),
    submitted: join('.inkwell', 'submitted'),
    reading: join('.inkwell', 'reading'),
    readingState: join('.inkwell', 'reading', 'state.json'),
    config: join('墨井', 'config.json'),
    story: {
      file: join('story.md'),
      plot: join('plot'),
      continuity: join('continuity'),
      chapters: join('chapters'),
      characters: join('characters'),
      styleSheet: join('style-sheet.md'),
      outline: join('大纲'),
      settings: join('设定'),
      text: join('正文'),
    },
  };
}

/** 真相源目录的绝对路径列表。 */
export function truthSourceDirs(projectRoot, proseDir = DEFAULT_PROSE_DIR) {
  const paths = inkwellPaths(projectRoot);
  const dirs = [...TRUTH_SOURCE_DIRS];
  if (proseDir && !dirs.includes(proseDir)) dirs.push(proseDir);
  return dirs.map((rel) => path.resolve(paths.root, rel));
}

/**
 * 判断一个绝对路径是否落在真相源目录或真相源单文件内。
 * @returns {{ blocked: boolean, relative: string|null, kind?: string }}
 */
export function classifyWriteTarget(projectRoot, absolutePath, options = {}) {
  const proseDir = options.proseDir || (options.config && options.config.proseDir) || DEFAULT_PROSE_DIR;
  const rel = relativeInside(absolutePath, projectRoot);
  for (const dir of truthSourceDirs(projectRoot, proseDir)) {
    if (isInside(absolutePath, dir)) {
      return { blocked: true, relative: rel, kind: 'truth-dir' };
    }
  }
  const absNorm = normalizePath(absolutePath);
  for (const fileRel of TRUTH_SOURCE_FILES) {
    if (absNorm === normalizePath(path.resolve(projectRoot, fileRel))) {
      return { blocked: true, relative: rel, kind: 'truth-file' };
    }
  }
  return { blocked: false, relative: rel };
}

/**
 * 角色逻辑写集查询（纯前缀包含判断）。
 * 注意：这是逻辑职责查询，不代表 raw fs 放行——raw fs 放行看 canRoleRawFsWrite。
 */
export function isWriteAllowedForRole(projectRoot, roleId, absolutePath) {
  const scope = ROLE_WRITE_SCOPE[roleId];
  if (!scope) return false;
  const abs = path.resolve(absolutePath);
  return scope.some((rel) => isInside(abs, path.resolve(projectRoot, rel)));
}

export { displayPath, isInside, relativeInside, safeResolve };
