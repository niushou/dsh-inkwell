import fs from 'node:fs';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, writeChapter } from '../helpers.mjs';
import { evaluate, loadAcks, saveAck } from '../../lib/gates/chain.js';
import { sha256Hex } from '../../lib/core/ack-store.js';
import { readAudit } from '../../lib/core/logger.js';

const REPEATED = [
  '他走进门，沉默了很久。窗外的雨一直没有停，谁也没有先开口说话。',
  '他走进门，沉默了很久。窗外的雨一直没有停，谁也没有先开口说话。',
].join('\n');

describe('门禁放行与修订语义', () => {
  test('显式放行后 blocking 降级为 advisory，裁决不再阻断', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, `${REPEATED}\n`);
    const first = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null,
    });
    assert.equal(first.verdict, 'block');
    const ruleIds = [...new Set(first.findings.filter((f) => f.gate === 'blocking').map((f) => f.ruleId))];
    assert.ok(ruleIds.length > 0);

    for (const ruleId of ruleIds) {
      saveAck(root, { ruleId, scope: 'chapter', chapter: 1, candidateSha256: sha256Hex(fs.readFileSync(file, 'utf8')), reason: '作者确认这是有意复沓', by: 'author' });
    }
    const second = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null,
    });
    assert.notEqual(second.verdict, 'block');
    const acked = second.findings.filter((f) => f.acked);
    assert.ok(acked.length > 0, '应有已放行的判定');
    assert.ok(acked[0].ackReason.includes('有意复沓'));
  });

  test('放行凭据落盘且可读回', () => {
    const root = makeProject();
    saveAck(root, { ruleId: 'INK-DIR-001', reason: '测试放行', by: 'author', scope: 'chapter', chapter: 1, candidateSha256: sha256Hex('chapter-1-candidate') });
    const acks = loadAcks(root);
    assert.equal(acks.length, 1);
    assert.equal(acks[0].ruleId, 'INK-DIR-001');
  });

  test('放行必须带规则编号与理由', () => {
    const root = makeProject();
    assert.throws(() => saveAck(root, { reason: '无编号' }), (e) => e.code === 'ACK_INVALID');
    assert.throws(() => saveAck(root, { ruleId: 'X' }), (e) => e.code === 'ACK_INVALID');
  });

  test('修订模式下重复类判定自动降级', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, `${REPEATED}\n`);
    const append = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, mode: 'append', strict: true, storyCli: null,
    });
    assert.equal(append.verdict, 'block');

    const revision = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, mode: 'revision', strict: true, storyCli: null,
    });
    const repeat = revision.findings.find((f) => f.category === 'repeat');
    assert.ok(repeat, '应存在 repeat 类判定');
    assert.equal(repeat.gate, 'advisory');
    assert.ok(repeat.issue.includes('修订模式'));
  });

  test('追加模式下重复类判定保持 blocking', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, `${REPEATED}\n`);
    const result = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, mode: 'append', strict: true, storyCli: null,
    });
    const repeat = result.findings.find((f) => f.category === 'repeat');
    assert.ok(repeat);
    assert.equal(repeat.gate, 'blocking');
  });

  test('放行留痕进审计', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, `${REPEATED}\n`);
    saveAck(root, { ruleId: 'INK-DIR-001', scope: 'chapter', chapter: 1, candidateSha256: sha256Hex(fs.readFileSync(file, 'utf8')), reason: '作者放行', by: 'author' });
    await evaluate({ projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null });
    const audit = readAudit(root, 'gates.log');
    const last = audit[audit.length - 1];
    assert.equal(last.kind, 'gate');
    assert.ok(last.findings.some((f) => f.acked === true));
  });
});