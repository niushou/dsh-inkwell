import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, tempDir } from '../helpers.mjs';
import { StoryCli } from '../../lib/story-cli/api.js';
import { evaluate } from '../../lib/gates/chain.js';
import { ErrorCodes } from '../../lib/core/errors.js';

describe('端到端：真实 story 项目 + 真实 story CLI', () => {
  test('矛盾注入能被判定链抓住', async () => {
    const root = tempDir('inkwell-e2e-');
    const cli = await StoryCli.create({ projectRoot: root, force: true });
    if (!cli.available) {
      // 未安装 story CLI 的环境（如 CI）：判定链必须 fail-closed，
      // 把依赖不可用显式报成 unavailable，绝不静默判 pass。
      const bare = makeProject('inkwell-e2e-nocli-');
      const result = await evaluate({ projectRoot: bare, chapter: 1, mode: 'append', strict: true, storyCli: cli });
      assert.notEqual(result.verdict, 'pass', '依赖不可用时不得判定为 pass');
      assert.ok((result.unavailableSteps || []).length > 0, '必须显式列出不可用步骤');
      return;
    }
    assert.ok(cli.has('init'));

    // 建项目 + 两章 + 一个已故角色
    await cli.run('init', ['矛盾测试', '--dir', root, '--force']);
    await cli.run('add', ['chapter', '一', '--number', '1', '--path', root]);
    await cli.run('add', ['chapter', '二', '--number', '2', '--path', root]);
    await cli.run('add', ['character', 'Zhou', '--role', 'supporting', '--status', 'deceased', '--path', root]);

    // 第一章写真正的正文：脚手架模板里的占位提纲没有收尾标点，
    // 会被退化门禁判成「截断」——那是门禁在正确工作，不是误伤。
    const firstChapter = path.join(root, 'chapters', 'chapter-01.md');
    const firstRaw = fs.readFileSync(firstChapter, 'utf8');
    const firstIdx = firstRaw.indexOf('## Chapter Text');
    fs.writeFileSync(
      firstChapter,
      `${firstRaw.slice(0, firstIdx)}## Chapter Text\n\n他站在屋檐下，等雨停。街上没有人，只有风从巷口灌进来。\n`,
      'utf8',
    );

    // 第二章把已故角色写进 cast，并在正文里提到未申报的角色
    const chapterFile = path.join(root, 'chapters', 'chapter-02.md');
    let raw = fs.readFileSync(chapterFile, 'utf8');
    raw = raw.replace('characters: []', 'characters: [zhou]');
    const idx = raw.indexOf('## Chapter Text');
    raw = `${raw.slice(0, idx)}## Chapter Text\n\n周明推开门，天已经黑了。林砚站在窗边没有动。\n`;
    fs.writeFileSync(chapterFile, raw, 'utf8');

    // 判定链（提交视角：包含连续性段）
    const result = await evaluate({
      projectRoot: root,
      chapterPath: chapterFile,
      chapter: 2,
      mode: 'append',
      strict: true,
      storyCli: cli,
      forCommit: true,
      listedNames: ['周明'],
      allNames: ['周明', '林砚', 'Zhou'],
    });

    assert.equal(result.verdict, 'block', '矛盾注入必须被阻断');

    // ① 死人复活：连续性检查把 deceased-in-cast 报出来并被升级为 blocking
    const revived = result.findings.find((f) => f.ruleId === 'STORY-DECEASED-IN-CAST');
    assert.ok(revived, `应抓到死人复活，实际：${result.findings.map((f) => f.ruleId).join(', ')}`);
    assert.equal(revived.gate, 'blocking');

    // ② 角色知识越界（隐藏人物）：本章未申报却出现的实体
    const hidden = result.findings.find((f) => f.ruleId === 'INK-MENT-001');
    assert.ok(hidden, '应抓到隐藏人物');
    assert.ok(hidden.evidence.includes('林砚'));

    // ③ 伏笔倒挂：细纲要求未落地的场景
    const dependency = await evaluate({
      projectRoot: root,
      chapterPath: chapterFile,
      chapter: 2,
      mode: 'append',
      strict: true,
      storyCli: cli,
      requiredScenes: ['码头告别'],
    });
    assert.equal(dependency.verdict, 'block');
    assert.ok(dependency.findings.some((f) => f.ruleId === 'INK-DEP-001'));

    // ④ 干净项目不应被误伤
    const clean = await evaluate({
      projectRoot: root,
      chapterPath: path.join(root, 'chapters', 'chapter-01.md'),
      chapter: 1,
      mode: 'append',
      strict: true,
      storyCli: cli,
    });
    const cleanBlocking = clean.findings.filter((f) => f.gate === 'blocking');
    assert.deepEqual(
      cleanBlocking.map((f) => f.ruleId),
      [],
      `干净章节不应有 blocking：${JSON.stringify(cleanBlocking)}`,
    );
  });

  test('story CLI 输出的严重度映射到门禁级别', async () => {
    const root = tempDir('inkwell-e2e2-');
    const cli = await StoryCli.create({ projectRoot: root, force: true });
    if (!cli.available) {
      // 未安装 story CLI 的环境（如 CI）：必须按契约抛 STORY_CLI_NOT_FOUND，而不是造一份假结果
      await assert.rejects(() => cli.run('init', ['映射测试', '--dir', root, '--force']),
        (e) => e.code === ErrorCodes.STORY_CLI_NOT_FOUND);
      return;
    }
    await cli.run('init', ['映射测试', '--dir', root, '--force']);
    const payload = await cli.continuity(root);
    assert.ok(payload);
    assert.equal(typeof payload.apiVersion, 'string');
    assert.ok(Array.isArray(payload.diagnostics));
  });
});