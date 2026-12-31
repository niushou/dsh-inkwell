/**
 * 细纲契约门禁：把 story-long-write vendor 的 check-outline-contract.js 接进墨井判定链。
 *
 * 口径统一：
 *   1. 文件名：vendor 只认 `大纲/细纲_第0*N章*.md`（单章或范围文件）；墨井的 findOutline 也认
 *      `大纲/细纲_第NNN章.md`。两者交集 = `细纲_第NNN章.md`，因此优先用 vendor 口径解析。
 *   2. 严重度映射：vendor 的 blocking 在**默认（宽松）**模式下降为 review_required——
 *      先提醒、不阻断写作推进；只有 config.outlineContractStrict=true 才保持 blocking。
 *      advisory 一律保持 advisory。该映射由 resolveGateLevel 统一裁决（chain.js）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { OH_SCRIPTS, runOhScript } from './oh-runner.js';
import { inkwellPaths } from '../core/paths.js';
import { isInside, assertRealInside } from '../core/fs-safe.js';
import { chapterOutlineCandidates } from '../ledger/outline-files.js';

/** vendor 检查项 → 墨井规则号 */
export const OUTLINE_RULE_IDS = Object.freeze({
  'outline.readable': 'INK-OUTLINE-001',
  'outline.intent-fields-substantive': 'INK-OUTLINE-002',
  'outline.wordcount-target': 'INK-OUTLINE-003',
  'outline.required-fields': 'INK-OUTLINE-004',
  'outline.subsections': 'INK-OUTLINE-005',
  'outline.five-act': 'INK-OUTLINE-006',
  'outline.plotpoint-table': 'INK-OUTLINE-007',
  'outline.setting-refs-exist': 'INK-OUTLINE-008',
  'outline.chapter-slice-found': 'INK-OUTLINE-009',
});

export function outlineRuleId(vendorId) {
  return OUTLINE_RULE_IDS[vendorId] || 'INK-OUTLINE-000';
}

/**
 * 定位本章细纲要交给 vendor 脚本的文件。
 * 优先显式 outlinePath → vendor 口径（大纲/细纲_第0NN章*.md）→ 墨井口径（findOutline）。
 * @returns {{ file: string, source: 'explicit'|'vendor-convention'|'inkwell-convention' } | null}
 */
export function resolveOutlineFile(projectRoot, chapter, outlinePath) {
  const rootAbs = projectRoot ? path.resolve(projectRoot) : null;
  if (outlinePath) {
    const abs = rootAbs ? path.resolve(rootAbs, String(outlinePath)) : path.resolve(String(outlinePath));
    let allowed = !rootAbs || isInside(abs, rootAbs);
    if (allowed && rootAbs) {
      try { assertRealInside(rootAbs, abs); } catch { allowed = false; }
    }
    // 显式路径越出项目根（含 junction 逃逸）一律拒绝读取，也不静默换用别章细纲
    if (!allowed) return null;
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        return { file: abs, source: 'explicit', ambiguousOutline: false, candidates: [abs] };
      }
    } catch { /* 落回按章号精确匹配 */ }
  }
  if (rootAbs && chapter !== undefined && chapter !== null && chapter !== '' && Number.isFinite(Number(chapter))) {
    const dir = inkwellPaths(rootAbs).story.outline || path.join(rootAbs, '大纲');
    const { matches, ambiguousOutline } = chapterOutlineCandidates(dir, Number(chapter));
    if (matches.length > 0) {
      return {
        file: matches[0].file,
        source: matches[0].source,
        ambiguousOutline,
        candidates: matches.map((m) => m.file),
      };
    }
  }
  return null;
}

function relLocation(projectRoot, file) {
  if (!projectRoot || !file) return file || '';
  const rel = path.relative(projectRoot, file);
  return rel && !rel.startsWith('..') ? rel.replace(/\\/g, '/') : file;
}

