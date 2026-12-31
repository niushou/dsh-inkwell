import { describe, test, assert } from '../harness.mjs';
import { matchKeywords, searchRecords, searchableText } from '../../lib/memory/keyword.js';

describe('关键词命中（中文免分词）', () => {
  test('任一命中即算命中', () => {
    const r = matchKeywords('他翻开账本，把名字记下来。', { any: ['账本', '伏笔'] });
    assert.equal(r.hit, true);
    assert.ok(r.matched.includes('账本'));
  });

  test('全部命中才算命中', () => {
    const r = matchKeywords('他翻开账本，把名字记下来。', { all: ['账本', '名字'] });
    assert.equal(r.hit, true);
  });

  test('缺一项则不命中', () => {
    const r = matchKeywords('他翻开账本，把名字记下来。', { all: ['账本', '伏笔'] });
    assert.equal(r.hit, false);
    assert.equal(r.reason, 'not-all-match');
    assert.ok(r.missing.includes('伏笔'));
  });

  test('排除词优先于任一命中', () => {
    const r = matchKeywords('他翻开账本，把名字记下来。', { any: ['账本'], none: ['账本'] });
    assert.equal(r.hit, false);
    assert.equal(r.reason, 'excluded');
  });

  test('中文短语无需分词即可命中', () => {
    const r = matchKeywords('深夜的码头只剩下风声。', { any: ['深夜的码头', '风声'] });
    assert.equal(r.hit, true);
  });

  test('大小写不敏感', () => {
    const r = matchKeywords('The Ledger of Names', { any: ['ledger'] });
    assert.equal(r.hit, true);
  });

  test('检索文本包含断言、引文与标签', () => {
    const record = { assertion: '偏好冷峻文风', quote: '雨一直下', tags: ['文风'] };
    const text = searchableText(record);
    assert.ok(text.includes('偏好冷峻文风'));
    assert.ok(text.includes('雨一直下'));
    assert.ok(text.includes('文风'));
  });

  test('searchRecords 按重要度与时效排序并限流', () => {
    const records = [
      { id: 'a', assertion: '甲', importance: 'low', valid_from: '2026-01-01', tags: [] },
      { id: 'b', assertion: '乙', importance: 'high', valid_from: '2026-01-01', tags: [] },
      { id: 'c', assertion: '丙', importance: 'medium', valid_from: '2026-12-01', tags: [] },
    ];
    const hits = searchRecords(records, { any: ['甲', '乙', '丙'] }, { limit: 2 });
    assert.equal(hits.length, 2);
    assert.equal(hits[0].record.id, 'b');
  });
});