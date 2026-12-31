import { describe, test, assert } from '../harness.mjs';
import { countCjk, countWords, estimateTokens, truncateToTokens } from '../../lib/core/tokens.js';

describe('CJK 感知的 token 估算', () => {
  test('中文按 1.5 字/token 折算，显著低于英文经验值', () => {
    const zh = '他走进门来，沉默了很久。';
    const en = 'He walked in and fell silent.';
    // 英文经验值 4 字符/token 会低估中文；这里中文应给出更高的 token 数
    assert.ok(estimateTokens(zh) > Math.floor(zh.length / 4));
    assert.ok(estimateTokens(en) <= Math.ceil(en.length / 4));
  });

  test('中文表意字计数正确', () => {
    assert.equal(countCjk('你好abc世界'), 4);
  });

  test('字数按表意字 + 英文词计', () => {
    assert.equal(countWords('你好世界'), 4);
    assert.equal(countWords('hello world'), 2);
    assert.equal(countWords('你好 world'), 3);
  });

  test('截断后 token 不超过预算', () => {
    const long = '雨一直下。'.repeat(500);
    const cut = truncateToTokens(long, 100);
    assert.ok(estimateTokens(cut) <= 110);
    assert.ok(cut.length < long.length);
  });

  test('不超预算时原样返回', () => {
    assert.equal(truncateToTokens('短句', 1000), '短句');
  });
});