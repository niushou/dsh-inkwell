import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, writeChapter, tempDir } from '../helpers.mjs';
import { parseYaml, dumpYaml } from '../../lib/core/yaml-lite.js';
import {
  normalizeStage,
  parseHeroJourney,
  validateHeroJourney,
  scanHeroStages,
  previousHeroStage,
  heroArcCoverage,
  HERO_STAGES,
} from '../../lib/story/hero-journey.js';
import { evaluateOutlineContract, resolveOutlineFile, OUTLINE_RULE_IDS } from '../../lib/gates/outline-contract.js';
import { checkStructureGate } from '../../lib/gates/structure-gate.js';
import {
  checkDependencyClosure,
  parseSceneRequirement,
  RULE_IDS as RULE,
} from '../../lib/gates/inkwell-rules.js';
import { buildDepGraph } from '../../lib/context/dep-graph.js';
import { packTaskPackage, renderStructureBlock } from '../../lib/context/packer.js';
import { isVisibleTo } from '../../lib/memory/views.js';
import { evaluate } from '../../lib/gates/chain.js';
import {
  extractJsonObject,
  parseSubagentResult,
  buildReturnFormatNote,
  buildOutputSchema,
  Dispatcher,
} from '../../lib/orchestrator/dispatcher.js';
import { findOutline, requiredScenes } from '../../lib/ledger/story-project.js';
import { guardRoleScope, resolveRoleId, guardWriteIntent, apply, MODEL_TOOLS, COMMANDS } from '../../index.js';

/** 一份同时满足 vendor 细纲契约与墨井结构声明的细纲。 */
const GOOD_OUTLINE = [
  '---',
  'title: 雨夜告别',
  'characters: [周明, 林砚]',
  'hero_journey:',
  '  stage: ordeal',
  '  function: 主角在码头送别母亲，旧逃避彻底失效',
  '  turn: 他第一次说出留下来',
  '  arc: 从逃避到承担',
  '  end_state: 独自面对雨夜',
  'required_scenes: [{text: 码头, order: 1}, {text: 雨夜, order: 2}, "?老屋"]',
  '---',
  '',
  '# 细纲 第一章',
  '',
  '- **核心事件**：周明在码头送别母亲',
  '- **字数目标**：3000',
  '- **属于哪段剧情**：第一单元',
  '- **目标情绪**：压抑 → 释然',
  '- **主角目标/关键选择**：周明想留住母亲，最终选择放手',
  '- **章首钩子**：雨夜里的电话',
  '- **爽点**：当众说出真相',
  '',
  '### 这章怎么走',
  '- 起因：母亲来电',
  '- 发展：周明赶到码头',
  '- 转折：母亲说出真相',
  '- 高潮：周明做出选择',
  '- 结尾：雨夜告别',
  '',
  '### 情节安排',
  '',
  '### 人物关系和出场顺序',
  '',
  '### 情节细化',
  '| # | 情节点 | 作用 |',
  '| --- | --- | --- |',
  '| 1 | 周明接到电话 | 引入 |',
  '',
].join('\n');

function writeOutline(root, chapter, text) {
  const dir = path.join(root, '大纲');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `细纲_第${String(chapter).padStart(3, '0')}章.md`);
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

