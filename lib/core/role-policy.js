/**
 * 角色与目录权限单一可执行事实源（纯 ESM，零依赖）：`墨井/` 为作者可见配置/记忆/账本镜像/审计凭据，`.inkwell/` 为插件内部运行区。
 * `ROLE_FS_WRITE_SCOPE` 为 raw fs 真实可写前缀；`ROLE_WRITE_SCOPE` 为逻辑职责写集（真相源与控制文件只能经受控工具/事务写入）。
 */
import path from 'node:path';
import { isInside, normalizePath, relativeInside, toPosix } from './fs-safe.js';

const list = (s) => Object.freeze(s.split(' '));
const table = (rows) => Object.freeze(Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, list(v)])));

export const TRUTH_SOURCE_DIRS = Object.freeze([
  'chapters', '正文', '大纲', '设定', 'characters', 'continuity', 'plot', '账本', '追踪', '墨井/memory', '墨井/ledger',
]);
export const TRUTH_SOURCE_FILES = Object.freeze(['story.md', 'style-sheet.md', '墨井/config.json', '墨井/audit/acks.json']);
/** guardRoleScope 与 guardWriteIntent 的历史分工边界（这些目录由 guardRoleScope 交 guardWriteIntent 出“真相源目录”文案）。 */
export const LEGACY_GUARD_TRUTH_DIRS = Object.freeze(['正文', '设定', '大纲', '账本', '追踪', '墨井/memory', '墨井/ledger']);
/** 控制文件与仅事务可写目录：任何 raw fs 工具一律拒绝，也不走角色逻辑写集放行。 */
export const CONTROL_FILES = Object.freeze([
  '墨井/audit/acks.json', '墨井/audit/acks.json.lock', '墨井/config.json', '墨井/config.json.lock', '墨井/ledger/.commit.lock',
]);
export const CONTROL_DIRS = Object.freeze(['.inkwell/versions', '.inkwell/candidates', '.inkwell/submitted', '.inkwell/cache', '.inkwell/memory-inbox', '.inkwell/proposals', '墨井/cache']);
export const STAGING_DIR = '.inkwell/staging';
export const WORK_ROOT = '.inkwell/work';
export const CANDIDATES_DIR = '.inkwell/candidates';
export const VERSIONS_DIR = '.inkwell/versions';
export const SUBMITTED_DIR = '.inkwell/submitted';
export const DEFAULT_PROSE_DIR = 'chapters';

/** raw fs 写白名单（相对项目根目录前缀，含相等）。 */
export const ROLE_FS_WRITE_SCOPE = table({
  'inkwell-chief': '.inkwell/work .inkwell/staging',
  'inkwell-writer': '.inkwell/staging .inkwell/work/writer',
  'inkwell-architect': '.inkwell/staging .inkwell/work/architect',
  'inkwell-characterizer': '.inkwell/staging .inkwell/work/characterizer',
  'inkwell-scout': '参考资料 .inkwell/work/scout',
  'inkwell-continuity': '.inkwell/work/continuity',
  'inkwell-lint': '.inkwell/work/lint',
  'inkwell-keeper': '.inkwell/work/keeper',
});

/** 角色逻辑写集（能力职责描述，不等于 raw fs 放行）。 */
export const ROLE_WRITE_SCOPE = table({
  'inkwell-chief': '墨井/audit .inkwell/work .inkwell/staging',
  'inkwell-writer': '.inkwell/staging .inkwell/work/writer',
  'inkwell-architect': '大纲 设定 .inkwell/staging .inkwell/work/architect',
  'inkwell-characterizer': 'characters 设定/角色 .inkwell/staging .inkwell/work/characterizer',
  'inkwell-scout': '参考资料 .inkwell/work/scout',
  'inkwell-continuity': '.inkwell/work/continuity',
  'inkwell-lint': '.inkwell/work/lint',
  'inkwell-keeper': '账本 追踪 墨井/audit 墨井/memory 墨井/ledger .inkwell/work/keeper',
});

/** 角色可读项目路径范围（'*' 表示除 `墨井/memory` 外全项目可读；记忆只能经 inkwell_memory_search 四视投影）。 */
export const ROLE_READ_SCOPE = table({
  'inkwell-chief': '*',
  'inkwell-writer': 'chapters 正文 大纲 设定 characters continuity plot story.md style-sheet.md 参考资料 .inkwell/staging .inkwell/work',
  'inkwell-architect': 'chapters 正文 大纲 设定 characters continuity plot story.md style-sheet.md 参考资料 .inkwell/staging .inkwell/work',
  'inkwell-characterizer': 'characters 设定 chapters 正文 大纲 continuity story.md style-sheet.md .inkwell/staging .inkwell/work',
  'inkwell-scout': '参考资料 大纲 设定 characters chapters 正文 story.md style-sheet.md .inkwell/work',
  'inkwell-continuity': 'chapters 正文 大纲 characters 设定 continuity plot 追踪 墨井/ledger story.md style-sheet.md .inkwell/staging .inkwell/work',
  'inkwell-lint': 'chapters 正文 大纲 characters 设定 continuity plot story.md style-sheet.md .inkwell/staging .inkwell/work',
  'inkwell-keeper': 'chapters 正文 大纲 设定 characters continuity plot 账本 追踪 story.md style-sheet.md 墨井/ledger .inkwell/work',
});

