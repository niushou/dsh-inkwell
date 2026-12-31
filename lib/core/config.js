/**
 * 配置装载：项目级 墨井/config.json 覆盖插件行配置与默认值。
 * 三层覆盖：DEFAULT_CONFIG → 插件行 config（apply 第二参 / cordis.patch.yml）→ 墨井/config.json。
 * 两种互不相同的「严」：`strict`（阻断档，blocking 是否真的拒绝落盘，默认 true）；
 * `profile`（结构档，细纲契约与英雄之旅阶段卡是否强制，默认 loose，新书由 `inkwell init` 写成 standard）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from './paths.js';
import { ErrorCodes, InkwellError } from './errors.js';
import { sha256Hex } from './ack-store.js';
import { withFileLock, writeFileAtomic } from './fs-atomic.js';

export const DEFAULT_CONFIG = Object.freeze({
  strict: true, // blocking 是否阻断落盘；false = 只告警（但 review 仍需裁决才能晋升）
  root: '.inkwell', // 插件自有工作区（相对项目根，保留兼容键）
  proseDir: 'chapters', // 正文生效稿目录（单层安全相对目录名）
  cliAutoDetect: true, // 是否自动探测 story CLI
  memoryBudgetBytes: 8192, taskPackBudgetTokens: 12000, // L0 记忆层字节预算 / 单章任务包 token 上限
  wordCountTolerance: 0.15, // 字数区间容差（相对 target-words）
  maxParallel: 2, maxDepth: 1, // 并行上限（1..8）/ 委派深度上限（角色不得再委派）
  collaborationMode: 'co-write', // 协作模式：ai-draft / co-write / author-draft
  scoutWebEnabled: false, // scout 角色是否允许联网
  residentBlockBytes: 1536, triggerBlockBytes: 2048, // 首轮常驻块 / 每轮触发块字节上限
  triggerBlockTopK: 4, activeClueLimit: 15, priorChapterTailChars: 1500, // 触发条数 / 活跃伏笔上限 / 前章结尾摘录字数
  outlineContractStrict: false, // 细纲契约：true = vendor blocking 项保持阻断；false = 降为 review_required 先提醒
  heroJourneyRequired: false, // 结构层：true = 细纲必须声明英雄之旅阶段（缺失即阻断）；false = 缺声明只提示
  heroMaxStageJump: 4, // 英雄之旅阶段一次允许前跳的最大阶数（超过记提示）
  ackTtlHours: 168, // 放行凭据默认有效期（小时）
  requireFullCoverage: false, // 兼容保留键：INK-GATE-COVERAGE 现默认固定 review_required，此键不再控制是否升级
  genreStyle: '', // 题材样式包（空 = 自动读取 story.md 的 sub-genre / genre）
  maxRevisionRounds: 3, // 受控编排单章最大修订轮数（超过转作者裁决 NEEDS_HUMAN）
  maxDelegationsPerChapter: 8, // 单章最大委派次数（含自由派单与受控编排，超限拒绝）
  maxRunMinutes: 15, // 单次受控编排最长运行分钟数（超时转作者裁决 NEEDS_HUMAN）
  maxDelegationPromptBytes: 24000, // 单次委派注入后提示词字节上限（超限拒绝并审计）
});

/** 三种可选结构档（与 `strict` 阻断档是两个独立维度）。 */
export const PROFILES = Object.freeze({
  loose: Object.freeze({ outlineContractStrict: false, heroJourneyRequired: false }), // 宽松：结构只提醒，既有书稿零迁移成本
  standard: Object.freeze({ outlineContractStrict: false, heroJourneyRequired: true }), // 标准：阶段卡强制，细纲契约先提醒（新书默认）
  enforced: Object.freeze({ outlineContractStrict: true, heroJourneyRequired: true }), // 严苛：阶段卡强制 + 细纲契约阻断
});

export const PROFILE_NAMES = Object.freeze(Object.keys(PROFILES));
export const PROFILE_LABELS = Object.freeze({ loose: '宽松', standard: '标准', enforced: '严苛', partial: '自定义（细纲阻断·阶段提醒）' });
export const INIT_PROFILE = 'standard';
export const COLLABORATION_MODES = Object.freeze(['ai-draft', 'co-write', 'author-draft']);

function coerceBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1 || value === '1') return true;
  if (value === 'false' || value === 0 || value === '0') return false;
  return fallback;
}

/** 数值夹紧：null/空串/空白串/非数字回退默认值，越界夹到边界；int=true 时取整。 */
function clamp(value, min, max, fallback, int = false) {
  const n = value === null || value === undefined || (typeof value === 'string' && value.trim() === '') ? NaN : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, int ? Math.trunc(n) : n));
}

export function mergeConfig(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    const cur = base[key];
    if (!(key in base) || value === null || value === undefined) continue;
    if (typeof cur === 'number' && typeof value === 'string' && value.trim() === '') continue;
    if (typeof cur === 'boolean') out[key] = coerceBool(value, cur);
    else if (typeof cur === 'number') out[key] = Number.isFinite(Number(value)) ? Number(value) : cur;
    else if (typeof cur === 'string') out[key] = String(value);
  }
  return out;
}

const RESERVED_PROSE_DIRS = new Set([
  '.inkwell', '墨井', '大纲', '设定', 'characters', 'continuity', 'plot', '账本', '追踪',
  'story.md', 'style-sheet.md', 'references', 'node_modules',
]);

/** 单层安全目录名校验（proseDir 禁止绝对路径、路径分隔符、`.`/`..`、隐藏目录与 story 结构保留名）。 */
export function isValidSingleDirName(value) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v || v === '.' || v === '..' || v.startsWith('.') || path.isAbsolute(v) || /[\\/:*?"<>|\x00-\x1f]/.test(v)) return false;
  return !RESERVED_PROSE_DIRS.has(v.toLowerCase()) && !RESERVED_PROSE_DIRS.has(v);
}

const BOOL_KEYS = ['strict', 'cliAutoDetect', 'scoutWebEnabled', 'outlineContractStrict', 'heroJourneyRequired', 'requireFullCoverage'];
const INT_LIMITS = {
  memoryBudgetBytes: [256, 1024 * 1024], taskPackBudgetTokens: [500, 200000], maxParallel: [1, 8], maxDepth: [1, 2],
  residentBlockBytes: [0, 65536], triggerBlockBytes: [0, 65536], triggerBlockTopK: [0, 50], activeClueLimit: [0, 500],
  priorChapterTailChars: [0, 20000], heroMaxStageJump: [1, 12], ackTtlHours: [1, 8760],
  maxRevisionRounds: [1, 10], maxDelegationsPerChapter: [1, 50], maxRunMinutes: [1, 120], maxDelegationPromptBytes: [2048, 200000],
};

export function normalizeConfig(input) {
  const c = mergeConfig(DEFAULT_CONFIG, input || {});
  for (const k of BOOL_KEYS) c[k] = coerceBool(c[k], DEFAULT_CONFIG[k]);
  for (const [k, [min, max]] of Object.entries(INT_LIMITS)) c[k] = clamp(c[k], min, max, DEFAULT_CONFIG[k], true);
  c.wordCountTolerance = clamp(c.wordCountTolerance, 0, 0.5, DEFAULT_CONFIG.wordCountTolerance);
  c.collaborationMode = COLLABORATION_MODES.includes(String(c.collaborationMode)) ? String(c.collaborationMode) : DEFAULT_CONFIG.collaborationMode;
  const root = typeof c.root === 'string' ? c.root.trim().replace(/[\\/]+$/, '') : '';
  c.root = root && !path.isAbsolute(root) ? root : DEFAULT_CONFIG.root;
  c.proseDir = isValidSingleDirName(c.proseDir) ? c.proseDir.trim() : DEFAULT_CONFIG.proseDir;
  const rawGenre = typeof c.genreStyle === 'string' ? c.genreStyle.trim() : '';
  c.genreStyle = rawGenre && rawGenre.length <= 64 && !/[\\/:*?"<>|\x00-\x1f]/.test(rawGenre) ? rawGenre : '';
  return c;
}

export function profileOf(config) {
  const c = config || {};
  const contract = c.outlineContractStrict === true;
  const hero = c.heroJourneyRequired === true;
  if (contract && hero) return 'enforced';
  return hero ? 'standard' : (contract ? 'partial' : 'loose');
}

export function profileSwitches(name) {
  const key = String(name || '').trim();
  if (!PROFILES[key]) throw new InkwellError(ErrorCodes.CONFIG_INVALID, `未知的结构档「${key}」：可选 ${PROFILE_NAMES.join(' / ')}`, { profile: key });
  return { ...PROFILES[key] };
}

export function applyProfile(config, name) {
  return normalizeConfig({ ...(config || {}), ...profileSwitches(name) });
}

export function readConfigFile(projectRoot) {
  const file = inkwellPaths(projectRoot).config;
  if (!fs.existsSync(file)) return { file, data: {}, exists: false, error: null, sha256: null };
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('顶层不是对象');
    return { file, data, exists: true, error: null, sha256: sha256Hex(raw) };
  } catch (err) {
    return { file, data: null, exists: true, error: err.message, sha256: null };
  }
}