describe('yaml-lite 宽松流式解析', () => {
  test('不加引号的流式序列按条目切开', () => {
    const fm = parseYaml('characters: [周明, 林砚]\nrequired_scenes: [{text: 码头, order: 1}, "?老屋"]');
    assert.deepEqual(fm.characters, ['周明', '林砚']);
    assert.deepEqual(fm.required_scenes, [{ text: '码头', order: 1 }, '?老屋']);
  });

  test('列表项为对象的流式映射可往返', () => {
    const src = { items: [{ text: '码头告别', order: 1, soft: false }, { text: '夜雨', order: 2, soft: true }] };
    const dumped = dumpYaml(src);
    assert.deepEqual(parseYaml(dumped), src);
  });

  test('块式映射列表项（- key: value 续行）也能解析为对象', () => {
    const fm = parseYaml('required_scenes:\n  - text: 码头告别\n    order: 1\n  - text: 夜雨\n    order: 2\n    soft: true');
    assert.deepEqual(fm.required_scenes, [{ text: '码头告别', order: 1 }, { text: '夜雨', order: 2, soft: true }]);
    // 正文里的冒号不能被误认成键（如 URL）
    const fm2 = parseYaml('links:\n  - http://example.com/a\n  - 普通条目');
    assert.deepEqual(fm2.links, ['http://example.com/a', '普通条目']);
  });

  test('嵌套 hero_journey 块正常解析', () => {
    const fm = parseYaml('hero_journey:\n  stage: ordeal\n  function: 最暗时刻\n  regression: false');
    assert.equal(fm.hero_journey.stage, 'ordeal');
    assert.equal(fm.hero_journey.regression, false);
  });
});

describe('英雄之旅结构层', () => {
  test('十二阶段表与别名归一化', () => {
    assert.equal(HERO_STAGES.length, 12);
    assert.equal(normalizeStage('磨难'), 'ordeal');
    assert.equal(normalizeStage('至暗时刻'), 'ordeal');
    assert.equal(normalizeStage('第8阶段 磨难'), 'ordeal');
    assert.equal(normalizeStage(8), 'ordeal');
    assert.equal(normalizeStage('归途'), 'the_road_back');
    assert.equal(normalizeStage('带着灵药归来'), 'return_with_the_elixir');
    assert.equal(normalizeStage('不存在的阶段'), null);
    assert.equal(normalizeStage(null), null);
  });

  test('parseHeroJourney 读出嵌套阶段卡与弧光', () => {
    const fm = parseYaml('hero_journey:\n  stage: reward\n  function: 拿到真相\n  turn: 假胜利\n  arc: 怀疑 → 确信\n  end_state: 相信证据');
    const hero = parseHeroJourney(fm);
    assert.equal(hero.declared, true);
    assert.equal(hero.stage, 'reward');
    assert.equal(hero.order, 9);
    assert.equal(hero.label, '报酬');
    assert.equal(hero.act, 2);
    assert.equal(hero.stageFunction, '拿到真相');
    assert.equal(hero.keyTurn, '假胜利');
    assert.equal(hero.arcFrom, '怀疑');
    assert.equal(hero.arcTo, '确信');
    assert.equal(hero.endState, '相信证据');
  });

  test('缺声明：默认不报；required 时 blocking', () => {
    const hero = parseHeroJourney({});
    assert.equal(validateHeroJourney({ hero }).length, 0);
    const req = validateHeroJourney({ hero, required: true });
    assert.equal(req.length, 1);
    assert.equal(req[0].ruleId, 'INK-HERO-001');
    assert.equal(req[0].gate, 'blocking');
  });

  test('非法阶段 blocking', () => {
    const hero = parseHeroJourney({ hero_stage: '觉醒' });
    const f = validateHeroJourney({ hero });
    assert.ok(f.some((x) => x.ruleId === 'INK-HERO-002' && x.gate === 'blocking'));
  });

  test('空壳阶段卡给 advisory 提示', () => {
    const hero = parseHeroJourney({ hero_stage: 'ordeal' });
    const f = validateHeroJourney({ hero });
    assert.equal(f.filter((x) => x.ruleId === 'INK-HERO-003').length, 2);
    assert.ok(f.every((x) => x.gate === 'advisory'));
  });

  test('阶段回退：未声明 regression → review_required；声明后可回退', () => {
    const base = '---\nhero_journey:\n  stage: tests_allies_enemies\n  function: 试炼\n  turn: 结盟\n---\n';
    const hero = parseHeroJourney(parseYaml(base.replace(/^---\n|\n---\n$/g, '')));
    assert.equal(hero.stage, 'tests_allies_enemies');
    assert.equal(hero.order, 6);
    const noReg = validateHeroJourney({ hero, previous: { maxOrder: 9, maxChapter: 5 } });
    assert.ok(noReg.some((x) => x.ruleId === 'INK-HERO-004' && x.gate === 'review_required'), JSON.stringify(noReg));

    const regFm = parseYaml('hero_journey:\n  stage: tests_allies_enemies\n  function: 试炼\n  turn: 结盟\n  regression: true');
    const heroReg = parseHeroJourney(regFm);
    assert.equal(heroReg.regression, true);
    const ok = validateHeroJourney({ hero: heroReg, previous: { maxOrder: 9, maxChapter: 5 } });
    assert.equal(ok.some((x) => x.ruleId === 'INK-HERO-004'), false, JSON.stringify(ok));
  });

  test('跳阶 > 4 记 advisory', () => {
    const hero = parseHeroJourney({ hero_stage: 'ordeal' });
    const f = validateHeroJourney({ hero, previous: { prevOrder: 2, maxOrder: 2, prevChapter: 1 } });
    assert.ok(f.some((x) => x.ruleId === 'INK-HERO-005' && x.gate === 'advisory'));
  });

  test('扫描大纲目录得到前文最高阶段', () => {
    const dir = tempDir('inkwell-hero-');
    const mk = (name, stage) => fs.writeFileSync(path.join(dir, name), `---\nhero_journey:\n  stage: ${stage}\n---\n正文`, 'utf8');
    mk('细纲_第001章.md', 'ordinary_world');
    mk('细纲_第002章.md', 'call_to_adventure');
    mk('细纲_第003章.md', 'crossing_the_first_threshold');
    mk('细纲_第004章.md', 'tests_allies_enemies');
    mk('细纲_第005章.md', 'ordeal');
    const stages = scanHeroStages(dir, { readdirSync: fs.readdirSync, readFileSync: fs.readFileSync, splitFrontMatter: (c) => { const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(c); return m ? { frontMatter: m[1], body: c.slice(m[0].length) } : { frontMatter: null, body: c }; }, parseYaml });
    assert.equal(stages.length, 5);
    const prev = previousHeroStage(stages, 3);
    assert.equal(prev.prevOrder, 2);
    assert.equal(prev.maxOrder, 2);
    assert.equal(prev.maxChapter, 2);
    const coverage = heroArcCoverage(stages);
    assert.equal(coverage.covered, 5);
    assert.equal(coverage.missing.length, 7);
    assert.equal(coverage.regressions.length, 0);
  });
});