const BASE_MODEL_TOOLS = Object.freeze([
  'inkwell_doctor', 'inkwell_context_pack', 'inkwell_gate_check', 'inkwell_structure_report',
  'inkwell_memory_search', 'inkwell_memory_propose', 'inkwell_decision_record',
]);
const model = (...extra) => Object.freeze([...BASE_MODEL_TOOLS, ...extra]);

/** 模型工具白名单（与受控工具入口对应；raw fs 与裁决永不由此下放）。 */
export const ROLE_TOOL_ALLOWLIST = Object.freeze({
  'inkwell-chief': model(
    'inkwell_submit_chapter', 'inkwell_submit_outline', 'inkwell_submit_setting', 'inkwell_chapter_commit',
    'inkwell_run_chapter', 'inkwell_review_submit',
  ),
  'inkwell-writer': model('inkwell_submit_chapter'),
  'inkwell-architect': model('inkwell_submit_outline', 'inkwell_submit_setting'),
  'inkwell-characterizer': model('inkwell_submit_setting'),
  'inkwell-scout': model(), 'inkwell-continuity': model(), 'inkwell-lint': model(),
  'inkwell-keeper': model('inkwell_chapter_commit'),
});

/** 各角色 preset 允许继承的宿主工具名（用于 preset 内 dsh-tool-registry-native 的真实 allow 白名单）。 */
const BASE_HOST_TOOL_ALLOWLIST = Object.freeze([
  'apply_patch', 'edit', 'glob', 'grep', 'read', 'read_image', 'skill', 'write',
]);
const host = (extra) => (extra ? Object.freeze([...BASE_HOST_TOOL_ALLOWLIST, extra]) : BASE_HOST_TOOL_ALLOWLIST);

export const ROLE_HOST_TOOLS = Object.freeze({
  'inkwell-chief': host('todo_write'), 'inkwell-architect': host(), 'inkwell-characterizer': host(),
  'inkwell-scout': host(), 'inkwell-writer': host(), 'inkwell-continuity': host(),
  'inkwell-lint': host(), 'inkwell-keeper': host(),
});

/** chief 专属的 7 个受控委派工具（其 agentPreset 由 cordis.patch.yml 钉死）。 */
export const CHIEF_DELEGATION_TOOLS = Object.freeze([
  'inkwell_architect', 'inkwell_characterizer', 'inkwell_scout', 'inkwell_writer',
  'inkwell_continuity', 'inkwell_lint', 'inkwell_keeper',
]);

/** 单一可见性推导：ROLE_TOOL_ALLOWLIST ∪ 宿主白名单 ∪ chief 委派工具。 */
export function allowedToolNamesForRole(roleId) {
  if (!isKnownRole(roleId)) return [];
  const delegation = roleId === 'inkwell-chief' ? CHIEF_DELEGATION_TOOLS : [];
  return [...new Set([...(ROLE_TOOL_ALLOWLIST[roleId] || []), ...(ROLE_HOST_TOOLS[roleId] || []), ...delegation])].sort();
}

/** `.inkwell/staging/` 草稿文件按角色前缀区分所有权（未列出的角色如 chief/scout 豁免）。 */
export const STAGING_ROLE_PREFIXES = Object.freeze({
  'inkwell-writer': Object.freeze(['chapter-']),
  'inkwell-architect': Object.freeze(['outline-']),
  'inkwell-characterizer': Object.freeze(['character-']),
});

