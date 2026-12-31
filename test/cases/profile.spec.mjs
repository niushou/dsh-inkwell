import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject } from '../helpers.mjs';
import {
  DEFAULT_CONFIG, PROFILE_LABELS, PROFILE_NAMES, applyProfile, loadConfig, normalizeConfig,
  profileOf, profileSwitches, readConfigFile, saveProfile,
} from '../../lib/core/config.js';
import { inspectStructure } from '../../lib/gates/structure-gate.js';
import { scanHeroStages, listOutlineFiles } from '../../lib/story/hero-journey.js';
import { parseYaml, splitFrontMatter } from '../../lib/core/yaml-lite.js';
import * as mirror from '../../lib/ledger/oh-mirror.js';

function writeOutline(root, chapter, stages) {
  const dir = path.join(root, '大纲');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `细纲_第${String(chapter).padStart(3, '0')}章.md`);
  const fm = stages === null ? '' : `---\nhero_journey:\n${stages}\n---\n`;
  fs.writeFileSync(file, `${fm}# 第${chapter}章细纲\n`, 'utf8');
  return file;
}

describe('配置归一化（笔误不得静默关掉检查）', () => {
  test('越界数值被夹到边界', () => {
    const c = normalizeConfig({
      heroMaxStageJump: 99,
      maxParallel: 0,
      maxDepth: 9,
      taskPackBudgetTokens: -5,
      memoryBudgetBytes: 10,
      wordCountTolerance: 9,
    });
    assert.equal(c.heroMaxStageJump, 12);
    assert.equal(c.maxParallel, 1);
    assert.equal(c.maxDepth, 2);
    assert.equal(c.taskPackBudgetTokens, 500);
    assert.equal(c.memoryBudgetBytes, 256);
    assert.equal(c.wordCountTolerance, 0.5);
  });

  test('跳阶阈值 0 也夹成 1（不允许把规则关掉）', () => {
    assert.equal(normalizeConfig({ heroMaxStageJump: 0 }).heroMaxStageJump, 1);
    assert.equal(normalizeConfig({ heroMaxStageJump: '3' }).heroMaxStageJump, 3);
  });

  test('非数字回退默认值', () => {
    const c = normalizeConfig({ memoryBudgetBytes: 'abc', triggerBlockTopK: null });
    assert.equal(c.memoryBudgetBytes, DEFAULT_CONFIG.memoryBudgetBytes);
    assert.equal(c.triggerBlockTopK, DEFAULT_CONFIG.triggerBlockTopK);
  });

  test('枚举白名单与 root 兜底', () => {
    assert.equal(normalizeConfig({ collaborationMode: 'free' }).collaborationMode, 'co-write');
    assert.equal(normalizeConfig({ collaborationMode: 'ai-draft' }).collaborationMode, 'ai-draft');
    assert.equal(normalizeConfig({ root: 'C:\\abs\\dir' }).root, '.inkwell');
    assert.equal(normalizeConfig({ root: '  .工作区/ ' }).root, '.工作区');
  });

  test('布尔字符串归一（"false" 不能被当成 true）', () => {
    assert.equal(normalizeConfig({ strict: 'false' }).strict, false);
    assert.equal(normalizeConfig({ heroJourneyRequired: 'true' }).heroJourneyRequired, true);
    assert.equal(normalizeConfig({ outlineContractStrict: 1 }).outlineContractStrict, true);
  });
});

describe('结构档（与阻断档 strict 是两个维度）', () => {
  test('profileOf 四态', () => {
    assert.equal(profileOf({ outlineContractStrict: false, heroJourneyRequired: false }), 'loose');
    assert.equal(profileOf({ outlineContractStrict: false, heroJourneyRequired: true }), 'standard');
    assert.equal(profileOf({ outlineContractStrict: true, heroJourneyRequired: true }), 'enforced');
    assert.equal(profileOf({ outlineContractStrict: true, heroJourneyRequired: false }), 'partial');
  });

  test('applyProfile 只改两个结构开关，不动阻断档', () => {
    const c = applyProfile({ strict: false, taskPackBudgetTokens: 9000 }, 'enforced');
    assert.equal(c.heroJourneyRequired, true);
    assert.equal(c.outlineContractStrict, true);
    assert.equal(c.strict, false);
    assert.equal(c.taskPackBudgetTokens, 9000);
  });

  test('未知档名抛 CONFIG_INVALID，不静默回退', () => {
    assert.throws(() => profileSwitches('严格'), (err) => err.code === 'CONFIG_INVALID');
    assert.deepEqual(PROFILE_NAMES, ['loose', 'standard', 'enforced']);
    assert.ok(PROFILE_LABELS.enforced);
  });
});

