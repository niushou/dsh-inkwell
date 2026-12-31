/**
 * 中文关键词命中：任一 / 全部 / 排除。
 *
 * 纯字符串包含判断，不分词、不建索引。中文短语的子串命中足够可靠，
 * 而且代价是零——这是「记忆按需注入」能跑在每轮消息上的前提。
 */

/**
 * @param {string} text 待检索文本
 * @param {object} rules
 * @param {string[]} [rules.any] 任一命中即算命中
 * @param {string[]} [rules.all] 必须全部命中
 * @param {string[]} [rules.none] 命中任一即丢弃（排除优先）
 */
export function matchKeywords(text, rules = {}) {
  return matchPrepared(String(text == null ? '' : text).toLowerCase(), prepareRules(rules));
}

function prepareRules(rules) {
  return {
    any: (rules.any || []).map(lower).filter(Boolean),
    all: (rules.all || []).map(lower).filter(Boolean),
    none: (rules.none || []).map(lower).filter(Boolean),
  };
}

function matchPrepared(haystack, prepared) {
  const { any, all, none } = prepared;
  if (none.some((word) => haystack.includes(word))) {
    return { hit: false, reason: 'excluded', matched: [], missing: [] };
  }
  const matchedAny = any.filter((word) => haystack.includes(word));
  if (any.length > 0 && matchedAny.length === 0) {
    return { hit: false, reason: 'no-any-match', matched: [], missing: any };
  }
  const missingAll = all.filter((word) => !haystack.includes(word));
  if (missingAll.length > 0) {
    return { hit: false, reason: 'not-all-match', matched: matchedAny, missing: missingAll };
  }
  return { hit: true, reason: 'matched', matched: matchedAny, missing: [] };
}

/** 一条记忆记录的检索文本：断言 + 引文 + 标签。 */
export function searchableText(record) {
  if (!record) return '';
  return [record.assertion, record.quote, ...(record.tags || [])]
    .filter(Boolean)
    .join(' ');
}

function lower(s) {
  return String(s == null ? '' : s).toLowerCase();
}

/**
 * 在候选集合里做关键词检索。
 * @param {object[]} records
 * @param {object} rules { any, all, none }
 */
export function searchRecords(records, rules = {}, options = {}) {
  const limit = options.limit ?? 20;
  const prepared = prepareRules(rules);
  const hits = [];
  for (const record of records || []) {
    const result = matchPrepared(searchableText(record).toLowerCase(), prepared);
    if (result.hit) {
      hits.push({ record, matched: result.matched });
    }
  }
  hits.sort((a, b) => score(b.record) - score(a.record));
  return hits.slice(0, limit);
}

function score(record) {
  const importance = { high: 3, medium: 2, low: 1 }[record.importance] || 0;
  const validFrom = record.valid_from ? new Date(record.valid_from).getTime() || 0 : 0;
  return importance * 1e12 + validFrom;
}