describe('细纲契约（vendor 接线）', () => {
  test('规范细纲：脚本能跑通且无 blocking 项', async () => {
    const root = makeProject();
    const file = writeOutline(root, 1, GOOD_OUTLINE);
    const r = await evaluateOutlineContract({ projectRoot: root, chapter: 1, outlinePath: file });
    assert.equal(r.ran, true);
    assert.equal(r.file, file);
    const blocking = r.findings.filter((f) => f.gate === 'blocking');
    assert.equal(blocking.length, 0, JSON.stringify(r.findings));
  });

  test('缺核心意图字段：blocking 使用 INK-OUTLINE-002', async () => {
    const root = makeProject();
    const bad = GOOD_OUTLINE.replace('- **目标情绪**：压抑 → 释然', '- **目标情绪**：[待补充]');
    const file = writeOutline(root, 1, bad);
    const r = await evaluateOutlineContract({ projectRoot: root, chapter: 1, outlinePath: file });
    assert.equal(r.ran, true);
    const hit = r.findings.find((f) => f.ruleId === OUTLINE_RULE_IDS['outline.intent-fields-substantive']);
    assert.ok(hit, JSON.stringify(r.findings));
    assert.equal(hit.gate, 'blocking');
  });

  test('解析顺序：显式路径 → vendor 命名 → 墨井 findOutline', () => {
    const root = makeProject();
    const file = writeOutline(root, 1, GOOD_OUTLINE);
    assert.equal(resolveOutlineFile(root, 1).source, 'vendor-convention');
    assert.equal(resolveOutlineFile(root, 1, file).source, 'explicit');
    assert.equal(resolveOutlineFile(root, 9), null);
  });

  test('findOutline 认得 细纲_第NNN章 与结构化 required_scenes', () => {
    const root = makeProject();
    writeOutline(root, 1, GOOD_OUTLINE);
    const o = findOutline(root, 1);
    assert.ok(o && o.file.endsWith('细纲_第001章.md'));
    const scenes = requiredScenes(root, 1);
    assert.equal(scenes.length, 3);
    assert.equal(scenes[0].text, '码头');
    assert.equal(scenes[0].order, 1);
    assert.equal(scenes[2], '?老屋');
  });
});

