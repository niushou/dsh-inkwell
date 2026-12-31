/**
 * 冲突检测与时序覆盖。
 *
 * M0 只做「检测 + 标 disputed + 入裁决队列」，不自动合并——
 * 合并是作者的决定（铁律 3：模型不能自批）。
 */
import { searchRecords } from './keyword.js';

/**
 * 找出与既有记录冲突的新记录。
 * 同 scope + 同 kind + 同断言 = 真正的重复；
 * 同 scope + 同 kind + 同主题但断言不同 = 可能是时序覆盖（更新）。
 */
export function detectConflicts(records, candidate) {
  const conflicts = [];
  for (const existing of records || []) {
    if (existing.id === candidate.id) continue;
    if (!existing.scope || !candidate.scope) continue;
    if (existing.scope.level !== candidate.scope.level) continue;
    if (existing.scope.value !== candidate.scope.value) continue;
    if (existing.kind !== candidate.kind) continue;

    if (String(existing.assertion).trim() === String(candidate.assertion).trim()) {
      conflicts.push({ type: 'duplicate', with: existing.id, record: existing });
      continue;
    }
    const overlap = tokenOverlap(existing.assertion, candidate.assertion);
    if (overlap >= 0.6) {
      const newer = isNewer(candidate, existing) ? candidate : existing;
      const older = newer === candidate ? existing : candidate;
      conflicts.push({
        type: 'supersede',
        with: existing.id,
        newer: newer.id,
        older: older.id,
        record: existing,
      });
    }
  }
  return conflicts;
}

/** 关键词命中率（中文子串）。 */
function tokenOverlap(a, b) {
  const ta = substringTokens(String(a || ''));
  const tb = substringTokens(String(b || ''));
  if (ta.length === 0 || tb.length === 0) return 0;
  let hit = 0;
  for (const token of ta) if (tb.includes(token)) hit += 1;
  return hit / Math.min(ta.length, tb.length);
}

/** 粗切中文短语：取连续 2 字与 3 字片段，足够做粗重合判定。 */
function substringTokens(text) {
  const s = String(text || '').replace(/\s+/g, '');
  const tokens = new Set();
  for (let n = 2; n <= 3; n += 1) {
    for (let i = 0; i + n <= s.length; i += 1) tokens.add(s.slice(i, i + n));
  }
  return [...tokens];
}

function isNewer(a, b) {
  const ta = a.valid_from ? new Date(a.valid_from).getTime() : 0;
  const tb = b.valid_from ? new Date(b.valid_from).getTime() : 0;
  if (ta !== tb) return ta > tb;
  return String(a.id) > String(b.id);
}

/**
 * 处理一次写入：返回被标记为 disputed 的记录 id 列表。
 * 不自动改写既有记录——只提示作者裁决。
 */
export function applyConflictPolicy(records, candidate) {
  const conflicts = detectConflicts(records, candidate);
  const disputed = [];
  for (const conflict of conflicts) {
    if (conflict.type === 'duplicate') {
      disputed.push(conflict.with);
    } else if (conflict.type === 'supersede') {
      const newer = conflict.newer === candidate.id ? candidate : records.find((r) => r.id === conflict.newer);
      const older = conflict.older === candidate.id ? candidate : records.find((r) => r.id === conflict.older);
      if (newer && older) {
        newer.supersedes = older.id;
        older.superseded_by = newer.id;
        disputed.push(older.id);
      }
    }
  }
  return { conflicts, disputed: [...new Set(disputed)] };
}

export { searchRecords };