function checkExpectedSha(read, expectedSha256) {
  if (expectedSha256 === undefined || expectedSha256 === null || read.sha256 === expectedSha256) return;
  throw new InkwellError(ErrorCodes.CONFIG_CONFLICT, '墨井/config.json 在读取后已被他人修改，请刷新后重试（CONFIG_CONFLICT）', { expectedSha256, actualSha256: read.sha256 });
}

/** 落盘结构档：锁内保留文件里其它键，原子写入；损坏文件拒绝覆盖。 */
export function saveProfile(projectRoot, name, { expectedSha256 } = {}) {
  const switches = profileSwitches(name);
  const file = inkwellPaths(projectRoot).config;
  return withFileLock(file, () => {
    const read = readConfigFile(projectRoot);
    if (read.error) throw new InkwellError(ErrorCodes.CONFIG_INVALID, `墨井/config.json 无法解析（${read.error}），请先手工修好再切档`, { file: read.file });
    checkExpectedSha(read, expectedSha256);
    const before = profileOf(normalizeConfig(read.data));
    writeFileAtomic(read.file, `${JSON.stringify({ ...read.data, ...switches }, null, 2)}\n`);
    return { file: read.file, before, after: name, changes: switches };
  });
}

/** 合并补丁到 墨井/config.json（锁内原子写，保留未知手写备注键；未知墨井配置键抛 CONFIG_INVALID 防笔误静默丢弃）。 */
export function saveConfigPatch(projectRoot, patch, { expectedSha256 } = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new InkwellError(ErrorCodes.CONFIG_INVALID, '配置补丁必须是对象');
  }
  const unknown = Object.keys(patch).filter((k) => !(k in DEFAULT_CONFIG));
  if (unknown.length > 0) throw new InkwellError(ErrorCodes.CONFIG_INVALID, `未知配置键：${unknown.join('、')}`, { unknown });
  const file = inkwellPaths(projectRoot).config;
  return withFileLock(file, () => {
    const read = readConfigFile(projectRoot);
    if (read.error) throw new InkwellError(ErrorCodes.CONFIG_INVALID, `墨井/config.json 无法解析（${read.error}），拒绝覆盖`, { file: read.file });
    checkExpectedSha(read, expectedSha256);
    writeFileAtomic(read.file, `${JSON.stringify({ ...read.data, ...patch }, null, 2)}\n`);
    return { file: read.file, changes: { ...patch }, config: loadConfig(projectRoot, {}) };
  });
}

export function loadConfig(projectRoot, pluginConfig = {}) {
  const read = readConfigFile(projectRoot);
  const merged = normalizeConfig(mergeConfig(mergeConfig(DEFAULT_CONFIG, pluginConfig), read.data || {}));
  merged._profile = profileOf(merged);
  merged._sources = { pluginConfig: Boolean(pluginConfig && Object.keys(pluginConfig).length), fileConfig: read.error ? 'parse-error' : read.exists };
  merged._fileError = read.error;
  return merged;
}