describe('结构层门禁接线到判定链', () => {
  test('合规细纲：outline 与 structure 步骤都跑且不添乱', async () => {
    const root = makeProject();
    writeOutline(root, 1, GOOD_OUTLINE);
    const file = writeChapter(root, 1, '周明赶到码头，雨还没停。\n那一夜是雨夜，他第一次没有逃走。\n');
    const graph = buildDepGraph(root, 1);
    const result = await evaluate({
      projectRoot: root,
      chapterPath: file,
      outlinePath: graph.outlineFile,
      chapter: 1,
      strict: true,
      storyCli: null,
      requiredScenes: graph.requiredScenes,
      config: { outlineContractStrict: false },
    });
    assert.equal(result.usage.outline.status === 'unavailable', false, JSON.stringify(result.usage.outline));
    assert.notEqual(result.verdict, 'block', JSON.stringify(result.findings.filter((f) => f.gate === 'blocking')));
  });

  test('不合规细纲：宽松模式降为 review_required，不阻断；strict 契约才阻断', async () => {
    const root = makeProject();
    const bad = GOOD_OUTLINE.replace('- **目标情绪**：压抑 → 释然', '- **目标情绪**：[待补充]');
    const outlineFile = writeOutline(root, 1, bad);
    const file = writeChapter(root, 1, '周明赶到码头，雨还没停。\n那一夜是雨夜，他第一次没有逃走。\n');
    const lenient = await evaluate({
      projectRoot: root, chapterPath: file, outlinePath: outlineFile, chapter: 1, strict: true, storyCli: null,
      requiredScenes: ['码头', '雨夜'], config: { outlineContractStrict: false },
    });
    const hit = lenient.findings.find((f) => f.ruleId === 'INK-OUTLINE-002');
    assert.ok(hit, JSON.stringify(lenient.findings.map((f) => f.ruleId)));
    assert.equal(hit.gate, 'review_required');
    assert.notEqual(lenient.verdict, 'block');

    const strict = await evaluate({
      projectRoot: root, chapterPath: file, outlinePath: outlineFile, chapter: 1, strict: true, storyCli: null,
      requiredScenes: ['码头', '雨夜'], config: { outlineContractStrict: true },
    });
    const hit2 = strict.findings.find((f) => f.ruleId === 'INK-OUTLINE-002');
    assert.equal(hit2.gate, 'blocking');
    assert.equal(strict.verdict, 'block');
  });

  test('跨章阶段回退：第2章退回第6阶段而前文已到第8阶段 → review_required', () => {
    const root = makeProject();
    writeOutline(root, 1, GOOD_OUTLINE); // 第1章：磨难（第8阶段）
    writeOutline(root, 2, GOOD_OUTLINE.replace('stage: ordeal', 'stage: tests_allies_enemies'));
    const r = checkStructureGate({ projectRoot: root, chapter: 2 });
    const hit = r.findings.find((f) => f.ruleId === 'INK-HERO-004');
    assert.ok(hit, JSON.stringify(r.findings));
    assert.equal(hit.gate, 'review_required');
    assert.equal(r.previous.maxOrder, 8);
  });

  test('checkStructureGate：required 缺声明即 blocking', () => {
    const root = makeProject();
    writeOutline(root, 1, GOOD_OUTLINE.replace(/hero_journey:[\s\S]*?end_state: 独自面对雨夜\n/, ''));
    const r = checkStructureGate({ projectRoot: root, chapter: 1, required: true });
    assert.ok(r.findings.some((f) => f.ruleId === 'INK-HERO-001' && f.gate === 'blocking'));
  });
});

