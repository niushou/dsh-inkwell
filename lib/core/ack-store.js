/**
 * 人类放行凭据（ack）存储与严格匹配。
 *
 * 红线：
 *   · 模型工具绝不调用本模块写入；只有作者 CLI 与人类斜杠命令走 issueAuthorAck。
 *   · 只允许 scope='finding'（默认，须匹配 fingerprint）与 scope='chapter'；
 *     'project'、'chapter:N'、未知 scope、by !== 'author'、缺 chapter/candidateSha256/reason 一律 ACK_INVALID。
 *   · 命中必须同时满足：ruleId 相同 + scope 合法 + chapter 相同 + candidateSha256 等于当前候选稿内容 SHA256
 *     +（finding 时 fingerprint 相同）+ 未过期（now < expiresAt）。草稿改一个字节旧 ack 即失效。
 *   · acks.json 损坏抛 ACK_STORE_CORRUPT，绝不返回 [] 后在下次写入时清空旧凭据。
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { inkwellPaths } from './paths.js';
import { ErrorCodes, InkwellError } from './errors.js';
import { toPosix } from './fs-safe.js';
import { withFileLock, writeFileAtomic } from './fs-atomic.js';
import { isProtectedControlFile } from './role-policy.js';

export { isProtectedControlFile };

export const DEFAULT_ACK_TTL_HOURS = 168;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export function sha256Hex(textOrBuffer) {
  return crypto.createHash('sha256')
    .update(textOrBuffer, typeof textOrBuffer === 'string' ? 'utf8' : undefined)
    .digest('hex');
}

export function isSha256(value) {
  return typeof value === 'string' && SHA256_RE.test(value);
}

export function normalizeLocation(value) {
  return toPosix(value == null ? '' : String(value)).replace(/\s+/g, ' ').trim();
}

function stepOf(finding) {
  return String(finding.stepId || finding.step || '');
}

export function findingFingerprint(finding, chapter) {
  const ch = chapter !== undefined && chapter !== null
    ? chapter
    : (finding.chapter !== undefined && finding.chapter !== null ? finding.chapter : '');
  const evidence = typeof finding.evidence === 'string'
    ? finding.evidence
    : JSON.stringify(finding.evidence ?? '');
  return sha256Hex([
    String(finding && finding.ruleId || ''),
    stepOf(finding || {}),
    String(ch),
    normalizeLocation(finding && finding.location),
    evidence,
  ].join('\0'));
}

function corrupt(message, cause) {
  return new InkwellError(ErrorCodes.ACK_STORE_CORRUPT, message, cause ? { cause: String(cause) } : {});
}

const acksReadCache = new Map();

function fileStampOf(file) {
  try {
    const st = fs.statSync(file, { bigint: true });
    return `${st.mtimeNs}:${st.size}`;
  } catch {
    return 'absent';
  }
}

/**
 * 严格读取 ack 存储。
 * 仅 ENOENT 返回 []；JSON 解析失败、结构非数组/非含数组字段对象、条目非对象一律抛 ACK_STORE_CORRUPT。
 * 兼容历史裸数组、`{acks:[...]}` 与现行 `{schema_version:1, entries:[...]}` 的只读解析（策略合法性在匹配时逐条判）。
 * 结果按「文件路径 + 文件戳（mtime+size）」记忆化：门禁链每次评估都要读它，文件未变时零重复 IO。
 */
export function loadAcksStrict(projectRoot) {
  const file = inkwellPaths(projectRoot).acks;
  const key = `${file}\u0001${fileStampOf(file)}`;
  const cached = acksReadCache.get(key);
  if (cached) return cached.slice();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      acksReadCache.set(key, []);
      return [];
    }
    throw corrupt(`放行凭据文件读取失败：${err && err.message ? err.message : String(err)}`, err);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw corrupt(`放行凭据文件 JSON 损坏（拒绝覆盖原文件）：${err.message}`, err);
  }
  let list = null;
  if (Array.isArray(parsed)) list = parsed;
  else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)) list = parsed.entries;
  else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.acks)) list = parsed.acks;
  if (!list) {
    throw corrupt('放行凭据文件结构不合法（顶层必须是数组或含 entries 数组的对象）');
  }
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw corrupt('放行凭据条目不是合法对象');
    }
  }
  acksReadCache.set(key, list);
  while (acksReadCache.size > 64) acksReadCache.delete(acksReadCache.keys().next().value);
  return list.slice();
}

