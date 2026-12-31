import { describe, test, assert } from '../harness.mjs';
import { makeProject } from '../helpers.mjs';
import { runDoctor, guardWriteIntent, CONSTITUTION_TEXT } from '../../index.js';
import { loadConfig } from '../../lib/core/config.js';

describe('墨井体检', () => {
  test('体检报告包含技能、story CLI、门禁脚本与账本状态', async () => {
    const root = makeProject();
    const report = await runDoctor(root);
    assert.equal(report.projectRoot, root);
    assert.equal(report.isStoryProject, true);
    assert.ok(Array.isArray(report.skills.wanted));
    assert.equal(report.skills.wanted.length, 4);
    assert.ok('installed' in report.skills.wanted[0]);
    assert.ok('storySkillsFamily' in report.skills);
    assert.ok(typeof report.storyCli.available === 'boolean');
    assert.ok(Array.isArray(report.storyCli.commands));
    assert.ok(report.gateScripts.allPresent);
    assert.equal(report.gateScripts.files.length, 7);
    assert.equal(report.contracts.total, 7);
    assert.equal(report.contracts.failed.length, 0);
    assert.equal(typeof report.ledger.revision, 'number');
    assert.equal(typeof report.ledger.mirrorConsistent, 'boolean');
    assert.ok(report.paths.inkwell.includes('墨井'));
  });

  test('体检能指出 story-skills 家族缺口', async () => {
    const root = makeProject();
    const report = await runDoctor(root);
    // 无 skill 根的环境（如 CI）两者都是 0；有 skill 根时缺口数不得超过总数
    assert.equal(typeof report.skills.storySkillsFamily.total, 'number');
    assert.ok(report.skills.storySkillsFamily.total >= 0);
    assert.ok(report.skills.storySkillsFamily.missing <= report.skills.storySkillsFamily.total);
  });

  test('旁路封堵：原始 fs 工具写真相源目录被拒绝', () => {
    const root = makeProject();
    const config = loadConfig(root, {});
    const denial = guardWriteIntent(
      { name: 'write', arguments: { path: `${root}/正文/chapter-01.md` } },
      config,
      root,
    );
    assert.ok(denial, '应拒绝写正文目录');
    assert.ok(denial.includes('inkwell_submit_chapter'));
  });

  test('草稿区写入放行', () => {
    const root = makeProject();
    const config = loadConfig(root, {});
    const denial = guardWriteIntent(
      { name: 'write', arguments: { path: `${root}/.inkwell/staging/chapter-01.md` } },
      config,
      root,
    );
    assert.equal(denial, null);
  });

  test('非写操作不受影响', () => {
    const root = makeProject();
    const config = loadConfig(root, {});
    const denial = guardWriteIntent(
      { name: 'read', arguments: { path: `${root}/正文/chapter-01.md` } },
      config,
      root,
    );
    assert.equal(denial, null);
  });

  test('宪法文本恒定且包含十条铁律要点', () => {
    assert.ok(CONSTITUTION_TEXT.includes('唯一真相源'));
    assert.ok(CONSTITUTION_TEXT.includes('判定链'));
    assert.ok(CONSTITUTION_TEXT.includes('不能自己批'));
    assert.ok(CONSTITUTION_TEXT.includes('写手只写正文'));
  });
});