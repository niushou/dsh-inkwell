import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject } from '../helpers.mjs';
import {
  HERO_STAGES,
  normalizeStage,
  parseHeroJourney,
  validateHeroJourney,
  chapterNumberFromName,
  previousHeroStage,
  heroArcCoverage,
} from '../../lib/story/hero-journey.js';
import { checkStructureGate, inspectStructure } from '../../lib/gates/structure-gate.js';
import { renderStructureBlock } from '../../lib/context/packer.js';

function writeOutlineRel(root, relPath, fmLines, body = '- 正文事件\n') {
  const abs = path.join(root, '大纲', relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const content = ['---', ...fmLines, '---', ''].join('\n') + body;
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

describe('W3 英雄之旅多轨与解析修正', () => {
  test('W3 5-4-3 分幕归属、第 8 阶段非铁律文案与任务包轨道行', () => {
    assert.equal(HERO_STAGES.length, 12);
    assert.equal(HERO_STAGES.filter((s) => s.act === 1).length, 5);
    assert.equal(HERO_STAGES.filter((s) => s.act === 2).length, 4);
    assert.equal(HERO_STAGES.filter((s) => s.act === 3).length, 3);
    assert.equal(HERO_STAGES[4].act, 1);
    assert.equal(HERO_STAGES[4].actLabel, '第一幕·启程');
    assert.equal(HERO_STAGES[5].act, 2);
    assert.equal(HERO_STAGES[8].act, 2);
    assert.equal(HERO_STAGES[9].act, 3);

    const s8 = HERO_STAGES[7];
    assert.ok(s8.stageFunction.includes('常对应弧光低谷') && s8.stageFunction.includes('因果'), `第 8 阶段功能须去绝对化：${s8.stageFunction}`);
    assert.equal(s8.stageFunction.includes('全书最暗时刻'), false);

    const hero = parseHeroJourney({
      hero_journey: { stage: 'ordeal', track: 'B线', function: '旧策略失效', turn: '失去' },
    });
    assert.equal(hero.track, 'B线');
    const block = renderStructureBlock({ hero });
    assert.ok(block.includes('【本章结构任务｜英雄之旅 第8/12阶段】'));
    assert.ok(block.includes('本轨道：B线'), `任务包结构块须标明轨道：${block}`);
    assert.ok(block.includes('非僵硬线性'), '任务包结构块须提示阶段为导航坐标非僵硬线性公式');
  });

  test('W3 normalizeStage 否定语境不误判且保留精确/编号兼容', () => {
    assert.equal(normalizeStage('尚未见到导师'), null);
    assert.equal(normalizeStage('尚未跨越第一道门槛'), null);
    assert.equal(normalizeStage('本章主角尚未见到导师，之后仍在犹豫'), null);
    assert.equal(normalizeStage('没有遇见导师'), null);
    assert.equal(normalizeStage('未见到导师'), null);

    assert.equal(normalizeStage('第8阶段 磨难'), 'ordeal');
    assert.equal(normalizeStage('第8阶段'), 'ordeal');
    assert.equal(normalizeStage('磨难阶段'), 'ordeal');
    assert.equal(normalizeStage('遇到导师'), 'meeting_the_mentor');
    assert.equal(normalizeStage('至暗时刻'), 'ordeal');
    assert.equal(normalizeStage('不存在的阶段'), null);
  });

  test('W3 chapterNumberFromName 锚定真实章号不误取卷号或年份', () => {
    assert.equal(chapterNumberFromName('第1卷_第05章.md'), 5);
    assert.equal(chapterNumberFromName('细纲_第005章.md'), 5);
    assert.equal(chapterNumberFromName('chapter-05.md'), 5);
    assert.equal(chapterNumberFromName('chapter-07-outline.md'), 7);
    assert.equal(chapterNumberFromName('05.md'), 5);
    assert.equal(chapterNumberFromName('chapter-2026-notes.md'), null);
    assert.equal(chapterNumberFromName('卷纲2.md'), null);
  });

  test('W3 track 隔离 previousHeroStage 与 004、regression 豁免及分轨覆盖', () => {
    const root = makeProject('inkwell-w3-track-');
    writeOutlineRel(root, '细纲_第001章.md', ['hero_journey:', '  stage: ordinary_world', '  function: 日常', '  turn: 扰动']);
    writeOutlineRel(root, '细纲_第002章.md', ['hero_journey:', '  stage: ordeal', '  function: 考验', '  turn: 失去']);
    writeOutlineRel(root, '细纲_第003章.md', ['hero_journey:', '  stage: resurrection', '  track: B线', '  function: 副线高潮', '  turn: 蜕变']);
    writeOutlineRel(root, '细纲_第004章.md', ['hero_journey:', '  stage: tests_allies_enemies', '  function: 回到试炼', '  turn: 再结盟']);
    writeOutlineRel(root, '细纲_第005章.md', ['hero_journey:', '  stage: ordinary_world', '  function: 插叙回日常', '  turn: 揭示源头', '  regression: true']);

    const r3 = checkStructureGate({ projectRoot: root, chapter: 3 });
    assert.equal(r3.hero.track, 'B线');
    assert.equal(r3.previous.maxOrder, null, 'B线第 3 章之前没有同轨前文，不得拿主轨阶段序比较');
    assert.equal(r3.findings.some((f) => f.ruleId === 'INK-HERO-004'), false);

    const r4 = checkStructureGate({ projectRoot: root, chapter: 4 });
    assert.equal(r4.hero.track, 'main');
    assert.equal(r4.previous.maxOrder, 8, '主轨前文最高序应为第 2 章的 8，不受 B线 第 3 章 order 11 干扰');
    const f004 = r4.findings.find((f) => f.ruleId === 'INK-HERO-004');
    assert.ok(f004 && f004.gate === 'review_required');
    assert.equal(f004.issue.includes('单调向前'), false);
    assert.ok(f004.issue.includes('同轨道'));

    const r5 = checkStructureGate({ projectRoot: root, chapter: 5 });
    assert.equal(r5.findings.some((f) => f.ruleId === 'INK-HERO-004'), false, '同轨显式 regression:true 不报 004');

    const directStages = [
      { chapter: 1, order: 5, track: 'main' },
      { chapter: 3, order: 8, track: 'main' },
    ];
    const prev = previousHeroStage(directStages, 5, 'main');
    assert.equal(prev.maxOrder, 8);
    assert.equal(prev.prevOrder, 8);
    assert.equal(prev.maxChapter, 3);

    const regItems = [
      { chapter: 1, order: 8, track: 'main' },
      { chapter: 2, order: 3, track: 'main', regression: true },
      { chapter: 3, order: 9, track: 'main' },
      { chapter: 4, order: 1, track: 'B线' },
    ];
    const covMain = heroArcCoverage(regItems, { track: 'main' });
    assert.equal(covMain.regressions.length, 0, '显式 regression:true 的相邻倒序须豁免 regressions 统计');
    const covControl = heroArcCoverage([
      { chapter: 1, order: 8, track: 'main' },
      { chapter: 2, order: 3, track: 'main', regression: false },
      { chapter: 3, order: 9, track: 'main' },
    ], { track: 'main' });
    assert.equal(covControl.regressions.length, 1, '未声明 regression 的对照组必须统计倒序');
    assert.equal(covMain.track, 'main');
    const covB = heroArcCoverage(regItems, { track: 'B线' });
    assert.equal(covB.covered, 1, 'B线覆盖只统计 B 线阶段');
  });

  test('W3 INK-HERO-006 校验显式 order 不一致且 canonical order 不被覆盖', () => {
    const hero = parseHeroJourney({
      hero_journey: { stage: 'ordeal', order: 3, function: '承担代价', turn: '不再逃避' },
    });
    assert.equal(hero.order, 8, 'hero.order 恒为 canonical 8，不得被显式 order=3 覆盖');
    assert.equal(hero.declaredOrder, 3);

    const findings = validateHeroJourney({ hero, previous: { prevOrder: 5, maxOrder: 5, maxChapter: 2 } });
    assert.ok(findings.some((f) => f.ruleId === 'INK-HERO-006' && f.gate === 'review_required'));
    assert.equal(findings.some((f) => f.ruleId === 'INK-HERO-004'), false, 'canonical order 8 未低于 maxOrder 5，不得误报回退');
    assert.equal(findings.some((f) => f.ruleId === 'INK-HERO-003'), false);

    const consistent = parseHeroJourney({
      hero_journey: { stage: 'ordeal', order: 8, function: '承担代价', turn: '不再逃避' },
    });
    const okFindings = validateHeroJourney({ hero: consistent, previous: { maxOrder: 5, maxChapter: 2 } });
    assert.equal(okFindings.some((f) => f.ruleId === 'INK-HERO-006'), false);

    const flat = parseHeroJourney({ hero_stage: '磨难', hero_track: 'pov-阿禾', hero_function: '试炼', hero_turn: '转折' });
    assert.equal(flat.track, 'pov-阿禾');
    assert.equal(flat.order, 8);
  });

  test('W3 inspectStructure 恒等式、INK-HERO-002 入册、跨卷同名不遮蔽与真实 location', () => {
    const root = makeProject('inkwell-w3-inspect-');
    writeOutlineRel(root, path.join('第一卷', '细纲_第001章.md'), ['hero_journey:', '  stage: 平凡世界', '  function: 日常', '  turn: 扰动']);
    writeOutlineRel(root, path.join('第二卷', '细纲_第001章.md'), ['hero_journey:', '  stage: 觉醒', '  function: 非法', '  turn: 非法']);
    writeOutlineRel(root, path.join('第二卷', '细纲_第002章.md'), ['hero_stage: 尚未见到导师', 'hero_function: 犹豫', 'hero_turn: 未决']);
    writeOutlineRel(root, path.join('第二卷', '细纲_第003章.md'), ['title: 无阶段章']);

    const res = inspectStructure({ projectRoot: root });
    assert.equal(res.total, 4);
    assert.equal(res.declared, 1);
    assert.equal(res.invalidDeclared, 2);
    assert.equal(res.undeclared.length, 1);
    assert.equal(res.chapters.length, 1, 'chapters 只放合法阶段卡');
    assert.equal(res.total, res.declared + res.invalidDeclared + res.undeclared.length, '恒等式必须成立');

    const invalidRels = res.invalidItems.map((i) => i.relFile).sort();
    assert.deepEqual(invalidRels, ['第二卷/细纲_第001章.md', '第二卷/细纲_第002章.md'].sort());
    assert.ok(res.undeclared[0].relFile === '第二卷/细纲_第003章.md');
    assert.ok(fs.existsSync(res.undeclared[0].path), 'undeclared 必须附真实完整 path');
    assert.ok(res.findings.some((f) => f.ruleId === 'INK-HERO-002' && f.gate === 'blocking'));

    const req = inspectStructure({ projectRoot: root, required: true });
    assert.equal(req.ready, false);
    const f001 = req.findings.find((f) => f.ruleId === 'INK-HERO-001');
    assert.ok(f001 && f001.gate === 'blocking');
    const resolvedLocation = path.isAbsolute(f001.location) ? f001.location : path.join(root, f001.location);
    assert.equal(path.basename(resolvedLocation), '细纲_第003章.md');
    assert.ok(f001.location.replace(/\\/g, '/').includes('第二卷'), `001 location 须指向真实子目录文件而非拼根目录 basename：${f001.location}`);
    assert.equal(fs.existsSync(resolvedLocation), true);

    assert.equal(res.total, res.declared + res.invalidDeclared + res.undeclared.length);
  });

  test('W3 细纲读失败与 YAML 损坏必报 INK-STRUCT-READ / INK-STRUCT-YAML 不静默当未声明', () => {
    const root = makeProject('inkwell-w3-struct-io-');
    const targetAbs = writeOutlineRel(root, '细纲_第001章.md', ['hero_journey:', '  stage: ordeal', '  function: 考验', '  turn: 代价']);

    const failingFs = {
      readFileSync: (file, enc) => {
        if (path.resolve(String(file)) === path.resolve(targetAbs)) throw new Error('EACCES simulated read failure');
        return fs.readFileSync(file, enc);
      },
    };
    const gateRead = checkStructureGate({ projectRoot: root, chapter: 1, fsDeps: failingFs });
    assert.equal(gateRead.readError, true);
    assert.ok(gateRead.findings.some((f) => f.ruleId === 'INK-STRUCT-READ' && f.gate === 'review_required'));

    const gateReadStrict = checkStructureGate({ projectRoot: root, chapter: 1, required: true, fsDeps: failingFs });
    assert.ok(gateReadStrict.findings.some((f) => f.ruleId === 'INK-STRUCT-READ' && f.gate === 'blocking'));

    const inspRead = inspectStructure({ projectRoot: root, fsDeps: failingFs });
    assert.ok(inspRead.findings.some((f) => f.ruleId === 'INK-STRUCT-READ'));
    assert.equal(inspRead.invalidDeclared, 1);
    assert.equal(inspRead.undeclared.length, 0);
    assert.equal(inspRead.total, inspRead.declared + inspRead.invalidDeclared + inspRead.undeclared.length);

    const root2 = makeProject('inkwell-w3-struct-yaml-');
    writeOutlineRel(root2, '细纲_第001章.md', ['hero_journey: {stage: ordeal', '  turn: 失去']);
    const gateYaml = checkStructureGate({ projectRoot: root2, chapter: 1 });
    assert.equal(gateYaml.yamlError, true);
    assert.ok(gateYaml.findings.some((f) => f.ruleId === 'INK-STRUCT-YAML' && f.gate === 'review_required'));

    const inspYaml = inspectStructure({ projectRoot: root2 });
    assert.ok(inspYaml.findings.some((f) => f.ruleId === 'INK-STRUCT-YAML'));
    assert.equal(inspYaml.invalidDeclared, 1);
    assert.equal(inspYaml.undeclared.length, 0, 'YAML 损坏不得被误报为未声明');
    assert.equal(inspYaml.total, inspYaml.declared + inspYaml.invalidDeclared + inspYaml.undeclared.length);

    const root3 = makeProject('inkwell-w3-struct-yaml-throw-');
    writeOutlineRel(root3, '细纲_第001章.md', ['title: 测试', 'hero_stage: ordeal']);
    const throwingParser = { parseYaml: () => { throw new Error('injected yaml parser crash'); } };
    const gateThrow = checkStructureGate({ projectRoot: root3, chapter: 1, fsDeps: throwingParser });
    assert.equal(gateThrow.yamlError, true);
    assert.ok(gateThrow.findings.some((f) => f.ruleId === 'INK-STRUCT-YAML'));
  });
});