function isAckExpired(ack, now = Date.now()) {
  if (!ack || ack.expiresAt === undefined || ack.expiresAt === null || ack.expiresAt === '') return true;
  const ms = typeof ack.expiresAt === 'number' ? ack.expiresAt : new Date(ack.expiresAt).getTime();
  return !Number.isFinite(ms) || !(now < ms);
}

export { isAckExpired };

function parseChapter(value) {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 1 ? value : null;
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) return Number(value.trim());
  return null;
}

function parseExpiresAt(value, now, ttlHours) {
  if (value !== undefined && value !== null && value !== '') {
    const ms = typeof value === 'number' ? value : new Date(value).getTime();
    if (!Number.isFinite(ms) || !(ms > now)) {
      throw new InkwellError(ErrorCodes.ACK_INVALID, 'expiresAt 必须是未来的有效时间');
    }
    return new Date(ms).toISOString();
  }
  const hours = Number(ttlHours);
  const validHours = Number.isFinite(hours) && hours > 0 && hours <= 8760 ? hours : DEFAULT_ACK_TTL_HOURS;
  return new Date(now + validHours * 3600_000).toISOString();
}

/**
 * 校验并规范化一条新 ack（任何违规同步抛 ACK_INVALID）。
 */
export function validateNewAck(ack, { ttlHours = DEFAULT_ACK_TTL_HOURS, now = Date.now() } = {}) {
  if (!ack || typeof ack !== 'object' || Array.isArray(ack)) {
    throw new InkwellError(ErrorCodes.ACK_INVALID, 'ack 必须是对象');
  }
  const ruleId = typeof ack.ruleId === 'string' ? ack.ruleId.trim() : '';
  if (!ruleId) throw new InkwellError(ErrorCodes.ACK_INVALID, 'ack 缺少 ruleId');
  const reason = typeof ack.reason === 'string' ? ack.reason.trim() : '';
  if (!reason) throw new InkwellError(ErrorCodes.ACK_INVALID, 'ack 缺少非空放行理由 reason');
  if (ack.by !== undefined && ack.by !== 'author') {
    throw new InkwellError(ErrorCodes.ACK_INVALID, `放行凭据只能由作者签发（by 必须为 'author'，收到 ${String(ack.by)}）`);
  }
  const scope = ack.scope === undefined ? 'finding' : ack.scope;
  if (scope !== 'finding' && scope !== 'chapter') {
    throw new InkwellError(ErrorCodes.ACK_INVALID, `非法 scope「${String(ack.scope)}」：只允许 finding 或 chapter（project 永久放行已废除）`, { scope: ack.scope });
  }
  const chapter = parseChapter(ack.chapter);
  if (chapter === null) {
    throw new InkwellError(ErrorCodes.ACK_INVALID, 'ack 必须指定正整数 chapter');
  }
  const sha = typeof ack.candidateSha256 === 'string' ? ack.candidateSha256.trim().toLowerCase() : '';
  if (!isSha256(sha)) {
    throw new InkwellError(ErrorCodes.ACK_INVALID, 'ack 必须绑定当前候选稿内容的 64 位十六进制 candidateSha256');
  }
  let fingerprint = null;
  if (scope === 'finding') {
    const fp = typeof ack.fingerprint === 'string' && ack.fingerprint.trim()
      ? ack.fingerprint.trim().toLowerCase()
      : (ack.finding && typeof ack.finding === 'object' ? findingFingerprint(ack.finding, chapter) : '');
    if (!isSha256(fp)) {
      throw new InkwellError(ErrorCodes.ACK_INVALID, 'scope=finding 时必须提供有效的 fingerprint（64 位十六进制）');
    }
    fingerprint = fp;
  }
  const expiresAt = parseExpiresAt(ack.expiresAt, now, ack.ttlHours !== undefined ? ack.ttlHours : ttlHours);
  const createdAt = new Date(now).toISOString();
  const entry = {
    ackId: typeof ack.ackId === 'string' && ack.ackId.trim() ? ack.ackId.trim() : crypto.randomUUID(),
    ruleId,
    scope,
    chapter,
    fingerprint,
    candidateSha256: sha,
    reason,
    by: 'author',
    channel: ack.channel === 'slash' ? 'slash' : 'cli',
    createdAt,
    expiresAt,
  };
  if (ack.authorLabel !== undefined && String(ack.authorLabel).trim()) {
    entry.authorLabel = String(ack.authorLabel).trim();
  }
  return entry;
}

