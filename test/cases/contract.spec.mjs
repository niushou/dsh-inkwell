import { describe, test, assert } from '../harness.mjs';
import { validateAllContracts, validateContract, ROLE_PRESETS } from '../../lib/orchestrator/contracts.js';

describe('角色契约', () => {
  test('七份契约全部符合结构要求', () => {
    const results = validateAllContracts();
    assert.equal(results.length, 7);
    for (const r of results) {
      assert.equal(r.ok, true, `${r.role}：${r.errors.join('；')}`);
    }
  });

  test('缺字段会被指名道姓地报出来', () => {
    const errors = validateContract({ name: 'writer' }, 'writer');
    assert.ok(errors.some((e) => e.includes('缺少字段')));
    assert.ok(errors.some((e) => e.includes('preset 应为 inkwell-writer')));
  });

  test('角色不得写账本（除 keeper）', () => {
    const good = validateContract({
      name: 'writer',
      role: 'x',
      preset: 'inkwell-writer',
      triggers: [],
      reads_allowed: [],
      writes_allowed: ['.inkwell/staging/**'],
      model: {},
      maxDepth: 1,
      must_read: [],
      input_contract: [],
      output_contract: { forbid: ['写账本'] },
      on_fail: 'x',
    }, 'writer');
    assert.deepEqual(good, [], good.join('；'));

    const bad = validateContract({
      name: 'writer',
      role: 'x',
      preset: 'inkwell-writer',
      triggers: [],
      reads_allowed: [],
      writes_allowed: ['账本/**'],
      model: {},
      maxDepth: 1,
      must_read: [],
      input_contract: [],
      output_contract: { forbid: [] },
      on_fail: 'x',
    }, 'writer');
    assert.ok(bad.some((e) => e.includes('不得写')), bad.join('；'));
  });

  test('maxDepth 不得超过 1', () => {
    const errors = validateContract({
      name: 'writer', role: 'x', preset: 'inkwell-writer', triggers: [],
      reads_allowed: [], writes_allowed: [], model: {}, maxDepth: 3,
      must_read: [], input_contract: [], output_contract: { forbid: ['写账本'] }, on_fail: 'x',
    }, 'writer');
    assert.ok(errors.some((e) => e.includes('maxDepth')));
  });

  test('七个角色各有一个 preset', () => {
    assert.equal(Object.keys(ROLE_PRESETS).length, 7);
  });
});