/** 检查 raw fs 写入 staging 文件名是否符合角色前缀约定；返回 {ok, reason?}。 */
export function checkStagingOwnership(roleId, relPath) {
  const rel = toPosix(String(relPath || '')).replace(/^\.\//, '');
  if (!rel.startsWith(`${STAGING_DIR}/`)) return { ok: true };
  const prefixes = STAGING_ROLE_PREFIXES[roleId];
  if (!prefixes) return { ok: true };
  const base = path.posix.basename(rel);
  if (prefixes.some((p) => base.startsWith(p))) return { ok: true };
  return {
    ok: false,
    reason: `staging 草稿文件名须以 ${prefixes.join(' / ')} 开头（角色 ${roleId} 的所有权前缀），避免与其它角色草稿互相覆盖：${base}`,
  };
}

export const ROLE_DUTIES = Object.freeze({
  'inkwell-chief': '主编统筹：优先用 inkwell_run_chapter 受控编排，自由派单须附审校回执并过门禁；不亲自替作者放行',
  'inkwell-architect': '架构与细纲：产出阶段卡细纲（经 inkwell_submit_outline 受控提交）与设定',
  'inkwell-characterizer': '角色设计：角色卡经 inkwell_submit_setting 受控写入 characters/',
  'inkwell-scout': '资料侦察：整理参考资料与考据笔记，默认不联网',
  'inkwell-writer': '正文执笔：只写草稿暂存区，经 inkwell_submit_chapter 提交',
  'inkwell-continuity': '连续性审校：只读正文与账本做交叉核验，回执返回结论',
  'inkwell-lint': '文风与结构审校：只读正文做文风/AI 腔/结构审校，回执返回结论',
  'inkwell-keeper': '账本核对：审查账本来源与一致性、协调提交，不裸写真相源',
});

export const ROLE_IDS = Object.freeze(Object.keys(ROLE_FS_WRITE_SCOPE));

export function isKnownRole(roleId) {
  return typeof roleId === 'string' && Object.prototype.hasOwnProperty.call(ROLE_FS_WRITE_SCOPE, roleId);
}

/** 判断项目相对路径（POSIX）是否位于给定前缀列表内。 */
export function relUnderAnyPrefix(relPosix, prefixes) {
  const rel = String(relPosix || '').replace(/^\/+/, '');
  if (!rel) return false;
  return prefixes.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`));
}

/** 校验并规范化单文件相对路径（防 `..`、绝对路径、盘符与反斜杠混淆）。 */
export function normalizeRelPath(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const raw = value.trim().replace(/\\/g, '/');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null;
  const segments = raw.split('/').filter((s) => s.length > 0);
  if (segments.some((s) => s === '.' || s === '..')) return null;
  return segments.join('/');
}

const sameAbs = (a, b) => normalizePath(a) === normalizePath(b);
const underAny = (abs, projectRoot, rels) => rels.some((rel) => isInside(abs, path.resolve(projectRoot, rel)));

export function isTruthSourcePath(projectRoot, absolutePath, proseDir = DEFAULT_PROSE_DIR) {
  const abs = path.resolve(absolutePath);
  if (underAny(abs, projectRoot, TRUTH_SOURCE_DIRS)) return true;
  if (proseDir && proseDir !== DEFAULT_PROSE_DIR && isInside(abs, path.resolve(projectRoot, proseDir))) return true;
  return TRUTH_SOURCE_FILES.some((f) => sameAbs(abs, path.resolve(projectRoot, f)));
}

/** 是否命中仅事务/受控代码可写的控制文件与控制目录（acks.json、config.json、快照、候选稿）。 */
export function isProtectedControlFile(projectRoot, absolutePath) {
  const abs = path.resolve(absolutePath);
  return CONTROL_FILES.some((f) => sameAbs(abs, path.resolve(projectRoot, f))) || underAny(abs, projectRoot, CONTROL_DIRS);
}

export function classifyControlTarget(projectRoot, absolutePath) {
  const abs = path.resolve(absolutePath);
  const relative = relativeInside(abs, projectRoot) || toPosix(abs);
  if (!isProtectedControlFile(projectRoot, abs)) return { blocked: false, relative, reason: null };
  return {
    blocked: true,
    relative,
    reason: `受保护控制文件/事务目录（${relativeInside(abs, projectRoot) || abs}）禁止原始文件工具直接写入，只能由墨井事务或作者 CLI 操作`,
  };
}

/** raw fs 角色写权限（不含受控工具写集；真相源与控制文件恒 false）。 */
export function canRoleRawFsWrite(projectRoot, roleId, absolutePath) {
  if (!isKnownRole(roleId)) return false;
  if (isProtectedControlFile(projectRoot, absolutePath)) return false;
  if (isTruthSourcePath(projectRoot, absolutePath)) return false;
  const abs = path.resolve(absolutePath);
  return ROLE_FS_WRITE_SCOPE[roleId].some((rel) => isInside(abs, path.resolve(projectRoot, rel)));
}

export function canRoleReadPath(projectRoot, roleId, absolutePath) {
  if (!isKnownRole(roleId)) return false;
  const rel = relativeInside(absolutePath, projectRoot);
  if (rel === null) return false;
  if (rel === '') return true;
  const relPosix = toPosix(rel);
  if (/^墨井\/memory(?:\/|$)/i.test(relPosix)) return false;
  if (/^\.inkwell\/memory-inbox(?:\/|$)/i.test(relPosix)) return false;
  if (/^\.inkwell\/proposals(?:\/|$)/i.test(relPosix)) return false;
  const scope = ROLE_READ_SCOPE[roleId];
  return scope.includes('*') || relUnderAnyPrefix(relPosix, scope);
}