describe('配置文件读写', () => {
  test('新项目切档即建文件，且能被 loadConfig 读回', () => {
    const root = makeProject();
    const before = readConfigFile(root);
    assert.equal(before.exists, false);
    const r = saveProfile(root, 'standard');
    assert.equal(r.before, 'loose');
    assert.equal(r.after, 'standard');
    const config = loadConfig(root, {});
    assert.equal(config._profile, 'standard');
    assert.equal(config.heroJourneyRequired, true);
    assert.equal(config.outlineContractStrict, false);
  });

  test('切档保留作者手写的其它键', () => {
    const root = makeProject();
    const file = path.join(root, '墨井', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ strict: false, taskPackBudgetTokens: 9000, myNote: '手写备注' }), 'utf8');
    saveProfile(root, 'enforced');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.myNote, '手写备注');
    assert.equal(saved.taskPackBudgetTokens, 9000);
    assert.equal(saved.strict, false);
    assert.equal(saved.heroJourneyRequired, true);
    assert.equal(saved.outlineContractStrict, true);
  });

  test('配置文件损坏：saveProfile 拒绝覆盖，loadConfig 回退默认并标注', () => {
    const root = makeProject();
    const file = path.join(root, '墨井', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ 这不是 JSON', 'utf8');
    assert.throws(() => saveProfile(root, 'standard'), (err) => err.code === 'CONFIG_INVALID');
    assert.equal(fs.readFileSync(file, 'utf8'), '{ 这不是 JSON');
    const config = loadConfig(root, {});
    assert.equal(config._sources.fileConfig, 'parse-error');
    assert.ok(config._fileError);
    assert.equal(config.strict, DEFAULT_CONFIG.strict);
  });

  test('覆盖优先级：项目文件 > 插件行配置 > 默认值', () => {
    const root = makeProject();
    const file = path.join(root, '墨井', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ heroJourneyRequired: false }), 'utf8');
    const config = loadConfig(root, { heroJourneyRequired: true, maxParallel: 5 });
    assert.equal(config.heroJourneyRequired, false, '项目文件必须压过插件配置');
    assert.equal(config.maxParallel, 5);
  });
});