/** vendor check → 墨井 finding（严重度映射留给 chain 的 resolveGateLevel） */
export function mapVendorCheck(check, { file, projectRoot, strict = false } = {}) {
  const severity = check.severity === 'blocking' ? 'blocking' : 'advisory';
  return {
    ruleId: outlineRuleId(check.id),
    vendorId: check.id,
    gate: severity,
    category: 'outline',
    location: relLocation(projectRoot, file),
    evidence: String(check.evidence ?? ''),
    issue: `细纲契约未过：${check.evidence ?? check.id}${check.expected ? `（期望：${check.expected}）` : ''}`,
    fix: check.repair || '按细纲模板补齐字段后重新提交',
    strict,
  };
}

const contractCache = new Map();
const CONTRACT_CACHE_MAX = 32;

function statStamp(p) {
  try {
    const st = fs.statSync(p, { bigint: true });
    if (st.isDirectory()) {
      const names = fs.readdirSync(p).sort();
      return `${st.mtimeNs}:${st.size}:${names.join(',')}`;
    }
    return `${st.mtimeNs}:${st.size}`;
  } catch {
    return 'absent';
  }
}

/**
 * verify 只依赖：细纲正文 + 正文目录里是否存在对应章节文件 + 细纲引用路径是否存在。
 * 用细纲文件戳 + 书根及其标准子目录（正文/设定/大纲/chapters/characters/continuity）的目录戳做记忆化键，
 * 任一目录增删文件都会改变目录戳而使缓存失效。
 */
function contractCacheKey(projectRoot, file, strict) {
  const parent = path.dirname(file);
  const bookRoot = path.basename(parent) === '大纲' ? path.dirname(parent) : parent;
  const dirs = ['', '正文', '设定', '大纲', 'chapters', 'characters', 'continuity'].map((d) => statStamp(path.join(bookRoot, d)));
  return [path.resolve(file), statStamp(file), strict ? 'strict' : 'lenient', bookRoot, ...dirs].join('\u0001');
}

/**
 * 运行细纲契约检查。
 * @returns {Promise<{ ran: boolean, file: string|null, source: string|null, status: 'pass'|'warn'|'fail'|'skipped'|'unavailable', findings: object[], error?: string }>}
 */
export async function evaluateOutlineContract({ projectRoot, chapter, outlinePath, strict: contractStrict = false, timeoutMs } = {}) {
  const resolved = resolveOutlineFile(projectRoot, chapter, outlinePath);
  if (!resolved) {
    return { ran: false, file: null, source: null, status: 'skipped', findings: [] };
  }
  const key = contractCacheKey(projectRoot, resolved.file, contractStrict);
  const cached = contractCache.get(key);
  if (cached) {
    return { ...cached, findings: cached.findings.map((f) => ({ ...f })) };
  }
  const args = ['--json', resolved.file];
  if (contractStrict) args.push('--strict');
  const r = await runOhScript(OH_SCRIPTS.outlineContract, args, { cwd: projectRoot || process.cwd(), timeoutMs: timeoutMs ?? 45000 });
  if (!r.ok || r.raw === null || r.raw === undefined) {
    return {
      ran: false,
      file: resolved.file,
      source: resolved.source,
      status: 'unavailable',
      findings: [],
      error: r.error || `check-outline-contract 退出码 ${r.code}`,
    };
  }
  const report = Array.isArray(r.raw) ? r.raw[0] : r.raw;
  const checks = Array.isArray(report && report.checks) ? report.checks : [];
  const findings = checks
    .filter((check) => check && check.ok === false)
    .map((check) => mapVendorCheck(check, { file: resolved.file, projectRoot, strict: contractStrict }));
  const status = report && typeof report.status === 'string' ? report.status : (findings.length ? 'warn' : 'pass');
  const result = { ran: true, file: resolved.file, source: resolved.source, status, findings, report };
  contractCache.set(key, result);
  while (contractCache.size > CONTRACT_CACHE_MAX) contractCache.delete(contractCache.keys().next().value);
  return { ...result, findings: findings.map((f) => ({ ...f })) };
}
