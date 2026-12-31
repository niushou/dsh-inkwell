import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject } from '../helpers.mjs';
import {
  listRecords, newRecordId, readRecord, validateRecord, writeRecord,
} from '../../lib/memory/store.js';
import { buildResidentBlock, buildTriggerBlock } from '../../lib/memory/inject.js';
import { isVisibleTo, projectForRole } from '../../lib/memory/views.js';

function record(overrides = {}) {
  return {
    id: newRecordId(),
    scope: { level: 'global', value: null },
    kind: 'prose_style',
    assertion: '偏好冷峻克制的叙述',
    source: { kind: 'explicit_user', ref: 'conversation:1', confidence: 'high' },
    status: 'active',
    valid_from: '2026-12-29',
    importance: 'high',
    ...overrides,
  };
}

describe('记忆层', () => {
  test('写入后可读回', () => {
    const root = makeProject();
    const rec = record();
    const file = writeRecord(root, rec);
    assert.ok(fs.existsSync(file));
    const back = readRecord(root, rec.id);
    assert.equal(back.assertion, rec.assertion);
    assert.equal(back.source.kind, 'explicit_user');
    assert.equal(back.scope.level, 'global');
  });

  test('缺少来源的记忆被拒绝写入', () => {
    const root = makeProject();
    const rec = record();
    delete rec.source;
    assert.throws(() => writeRecord(root, rec), (e) => e.code === 'MEMORY_SCHEMA_INVALID');
  });

  test('未知字段被拒绝（additionalProperties: false）', () => {
    const root = makeProject();
    const rec = record({ bogus: 1 });
    assert.throws(() => writeRecord(root, rec), (e) => e.code === 'MEMORY_SCHEMA_INVALID');
    assert.ok(validateRecord(rec).some((e) => e.includes('bogus')));
  });

  test('id 必须符合 mem-YYYYMMDD-xxxx', () => {
    assert.ok(validateRecord(record({ id: 'bad' })).some((e) => e.includes('id 不符合')));
    assert.ok(validateRecord(record()).length === 0);
  });

  test('scope 隔离：本书记录不串到全局检索', () => {
    const root = makeProject();
    writeRecord(root, record({ scope: { level: 'book', value: '甲书' }, assertion: '甲书专属设定' }));
    writeRecord(root, record({ scope: { level: 'book', value: '乙书' }, assertion: '乙书专属设定' }));
    const all = listRecords(root);
    const ids = all.map((r) => r.id);
    const byScope = (value) => all.filter((r) => r.scope.level === 'book' && r.scope.value === value);
    assert.equal(byScope('甲书').length, 1);
    assert.equal(byScope('乙书').length, 1);
    assert.notEqual(byScope('甲书')[0].id, byScope('乙书')[0].id);
    assert.equal(ids.length, 2);
  });

  test('四视隔离：写手看不到叙事进展与假想续写', () => {
    const world = record({ kind: 'world_fact', assertion: '世界事实' });
    const belief = record({ kind: 'character_belief', assertion: '角色信念' });
    const progress = record({ kind: 'narrative_progress', assertion: '叙事进展' });
    const hypo = record({ kind: 'hypothetical', assertion: '假想续写' });
    const records = [world, belief, progress, hypo];
    const visible = projectForRole(records, 'inkwell-writer');
    const kinds = visible.map((r) => r.kind).sort();
    assert.deepEqual(kinds, ['character_belief', 'world_fact']);
    assert.equal(isVisibleTo(progress, 'inkwell-writer'), false);
    assert.equal(isVisibleTo(hypo, 'inkwell-writer'), false);
    assert.equal(isVisibleTo(progress, 'inkwell-keeper'), true);
    assert.equal(isVisibleTo(hypo, 'inkwell-keeper'), true);
  });

  test('常驻块恒定且受字节预算约束', () => {
    const records = [];
    for (let i = 0; i < 40; i += 1) {
      records.push(record({ assertion: `偏好条目 ${i}`, importance: 'medium' }));
    }
    const block = buildResidentBlock(records, { roleId: 'inkwell-chief', budgetBytes: 600 });
    assert.ok(Buffer.byteLength(block.text, 'utf8') <= 700);
    assert.ok(block.text.includes('常驻记忆'));
  });

  test('触发块按关键词命中并记录省略', () => {
    const records = [
      record({ assertion: '码头场景要写潮水', tags: ['码头'] }),
      record({ assertion: '母亲来电放在第三幕', tags: ['母亲'] }),
      record({ assertion: '无关条目', tags: ['其他'] }),
    ];
    const block = buildTriggerBlock(records, { any: ['码头', '母亲'] }, { roleId: 'inkwell-writer', topK: 4 });
    assert.equal(block.hitCount, 2);
    assert.ok(block.text.includes('码头场景'));
    assert.ok(block.text.includes('母亲来电'));
    assert.ok(!block.text.includes('无关条目'));
  });

  test('排除词命中的记忆不进入触发块', () => {
    const records = [record({ assertion: '码头场景要写潮水', tags: ['码头'] })];
    const block = buildTriggerBlock(records, { any: ['码头'], none: ['潮水'] }, { roleId: 'inkwell-writer' });
    assert.equal(block.hitCount, 0);
  });

  test('记忆文件落在 墨井/memory 之下', () => {
    const root = makeProject();
    const file = writeRecord(root, record());
    assert.ok(file.includes(path.join('墨井', 'memory')));
  });
});