describe('结构体检（只读，全书视角）', () => {
  test('三章阶段卡：覆盖度、缺阶段、无阻断', () => {
    const root = makeProject();
    writeOutline(root, 1, '  stage: ordinary_world\n  function: 建立日常\n  turn: 订单出了岔子');
    writeOutline(root, 2, '  stage: ordeal\n  function: 旧策略失效\n  turn: 失去工作');
    writeOutline(root, 3, '  stage: reward\n  function: 拿到真相\n  turn: 误以为结束');
    const r = inspectStructure({ projectRoot: root });
    assert.equal(r.exists, true);
    assert.equal(r.total, 3);
    assert.equal(r.declared, 3);
    assert.equal(r.coverage.covered, 3);
    assert.equal(r.coverage.missing.length, 9);
    assert.equal(r.undeclared.length, 0);
    assert.equal(r.ready, true);
    // 1 → 8 跨 7 阶，只记 advisory，不阻断
    const jump = r.chapters[1].findings.find((f) => f.ruleId === 'INK-HERO-005');
    assert.ok(jump, JSON.stringify(r.chapters[1].findings));
    assert.equal(jump.gate, 'advisory');
    assert.equal(r.chapters[1].actLabel, '第二幕·启蒙');
  });

  test('未声明章节：宽松档放过，required 档 blocking', () => {
    const root = makeProject();
    writeOutline(root, 1, '  stage: ordinary_world\n  function: 建立日常\n  turn: 出事');
    writeOutline(root, 2, null);
    const loose = inspectStructure({ projectRoot: root });
    assert.equal(loose.undeclared.length, 1);
    assert.equal(loose.ready, true);
    const strict = inspectStructure({ projectRoot: root, required: true });
    assert.equal(strict.ready, false);
    assert.ok(strict.findings.some((f) => f.ruleId === 'INK-HERO-001' && f.gate === 'blocking'));
  });

  test('阶段回退在全书视角被检出（review_required）', () => {
    const root = makeProject();
    writeOutline(root, 1, '  stage: ordeal\n  function: 至暗\n  turn: 旧我死去');
    writeOutline(root, 2, '  stage: tests_allies_enemies\n  function: 试炼\n  turn: 结盟');
    const r = inspectStructure({ projectRoot: root });
    const back = r.chapters[1].findings.find((f) => f.ruleId === 'INK-HERO-004');
    assert.ok(back, JSON.stringify(r.chapters[1].findings));
    assert.equal(back.gate, 'review_required');
    assert.equal(r.ready, true, '回退不是阻断项');
  });

  test('没有大纲目录时不抛错', () => {
    const root = makeProject();
    const r = inspectStructure({ projectRoot: root });
    assert.equal(r.exists, false);
    assert.equal(r.total, 0);
    assert.equal(r.ready, true);
  });
});

describe('大纲文件识别（防止把卷纲当章节）', () => {
  test('卷纲被过滤，分卷子目录被递归扫到', () => {
    const root = makeProject();
    const dir = path.join(root, '大纲');
    fs.mkdirSync(path.join(dir, '第一卷'), { recursive: true });
    fs.writeFileSync(path.join(dir, '卷纲2.md'), '---\nhero_journey:\n  stage: ordeal\n---\n', 'utf8');
    fs.writeFileSync(path.join(dir, '创作笔记.md'), '---\nhero_journey:\n  stage: reward\n---\n', 'utf8');
    fs.writeFileSync(path.join(dir, '第一卷', '细纲_第002章.md'), '---\nhero_journey:\n  stage: call_to_adventure\n  function: 召唤\n  turn: 有人来敲门\n---\n', 'utf8');

    const files = listOutlineFiles(dir, {
      readdirSync: (d, o) => fs.readdirSync(d, o),
    });
    assert.equal(files.length, 1, JSON.stringify(files));
    assert.ok(files[0].endsWith('细纲_第002章.md'));

    const stages = scanHeroStages(dir, {
      readdirSync: (d, o) => fs.readdirSync(d, o),
      readFileSync: (f, enc) => fs.readFileSync(f, enc),
      splitFrontMatter,
      parseYaml,
    });
    assert.equal(stages.length, 1);
    assert.equal(stages[0].chapter, 2);
    assert.equal(stages[0].stage, 'call_to_adventure');
  });
});

describe('派生镜像运行时守门（单向 story → oh）', () => {
  test('镜像写入目标越界即抛错', () => {
    const root = makeProject();
    const ok = mirror.assertMirrorWriteTarget(root, path.join(root, '墨井', 'ledger', 'mirror', '_tracking-state.json'));
    assert.ok(ok.endsWith('_tracking-state.json'));
    assert.throws(
      () => mirror.assertMirrorWriteTarget(root, path.join(root, '正文', 'chapters', 'chapter-01.md')),
      (err) => err.code === 'PATH_DENIED',
    );
    assert.throws(
      () => mirror.assertMirrorWriteTarget(root, path.join(root, '墨井', 'ledger', 'mirror-backup', 'x.json')),
      (err) => err.code === 'PATH_DENIED',
      '前缀相同但不是子目录时必须拒绝',
    );
  });

  test('writeOhMirror 仍落在镜像目录且可 diff', () => {
    const root = makeProject();
    const file = mirror.writeOhMirror(root);
    assert.ok(file.includes(path.join('墨井', 'ledger', 'mirror')));
    assert.equal(mirror.diffMirror(root).ok, true);
  });
});