describe('依赖闭合语义化', () => {
  test('字符串 DSL 解析', () => {
    assert.equal(parseSceneRequirement('?夜雨').soft, true);
    assert.equal(parseSceneRequirement('!替身').forbid, true);
    const ordered = parseSceneRequirement('2|母亲来电');
    assert.equal(ordered.order, 2);
    assert.equal(ordered.text, '母亲来电');
    const anySpec = parseSceneRequirement('任一：白昼|晨昏');
    assert.deepEqual(anySpec.any, ['白昼', '晨昏']);
    assert.equal(parseSceneRequirement('/雨夜|夜雨/').regex, true);
  });

  test('顺序违背：order 小的场景后出现 → INK-DEP-002 blocking', () => {
    const r = checkDependencyClosure({ text: '母亲来电了。过了很久，才是码头告别。', requiredScenes: ['1|码头告别', '2|母亲来电'] });
    assert.equal(r.ok, false);
    assert.equal(r.orderViolations.length, 1);
    assert.ok(r.findings.some((f) => f.ruleId === RULE.DEPENDENCY_ORDER && f.gate === 'blocking'));
  });

  test('顺序正确时不报', () => {
    const r = checkDependencyClosure({ text: '码头告别之后，母亲来电了。', requiredScenes: ['1|码头告别', '2|母亲来电'] });
    assert.equal(r.ok, true, JSON.stringify(r.findings));
  });

  test('禁写项出现 → INK-DEP-003 blocking', () => {
    const r = checkDependencyClosure({ text: '替身从门外走进来。', requiredScenes: ['!替身'] });
    assert.equal(r.ok, false);
    assert.deepEqual(r.forbiddenHits, ['替身']);
    assert.ok(r.findings.some((f) => f.ruleId === RULE.DEPENDENCY_FORBIDDEN));
  });

  test('软要求缺失只提醒（advisory），不阻断', () => {
    const r = checkDependencyClosure({ text: '雨停了。', requiredScenes: ['?夜雨', '雨'] });
    assert.equal(r.ok, true);
    assert.deepEqual(r.missingSoft, ['夜雨']);
    assert.ok(r.findings.some((f) => f.ruleId === RULE.DEPENDENCY_SOFT && f.gate === 'advisory'));
  });

  test('任一（any-of）命中即落地', () => {
    const r = checkDependencyClosure({ text: '天色已近晨昏。', requiredScenes: ['任一：白昼|晨昏'] });
    assert.equal(r.ok, true);
    assert.equal(r.missing.length, 0);
  });

  test('对象形式与顺序', () => {
    const reqs = [{ text: '码头', order: 1 }, { text: '雨夜', order: 2, soft: true }];
    const good = checkDependencyClosure({ text: '他来到码头。入夜后是雨夜。', requiredScenes: reqs });
    assert.equal(good.ok, true);
    const bad = checkDependencyClosure({ text: '雨夜先来。码头后到。', requiredScenes: reqs });
    assert.equal(bad.ok, false);
    assert.equal(bad.orderViolations.length, 1);
  });
});