function entryIdentity(e) {
  return [
    String(e && e.ruleId || ''),
    String(e && e.scope || ''),
    String(e && Number(e.chapter)),
    String(e && e.candidateSha256 || '').toLowerCase(),
    String(e && e.fingerprint || '').toLowerCase(),
  ].join('|');
}

/** 在文件锁内读-改-写原子落盘；存储损坏时直接抛错且不碰原文件。 */
export function saveAckAtomic(projectRoot, ack, options = {}) {
  const entry = validateNewAck(ack, options);
  const file = inkwellPaths(projectRoot).acks;
  return withFileLock(file, () => {
    const list = loadAcksStrict(projectRoot);
    const id = entryIdentity(entry);
    const next = list.filter((item) => entryIdentity(item) !== id);
    next.push(entry);
    writeFileAtomic(file, `${JSON.stringify({ schema_version: 1, entries: next }, null, 2)}\n`);
    return entry;
  });
}

/** 人类通道（CLI / 斜杠命令）签发入口：强制 by:'author'。 */
export function issueAuthorAck(projectRoot, input, options = {}) {
  const channel = options.channel || (input && input.channel);
  return saveAckAtomic(projectRoot, {
    ...(input || {}),
    ...(channel ? { channel } : {}),
    by: 'author',
  }, options);
}

function scopeMatchesStrict(ack, finding, ctx, now) {
  if (!ack || typeof ack !== 'object') return false;
  if (ack.ruleId !== finding.ruleId) return false;
  if (ack.by !== 'author') return false;
  if (typeof ack.reason !== 'string' || !ack.reason.trim()) return false;
  if (ack.scope !== 'finding' && ack.scope !== 'chapter') return false;
  if (ctx.chapter === undefined || ctx.chapter === null || ctx.chapter === '') return false;
  const ctxCh = Number(ctx.chapter);
  if (!Number.isInteger(ctxCh)) return false;
  const ackCh = typeof ack.chapter === 'number'
    ? ack.chapter
    : (typeof ack.chapter === 'string' && /^[1-9]\d*$/.test(ack.chapter.trim()) ? Number(ack.chapter.trim()) : NaN);
  if (!Number.isInteger(ackCh) || ackCh !== ctxCh) return false;
  if (!isSha256(ack.candidateSha256) || !isSha256(ctx.contentSha256)) return false;
  if (ack.candidateSha256.toLowerCase() !== ctx.contentSha256.toLowerCase()) return false;
  if (isAckExpired(ack, now)) return false;
  if (ack.scope === 'finding') {
    if (typeof ack.fingerprint !== 'string' || !isSha256(ack.fingerprint)) return false;
    return ack.fingerprint.toLowerCase() === findingFingerprint(finding, ctxCh);
  }
  return true;
}

/** 找到第一条有效命中凭据（无命中返回 null；绝不兜底放行）。 */
export function findValidAck(finding, acks, ctx = {}) {
  if (!finding || !finding.ruleId || !ctx || !isSha256(ctx.contentSha256)) return null;
  const now = ctx.now !== undefined ? ctx.now : Date.now();
  return (Array.isArray(acks) ? acks : []).find((a) => scopeMatchesStrict(a, finding, ctx, now)) || null;
}
