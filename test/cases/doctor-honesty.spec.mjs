import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, tempDir } from '../helpers.mjs';
import {
  runDoctor,
  formatDoctor,
  referencedSkillNames,
  WANTED_SKILLS,
} from '../../lib/core/doctor.js';
import { listCharacters } from '../../lib/ledger/story-project.js';

function touch(file, text = 'x\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

/** 与 contracts 引用完全匹配的 skills 夹具（用于验证全解析与文本诚实性）。 */
function fullSkillsRoot() {
  const root = tempDir('inkwell-doctor-skills-');
  const setup = path.join(root, 'story-setup');
  touch(path.join(setup, 'SKILL.md'), '# story-setup\n');
  for (const rel of [
    'references/agent-references/long-architect-rules.md',
    'references/agent-references/flow-outline.md',
    'references/agent-references/flow-drafting.md',
    'references/agent-references/long-writer-rules.md',
    'references/agent-references/banned-words.md',
    'references/agent-references/deslop-guide.md',
    'references/agent-references/long-consistency-rules.md',
    'references/agent-references/style-resolution.md',
    'references/templates/rules/story-consistency.md',
    'references/agent-references/genre-styles/通用长篇.md',
  ]) touch(path.join(setup, rel));
  touch(path.join(root, 'sw-story-structure', 'SKILL.md'), '# sw\n## 一、结构的层级（麦基）\n## 十、结构诊断清单\n## 十一、工作流程\n');
  touch(path.join(root, 'plot-structure', 'SKILL.md'));
  for (const rel of ['structure-models.md', 'outlining-ladder.md', 'snowflake.md', 'chapter-plan.md']) {
    touch(path.join(root, 'plot-structure', 'references', rel));
  }
  touch(path.join(root, 'story-deslop', 'SKILL.md'));
  return root;
}

describe('墨井体检诚实性（doctor-honesty）', () => {
  test('WANTED_SKILLS 由 7 份角色契约聚合得出，不再硬编码过期技能名', () => {
    assert.deepEqual(referencedSkillNames(), ['plot-structure', 'story-deslop', 'story-setup', 'sw-story-structure']);
    assert.deepEqual([...WANTED_SKILLS], ['plot-structure', 'story-deslop', 'story-setup', 'sw-story-structure']);
    assert.equal(WANTED_SKILLS.includes('story-long-write'), false);
  });

  test('外部引用缺失在报告与文本中如实可见，完整 skills 根下全部解析并回显 roots', async () => {
    const root = makeProject('inkwell-doctor-honesty-');
    const full = fullSkillsRoot();
    const okReport = await runDoctor(root, { skillRoots: [full] });
    assert.equal(okReport.skills.allRefsResolved, true, `完整夹具应全部解析：${JSON.stringify(okReport.refs.externalMissingDetail)}`);
    assert.deepEqual(okReport.refs.externalMissing, []);
    assert.deepEqual(okReport.refs.skillsRoots, [full]);
    assert.deepEqual(okReport.skills.skillsRoots, [full]);
    const okText = formatDoctor(okReport);
    assert.ok(okText.includes('外部技能引用：全部已解析'), okText);
    assert.ok(okReport.skills.referenced.every((x) => x.installed === true), 'referenced 应全部已安装');

    const blank = tempDir('inkwell-doctor-blank-skills-');
    const badReport = await runDoctor(root, { skillRoots: [blank] });
    assert.equal(badReport.skills.allRefsResolved, false);
    assert.ok(badReport.refs.externalMissing.length > 0, '空 skills 根必须报告外部引用缺失');
    assert.ok(badReport.refs.externalMissingDetail.some((d) => d.reason === 'missing-skill'));
    const badText = formatDoctor(badReport);
    assert.ok(badText.includes('外部技能引用缺失（不阻断）：'), badText);
    assert.ok(badText.includes('story-setup') && badText.includes('sw-story-structure'), '缺失明细应点名具体技能');
  });

  test('镜像缺失与真实偏差文案区分，不把新书未生成误报为偏差', async () => {
    const root = makeProject('inkwell-doctor-mirror-');
    const report = await runDoctor(root, { skillRoots: [fullSkillsRoot()] });
    assert.equal(report.ledger.mirrorConsistent, false);
    assert.equal(report.ledger.mirrorReason, 'missing-mirror');
    const text = formatDoctor(report);
    assert.ok(text.includes('派生镜像未生成（新书正常，首次提交后生成）'), text);
    assert.ok(!text.includes('派生镜像有偏差'), '镜像缺失不得写成有偏差');

    const driftText = formatDoctor({ ...report, ledger: { ...report.ledger, mirrorConsistent: false, mirrorReason: 'drift', differences: [{ field: 'state' }] } });
    assert.ok(driftText.includes('派生镜像有偏差'), '真实 drift 必须明确报有偏差');
  });

  test('word-count 漂移告警：front matter 申报字数与正文实际不一致时显式提示', async () => {
    const root = makeProject('inkwell-doctor-drift-');
    const ch = path.join(root, 'chapters', 'chapter-01.md');
    touch(ch, '---\ntitle: 第一章\nnumber: 1\nword-count: 999\n---\n\n短正文。\n');
    const report = await runDoctor(root, { skillRoots: [fullSkillsRoot()] });
    assert.equal(report.wordCountDrift.length, 1, JSON.stringify(report.wordCountDrift));
    assert.equal(report.wordCountDrift[0].chapter, 1);
    assert.equal(report.wordCountDrift[0].declared, 999);
    assert.notEqual(report.wordCountDrift[0].actual, 999);
    const text = formatDoctor(report);
    assert.ok(text.includes('字数漂移'), text);
    assert.ok((report.warnings || []).some((w) => w.includes('word-count') && w.includes('chapter-01.md')), JSON.stringify(report.warnings));
  });

  test('_index.md 等隐藏/索引文件不计入角色数，doctor 角色计数真实', async () => {
    const root = makeProject('inkwell-doctor-characters-');
    touch(path.join(root, 'characters', '_index.md'), '# 角色索引\n');
    touch(path.join(root, 'characters', '.hidden.md'), 'x\n');
    touch(path.join(root, 'characters', '张三.md'), '# 张三\n');
    assert.equal(listCharacters(root).length, 1);
    const report = await runDoctor(root, { skillRoots: [fullSkillsRoot()] });
    assert.equal(report.characters, 1);
    assert.ok(formatDoctor(report).includes('角色 1'));
  });

  test('doctor 展示派单运行态与失败回执计数（来自 per-run 运行档案）', async () => {
    const root = makeProject('inkwell-doctor-deleg-');
    const { DelegationCoordinator } = await import('../../lib/orchestrator/delegate.js');
    const coord = new DelegationCoordinator({ maxParallel: 2, maxDelegationsPerChapter: 8 });
    const lease = coord.acquire(root, { chapter: 3, toolName: 'inkwell_writer' });
    coord.update(root, lease.id, { contractInjected: true, contractBlockBytes: 120 });
    coord.release(root, lease.id, { reason: 'tool-failed', outcome: 'error' });
    const lease2 = coord.acquire(root, { chapter: 4, toolName: 'inkwell_continuity' });
    coord.release(root, lease2.id, { reason: 'subagent-end', outcome: 'ok', receiptValid: false, receiptErrors: ['非 JSON'] });
    const report = await runDoctor(root, { skillRoots: [fullSkillsRoot()] });
    assert.equal(report.delegations.total, 2);
    assert.equal(report.delegations.failedOutcomes, 1, `失败/坏回执计数应只统计终态失败：${JSON.stringify(report.delegations)}`);
    const text = formatDoctor(report);
    assert.ok(text.includes('派单运行态：活跃租约 0 个｜累计留痕 2 条｜失败/超时/坏回执 1 条'), text);
  });
});