describe('任务包结构块与记忆可见性', () => {
  test('结构任务卡进入任务包，且必写场景按语义渲染', () => {
    const root = makeProject();
    writeOutline(root, 1, GOOD_OUTLINE);
    const graph = buildDepGraph(root, 1);
    assert.equal(graph.hero.stage, 'ordeal');
    const packed = packTaskPackage({ projectRoot: root, depGraph: graph, records: [], config: {}, instructions: '按细纲写作。' });
    assert.ok(packed.text.includes('【本章结构任务｜英雄之旅 第8/12阶段】'), packed.text.slice(0, 600));
    assert.ok(packed.text.includes('阶段功能：主角在码头送别母亲，旧逃避彻底失效'));
    assert.ok(packed.text.includes('关键转折：他第一次说出留下来'));
    assert.ok(packed.text.includes('弧光位移：逃避 → 承担'));
    assert.ok(packed.text.includes('[顺序1] 码头'));
    assert.ok(packed.text.includes('[软性·可缺] 老屋'));
  });

  test('未声明阶段不产出结构块', () => {
    assert.equal(renderStructureBlock({ hero: parseHeroJourney({}) }), '');
  });

  test('story_design 对写手与 scout 不可见，对架构师可见', () => {
    const rec = { id: 'm1', kind: 'story_design', assertion: '第三章让母亲消失' };
    assert.equal(isVisibleTo(rec, 'inkwell-writer'), false);
    assert.equal(isVisibleTo(rec, 'inkwell-scout'), false);
    assert.equal(isVisibleTo(rec, 'inkwell-architect'), true);
    assert.equal(isVisibleTo(rec, 'inkwell-chief'), true);
    // 非设计类的 L0 偏好仍然对写手可见
    assert.equal(isVisibleTo({ kind: 'prose_style', assertion: '句子要短' }, 'inkwell-writer'), true);
    assert.equal(isVisibleTo({ kind: 'world_fact', assertion: '雨城常年多雨' }, 'inkwell-writer'), true);
  });
});

describe('dispatcher rc.4 兼容', () => {
  test('从自然语言回执里提取 JSON 对象（含代码块与多对象）', () => {
    const text = '完成了，说明如下。\n```json\n{"summary":"写完了","files":[".inkwell/staging/chapter-001.md"]}\n```\n收工。';
    const obj = extractJsonObject(text);
    assert.equal(obj.summary, '写完了');
    assert.deepEqual(obj.files, ['.inkwell/staging/chapter-001.md']);
    assert.equal(extractJsonObject('没有 JSON'), null);
    const raw = extractJsonObject('先说明 {不是 JSON} 然后 {"a":1,"b":{"c":"}"}} 结束');
    assert.equal(raw.b.c, '}');
  });

  test('parseSubagentResult：旧宿主 structured 优先；rc.4 走 output 文本块', () => {
    const schema = buildOutputSchema({ output_contract: { summary_max_chars: 200, files: ['正文'] } });
    const legacy = parseSubagentResult({ stopReason: 'completed', structured: { summary: '旧', files: ['a'] } }, { outputSchema: schema });
    assert.equal(legacy.structured.summary, '旧');

    const rc4 = parseSubagentResult({
      stopReason: 'completed',
      output: [{ type: 'text', text: '思路说明\n```json\n{"summary":"新","files":[".inkwell/staging/chapter-001.md"]}\n```' }],
    }, { outputSchema: schema });
    assert.equal(rc4.structured.summary, '新');
    assert.deepEqual(rc4.structured.files, ['.inkwell/staging/chapter-001.md']);
  });

  test('回执格式说明列出必填与选填字段', () => {
    const note = buildReturnFormatNote(buildOutputSchema({ output_contract: { summary_max_chars: 800, files: ['正文'], required_sections: ['核心要点'] } }));
    assert.ok(note.includes('【回执格式】'));
    assert.ok(note.includes('summary（string，必填）'));
    assert.ok(note.includes('pending_decisions'));
  });

  test('dispatch 不再向 startActivation 传 outputSchema，并从 rc.4 回执解析出结构化结果', async () => {
    let captured = null;
    const fake = {
      startActivation: async (req) => {
        captured = req;
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: '写好了。\n```json\n{"summary":"雨夜告别","files":[".inkwell/staging/chapter-001.md"],"findings":[]}\n```' }],
          }),
        };
      },
    };
    const d = new Dispatcher({ subagents: fake, parent: {}, maxParallel: 2 });
    const schema = buildOutputSchema({ output_contract: { summary_max_chars: 200, files: ['正文'] } });
    const r = await d.dispatch({ role: 'writer', preset: 'inkwell-writer', name: 'writer', label: '写作', taskPackage: '任务', cwd: '.', outputSchema: schema });
    assert.equal(captured.outputSchema, undefined);
    assert.ok(captured.prompt[0].text.includes('【回执格式】'));
    assert.equal(r.structured.summary, '雨夜告别');
    assert.equal(r.structured.files[0], '.inkwell/staging/chapter-001.md');
    assert.equal(r.stopReason, 'completed');
  });
});

