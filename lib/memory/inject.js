/**
 * 记忆注入：首轮常驻块 + 每轮触发块。
 *
 * 常驻块文本尽量恒定（保护 provider 的 KV cache），动态信息走尾部短注。
 * 省略必须可见：命中 / 未命中 / 裁剪都进审计与任务包尾部。
 */
import { estimateTokens } from '../core/tokens.js';
import { projectForRole } from './views.js';
import { searchRecords } from './keyword.js';

/**
 * 首轮常驻块。
 * @param {object[]} records 全部记忆
 * @param {object} options { roleId, bookScope, budgetBytes }
 */
export function buildResidentBlock(records, options = {}) {
  const roleId = options.roleId || 'inkwell-chief';
  const visible = projectForRole(records, roleId);
  const global = visible
    .filter((r) => r.scope && r.scope.level !== 'book')
    .sort((a, b) => importance(b) - importance(a))
    .slice(0, 8);
  const book = visible
    .filter((r) => r.scope && r.scope.level === 'book')
    .sort((a, b) => importance(b) - importance(a))
    .slice(0, 8);

  const lines = ['【墨井 · 常驻记忆】'];
  if (options.bookScope) lines.push(`当前作品：${options.bookScope}`);
  if (global.length === 0) {
    lines.push('（暂无跨书偏好记录）');
  } else {
    lines.push('跨书偏好：');
    for (const r of global) lines.push(`- ${r.assertion}`);
  }
  if (book.length > 0) {
    lines.push('本书已定事项：');
    for (const r of book) lines.push(`- ${r.assertion}`);
  }
  lines.push('（记忆是索引层，不是真相源；剧情事实以账本为准。）');

  const budgetBytes = options.budgetBytes ?? 1536;
  let text = lines.join('\n');
  let trimmed = false;
  while (Buffer.byteLength(text, 'utf8') > budgetBytes && lines.length > 3) {
    lines.pop();
    trimmed = true;
    text = lines.join('\n');
  }
  if (trimmed) {
    lines.push('（常驻块已裁剪，完整记忆按需检索）');
    while (Buffer.byteLength(lines.join('\n'), 'utf8') > budgetBytes && lines.length > 3) lines.splice(lines.length - 2, 1);
  }
  return { text: lines.join('\n'), trimmed, count: global.length + book.length };
}

/**
 * 每轮触发块：按关键词命中注入。
 * @param {object[]} records
 * @param {object} rules { any, all, none }
 */
export function buildTriggerBlock(records, rules = {}, options = {}) {
  const roleId = options.roleId || 'inkwell-chief';
  const visible = projectForRole(records, roleId);
  const hits = searchRecords(visible, rules, { limit: options.topK ?? 4 });
  const byteBudget = options.budgetBytes ?? 2048;
  const prefix = '【墨井 · 触发记忆】';
  const lines = [];
  let omitted = 0;
  for (const hit of hits) {
    const line = `- ${hit.record.assertion}`;
    const candidate = lines.length === 0 ? `${prefix}\n${line}` : `${prefix}\n${lines.join('\n')}\n${line}`;
    if (Buffer.byteLength(candidate, 'utf8') > byteBudget) {
      omitted += 1;
      continue;
    }
    lines.push(line);
  }
  const text = lines.length > 0
    ? `${prefix}\n${lines.join('\n')}`
    : `${prefix}本次无命中`;
  const result = {
    text,
    hits: hits.map((h) => ({ id: h.record.id, matched: h.matched })),
    omitted,
    hitCount: hits.length,
    tokens: estimateTokens(text),
  };
  return result;
}

function importance(record) {
  return { high: 3, medium: 2, low: 1 }[record.importance] || 0;
}