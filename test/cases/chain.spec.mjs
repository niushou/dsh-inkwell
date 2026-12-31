import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, writeChapter } from '../helpers.mjs';
import { evaluate, hasSkipMarker, fromProse, fromNames, GATE_STEPS } from '../../lib/gates/chain.js';
import { readAudit } from '../../lib/core/logger.js';

const REPEATED = [
  '他走进门，沉默了很久。窗外的雨一直没有停，谁也没有先开口说话。',
  '他走进门，沉默了很久。窗外的雨一直没有停，谁也没有先开口说话。',
].join('\n');

const AI_FLAVOR = '这不是结束，一切才刚刚开始。他站在原地没有动。';

describe('唯一判定链', () => {
  test('复读被判 blocking，整体裁决为 block', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, `${REPEATED}\n`);
    const result = await evaluate({
      projectRoot: root,
      chapterPath: file,
      chapter: 1,
      strict: true,
      storyCli: null,
    });
    assert.equal(result.verdict, 'block');
    const blocking = result.findings.filter((f) => f.gate === 'blocking');
    assert.ok(blocking.length > 0, '应有 blocking 判定');
    assert.ok(blocking.some((f) => f.ruleId === 'INK-DIR-001'), '复读应命中 INK-DIR-001');
  });

  test('复读判定归入 repeat 类别（供修订模式降级）', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, `${REPEATED}\n`);
    const result = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null,
    });
    const repeat = result.findings.find((f) => f.ruleId === 'INK-DIR-001');
    assert.ok(repeat, '应存在复读判定');
    assert.equal(repeat.category, 'repeat');
  });

  test('AI 腔被判 review_required', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, `${AI_FLAVOR}\n`);
    const result = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null,
    });
    assert.equal(result.verdict, 'review');
    const review = result.findings.filter((f) => f.gate === 'review_required');
    assert.ok(review.length > 0, '应有 review_required 判定');
  });

  test('干净正文不产生 blocking', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, '他站在屋檐下，等雨停。街上没有人，只有风。\n');
    const result = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null,
    });
    assert.notEqual(result.verdict, 'block');
  });

  test('隐藏人物（未申报却出现）被判 blocking', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, '周明推开门。林砚站在窗边没有动。\n');
    const result = await evaluate({
      projectRoot: root,
      chapterPath: file,
      chapter: 1,
      strict: true,
      storyCli: null,
      listedNames: ['周明'],
      allNames: ['周明', '林砚'],
    });
    assert.equal(result.verdict, 'block');
    const hit = result.findings.find((f) => f.ruleId === 'INK-MENT-001');
    assert.ok(hit, '应命中隐藏实体规则');
    assert.ok(hit.evidence.includes('林砚'));
  });

  test('依赖闭合：细纲要求的场景缺失即 blocking', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, '他站在屋檐下，等雨停。\n');
    const result = await evaluate({
      projectRoot: root,
      chapterPath: file,
      chapter: 1,
      strict: true,
      storyCli: null,
      requiredScenes: ['码头告别', '母亲来电'],
    });
    assert.equal(result.verdict, 'block');
    const hit = result.findings.find((f) => f.ruleId === 'INK-DEP-001');
    assert.ok(hit, '应命中依赖闭合规则');
    assert.ok(hit.evidence.includes('码头告别'));
  });

  test('字数区间越界被判 blocking', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, '他站在屋檐下，等雨停。\n');
    const result = await evaluate({
      projectRoot: root,
      chapterPath: file,
      chapter: 1,
      strict: true,
      storyCli: null,
      targetWords: [3000],
    });
    assert.equal(result.verdict, 'block');
    assert.ok(result.findings.some((f) => f.ruleId === 'INK-WORD-001'));
  });

  test('宽松模式只告警不阻断', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, `${REPEATED}\n`);
    const result = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, strict: false, storyCli: null,
    });
    assert.notEqual(result.verdict, 'block');
    assert.ok(result.findings.some((f) => f.lenient === true));
  });

  test('判定链步骤被记录进审计', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, `${REPEATED}\n`);
    await evaluate({ projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null });
    const audit = readAudit(root, 'gates.log');
    assert.ok(audit.length > 0);
    assert.equal(audit[audit.length - 1].kind, 'gate');
    assert.ok(audit[audit.length - 1].usage);
  });

  test('单步失败降级为 unavailable，不中断整条链', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, `${AI_FLAVOR}\n`);
    const result = await evaluate({
      projectRoot: root,
      chapterPath: file,
      chapter: 1,
      strict: true,
      storyCli: null,
    });
    assert.ok(result.usage['prose']);
    assert.equal(result.usage['prose'].status, 'unavailable');
    assert.ok(result.findings.some((f) => f.ruleId === 'INK-UNAVAILABLE-PROSE'));
    // 其它步骤仍然跑完了
    assert.equal(result.usage['degeneration'].status, 'pass');
  });

  test('跳过标记只认文件前 6 行（草稿区文件没有 frontmatter）', async () => {
    const root = makeProject();
    const file = path.join(root, '.inkwell', 'staging', 'chapter-001.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '<!-- 去味:跳过 -->\n这是一段正文。\n', 'utf8');
    assert.equal(hasSkipMarker(fs.readFileSync(file, 'utf8')), true);

    // 标记在正文深处时不生效
    const deep = path.join(root, '.inkwell', 'staging', 'chapter-002.md');
    fs.writeFileSync(deep, `第一行。\n第二行。\n第三行。\n第四行。\n第五行。\n第六行。\n<!-- 去味:跳过 -->\n`, 'utf8');
    assert.equal(hasSkipMarker(fs.readFileSync(deep, 'utf8')), false);
  });

  test('门禁步骤表固定为 12 段（细纲契约与结构层排在最前）', () => {
    assert.equal(GATE_STEPS.length, 12);
    assert.equal(GATE_STEPS[0].id, 'outline');
    assert.equal(GATE_STEPS[1].id, 'structure');
    assert.ok(GATE_STEPS.some((s) => s.commitOnly));
  });

  test('prose / names 输出映射可单测', () => {
    const proseFindings = fromProse({
      chapters: [{ file: 'chapters/chapter-01.md', analysis: { filterWords: [{ word: '忽然' }] } }],
    }, 'x');
    assert.equal(proseFindings.length, 1);
    assert.equal(proseFindings[0].gate, 'review_required');
    assert.equal(proseFindings[0].evidence, '忽然');

    const clash = fromNames({ names: [{ name: '林砚', clashes: ['林严'], lookalikes: [] }] }, 'x');
    assert.equal(clash.length, 1);
    assert.equal(clash[0].gate, 'blocking');
  });
});