describe('守护钩子：角色解析与写集（rc.4 ToolExecution）', () => {
  test('resolveRoleId 支持 agent.session → preset 服务', () => {
    const session = { id: 's-1' };
    const service = { presetForSession: (s) => (s === session ? 'inkwell-architect' : null) };
    assert.equal(resolveRoleId({ agent: { session } }, null, service), 'inkwell-architect');
    assert.equal(resolveRoleId({ agentPreset: 'inkwell-writer' }), 'inkwell-writer');
    assert.equal(resolveRoleId({ agent: { session } }, null, { presetForSession: () => null }), null);
    const remote = { remoteComposedPreset: (a) => `inkwell-${a.kind}` };
    assert.equal(resolveRoleId({ agent: { kind: 'lint' } }, null, remote), 'inkwell-lint');
  });

  test('guardRoleScope：写手不得写设定外目录，写暂存区放行', () => {
    const root = makeProject();
    const service = { presetForSession: () => 'inkwell-writer' };
    const session = { id: 's' };
    const deny = guardRoleScope({ name: 'write', arguments: { path: path.join(root, 'plot', 'notes.md') }, agent: { session } }, {}, root, null, service);
    assert.ok(deny && deny.includes('inkwell-writer'), String(deny));
    const allow = guardRoleScope({ name: 'write', arguments: { path: path.join(root, '.inkwell', 'staging', 'chapter-001.md') }, agent: { session } }, {}, root, null, service);
    assert.equal(allow, null);
    // 真相源目录交给 guardWriteIntent 处理（角色检查不越权重复）
    const truth = guardRoleScope({ name: 'write', arguments: { path: path.join(root, '大纲', '细纲_第001章.md') }, agent: { session } }, {}, root, null, service);
    assert.equal(truth, null);
    const denyIntent = guardWriteIntent({ name: 'write', arguments: { path: path.join(root, '大纲', '细纲_第001章.md') } }, {}, root);
    assert.ok(denyIntent && denyIntent.includes('真相源目录'));
  });

  test('apply 注册 ctx.tools.guard 终局护栏', () => {
    let guardFn = null;
    const sections = [];
    const tools = [];
    const commands = [];
    const ctx = {
      config: {},
      systemPrompt: { section: (s) => sections.push(s) },
      tools: { register: (t) => tools.push(t), guard: (fn) => { guardFn = fn; } },
      commands: { register: (c) => commands.push(c) },
      on: () => {},
    };
    apply(ctx);
    assert.equal(typeof guardFn, 'function');
    assert.equal(tools.length, MODEL_TOOLS.length);
    assert.equal(tools.length, 13);
    assert.equal(new Set(tools.map((t) => t.name)).size, tools.length);
    assert.ok(tools.some((t) => t.name === 'inkwell_structure_report'));
    assert.ok(tools.some((t) => t.name === 'inkwell_chapter_commit'));
    assert.ok(tools.some((t) => t.name === 'inkwell_memory_propose'));
    assert.equal(commands.length, COMMANDS.length);
    assert.equal(commands.length, 14);
    assert.equal(new Set(commands.map((c) => c.name)).size, commands.length);
    assert.ok(commands.every((c) => typeof c.description === 'string' && c.description.trim().length > 0));
    assert.ok(commands.some((c) => c.name === 'inkwell-ack'));
    assert.ok(commands.some((c) => c.name === 'inkwell-commit'));
    assert.ok(sections.some((s) => s.name === 'inkwell:constitution'));
    assert.ok(sections.some((s) => s.name === 'inkwell:pointer'));
  });
});
