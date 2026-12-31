import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, writeChapter, tempDir } from '../helpers.mjs';
import { evaluate, saveAck, GATE_STEPS } from '../../lib/gates/chain.js';
import { findOutline, listChapters } from '../../lib/ledger/story-project.js';
import { resolveOutlineFile } from '../../lib/gates/outline-contract.js';
import { submitChapter } from '../../lib/ledger/submit.js';
import { loadConfig } from '../../lib/core/config.js';
import { apply } from '../../index.js';

const CLI_PATH = fileURLToPath(new URL('../../cli/inkwell.mjs', import.meta.url));

async function importNew(rel) {
  try {
    return await import(new URL(rel, import.meta.url).href);
  } catch (err) {
    throw new Error(`缺少新版模块（${rel}）：${err && err.message ? err.message : String(err)}`);
  }
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeStubCli(over = {}) {
  return {
    available: true,
    has: () => true,
    prose: async () => ({ chapters: [] }),
    voices: async () => ({ profiles: [] }),
    mentions: async () => ({ diagnostics: [] }),
    names: async (root, candidates) => ({ names: (candidates || []).map((name) => ({ name, clashes: [], lookalikes: [] })) }),
    continuity: async () => ({ diagnostics: [] }),
    clues: async () => ({ data: { rows: [] }, diagnostics: [] }),
    ...over,
  };
}

function writeOutline(root, relName, frontMatterLines, body = '') {
  const file = path.join(root, '大纲', relName);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fm = ['---', ...frontMatterLines, '---', ''].join('\n');
  fs.writeFileSync(file, fm + body, 'utf8');
  return file;
}

function registerTools() {
  const tools = [];
  const sections = [];
  const commands = [];
  const ctx = {
    config: {},
    systemPrompt: { section: (s) => sections.push(s) },
    tools: { register: (t) => tools.push(t), guard: () => {} },
    commands: { register: (c) => commands.push(c) },
    on: () => {},
  };
  apply(ctx);
  return tools;
}

describe('W3 统一门禁输入与门禁状态机', () => {
  test('W3 五路径（工具/CLI/submit/commit/pipeline）inputSummary 完全一致', async () => {
    const { runPipelineGate } = await importNew('../../lib/orchestrator/pipeline.js');
    const { commit } = await import('../../lib/ledger/commit.js');
    const tools = registerTools();
    const gateTool = tools.find((t) => t.name === 'inkwell_gate_check');
    assert.ok(gateTool, '必须注册 inkwell_gate_check 工具');

    const bodyText = '夜雨落在渡口，沈舟把油布披在肩上，望着江心那盏迟迟没有靠岸的灯。他想起师父的叮嘱，却没有回头。';
    const roots = [];
    for (let i = 0; i < 5; i += 1) {
      const r = makeProject('inkwell-w3-five-');
      const chapterFile = writeChapter(r, 1, bodyText, { characters: ['沈舟'] });
      writeOutline(r, '细纲_第001章.md', ['title: 第1章 渡口夜雨', 'characters:', '  - 沈舟'], '- 沈舟夜访渡口，决定留下\n');
      const sha = sha256Hex(fs.readFileSync(chapterFile, 'utf8'));
      saveAck(r, {
        ruleId: 'INK-GATE-COVERAGE', scope: 'chapter', chapter: 1, candidateSha256: sha,
        reason: '五路径一致性测试作者知情放行外部覆盖度', by: 'author',
      });
      roots.push(r);
    }

    const [r1, r2, r3, r4, r5] = roots;
    const summaries = {};

    const toolOut = await gateTool.execute({
      projectRoot: r1, chapterPath: 'chapters/chapter-01.md', chapter: 1, forCommit: true,
    }, {});
    assert.ok(toolOut && typeof toolOut === 'object' && toolOut.inputSummary && typeof toolOut.inputSummary === 'object',
      `工具必须直接返回结构化 inputSummary，实际：${JSON.stringify(toolOut).slice(0, 200)}`);
    assert.ok(String(toolOut.text || '').includes('输入摘要：'), '工具 text 展示文本仍须保留输入摘要行供人类阅读');
    summaries.tool = toolOut.inputSummary;

    const emptyHome = tempDir('inkwell-empty-home-');
    const cliRun = spawnSync(process.execPath, [
      CLI_PATH, 'gate', '--project', r2, '--file', 'chapters/chapter-01.md', '--chapter', '1', '--for-commit', '--json',
    ], {
      cwd: os.tmpdir(),
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env, DSH_AGENTS_HOME: emptyHome, USERPROFILE: emptyHome, HOME: emptyHome, PATH: '', NO_COLOR: '1' },
    });
    assert.equal(cliRun.status === 0 || cliRun.status === 2 || cliRun.status === 1, true, `CLI 退出码异常：${cliRun.status} ${cliRun.stderr}`);
    const cliJson = JSON.parse(cliRun.stdout);
    assert.ok(cliJson.inputSummary && typeof cliJson.inputSummary === 'object', `CLI JSON 必须含 inputSummary：${cliRun.stdout.slice(0, 300)}`);
    summaries.cli = cliJson.inputSummary;
    const expectedExit = cliJson.verdict === 'pass' ? 0 : cliJson.verdict === 'review' ? 2 : 1;
    assert.equal(cliRun.status, expectedExit);

    const chapterBytes = fs.readFileSync(path.join(r3, 'chapters', 'chapter-01.md'));
    const stagingFile = path.join(r3, '.inkwell', 'staging', 'chapter-001.md');
    fs.writeFileSync(stagingFile, chapterBytes);
    const subRes = await submitChapter({
      projectRoot: r3, chapter: 1, stagingPath: stagingFile, mode: 'append',
      forCommit: true, config: loadConfig(r3, {}), storyCli: null,
    });
    assert.ok(subRes.inputSummary, 'submitChapter 返回值必须带 inputSummary');
    summaries.submit = subRes.inputSummary;

    const delta = {
      schema_version: 1, chapter: 1, expected_state_revision: 0, mode: 'append',
      delta: { result: '沈舟决定留在渡口守夜，查明旧船失踪的真相。' },
    };
    let commitSummary = null;
    try {
      const cRes = await commit({
        projectRoot: r4, delta, config: loadConfig(r4, {}), storyCli: null,
      });
      commitSummary = cRes.inputSummary;
    } catch (err) {
      commitSummary = err && err.details ? err.details.inputSummary : null;
      if (!commitSummary) throw err;
    }
    assert.ok(commitSummary, 'commit 必须产出 inputSummary');
    summaries.commit = commitSummary;

    const pipeRes = await runPipelineGate({
      projectRoot: r5, chapterPath: 'chapters/chapter-01.md', chapter: 1,
      forCommit: true, config: loadConfig(r5, {}), storyCli: null,
    });
    assert.ok(pipeRes.inputSummary, 'runPipelineGate 返回值必须带 inputSummary');
    summaries.pipeline = pipeRes.inputSummary;

    assert.deepEqual(summaries.cli, summaries.tool, 'CLI 与工具 inputSummary 不一致');
    assert.deepEqual(summaries.submit, summaries.tool, 'submitChapter 与工具 inputSummary 不一致');
    assert.deepEqual(summaries.commit, summaries.tool, 'commit 与工具 inputSummary 不一致');
    assert.deepEqual(summaries.pipeline, summaries.tool, 'pipeline 与工具 inputSummary 不一致');

    const s = summaries.tool;
    assert.equal(s.chapter, 1);
    assert.equal(s.forCommit, true);
    assert.equal(s.steps.length, 12);
    assert.equal(s.hasOutline, true);
    assert.equal(s.missingTargetWords, true);
    assert.equal(s.ambiguousOutline, false);
    assert.deepEqual(s.targetWords, []);
    assert.ok(s.outlinePath.endsWith('细纲_第001章.md'));
    assert.ok(!path.isAbsolute(s.outlinePath), 'inputSummary.outlinePath 不得为绝对路径');
  });

  test('W3 目标字数优先级（细纲 fm > 细纲正文 > story.md）与 word-count 实跑/跳过', async () => {
    const { chapterTargetWords, buildGateInput } = await importNew('../../lib/gates/gate-input.js');
    const root = makeProject('inkwell-w3-words-');
    fs.writeFileSync(path.join(root, 'story.md'), [
      '---', 'title: 字数测试书', 'target-words: 2000', '---', '', '# 字数测试书', '',
    ].join('\n'), 'utf8');
    const file = writeChapter(root, 1, '沈舟推开渡口的木门，走了进去。');
    const outlineFile = writeOutline(
      root,
      '细纲_第001章.md',
      ['title: 第1章', 'target_words: 2400'],
      '- **字数目标**：3000\n',
    );

    assert.equal(chapterTargetWords(root, 1), 2400, '细纲 frontmatter target_words 优先');

    const fmOnlyBody = '---\ntitle: 第1章\n---\n- **字数目标**：3000\n';
    fs.writeFileSync(outlineFile, fmOnlyBody, 'utf8');
    assert.equal(chapterTargetWords(root, 1), 3000, '细纲正文字数目标优先于 story.md target-words');

    fs.writeFileSync(outlineFile, '---\ntitle: 第1章\n---\n- 沈舟进门\n', 'utf8');
    assert.equal(chapterTargetWords(root, 1), 2000, '无细纲目标时回退 story.md target-words');

    fs.writeFileSync(path.join(root, 'story.md'), '---\ntitle: 字数测试书\n---\n\n# 字数测试书\n', 'utf8');
    assert.equal(chapterTargetWords(root, 1), null, '全无目标字数配置返回 null');

    fs.writeFileSync(outlineFile, '---\ntitle: 第1章\n---\n- **字数目标**：3000\n', 'utf8');
    const inputWithTarget = buildGateInput({ projectRoot: root, chapterPath: file, chapter: 1, storyCli: makeStubCli() });
    assert.deepEqual(inputWithTarget.targetWords, [3000]);
    const resWithTarget = await evaluate(inputWithTarget);
    assert.equal(resWithTarget.usage['word-count'].status, 'block');
    assert.ok(resWithTarget.findings.some((f) => f.ruleId === 'INK-WORD-001'));
    assert.equal(resWithTarget.inputSummary.missingTargetWords, false);

    fs.writeFileSync(outlineFile, '---\ntitle: 第1章\n---\n- 沈舟进门\n', 'utf8');
    const inputNoTarget = buildGateInput({ projectRoot: root, chapterPath: file, chapter: 1, storyCli: makeStubCli() });
    assert.deepEqual(inputNoTarget.targetWords, []);
    const resNoTarget = await evaluate(inputNoTarget);
    assert.equal(resNoTarget.usage['word-count'].status, 'skipped');
    assert.equal(resNoTarget.unavailableSteps.includes('word-count'), false);
    assert.equal(resNoTarget.inputSummary.missingTargetWords, true);
  });

  test('W3 names 用候选稿名单不空跑且 forCommit 纳入 continuity/clues 步骤', async () => {
    const { buildGateInput } = await importNew('../../lib/gates/gate-input.js');
    const root = makeProject('inkwell-w3-names-');
    const namesCalls = [];
    const stub = makeStubCli({
      names: async (projectRoot, candidates) => {
        namesCalls.push({ projectRoot, candidates: [...candidates] });
        return { names: candidates.map((name) => ({ name, clashes: [], lookalikes: [] })) };
      },
    });

    const stagingDir = path.join(root, '.inkwell', 'staging');
    fs.mkdirSync(stagingDir, { recursive: true });
    const candidateFile = path.join(stagingDir, 'chapter-001.md');
    fs.writeFileSync(candidateFile, [
      '---', 'title: 第1章', 'characters:', '  - 沈舟', '  - 阿禾', '---', '',
      '沈舟把灯放在桌上，阿禾没有说话，只把窗关紧了些。雨敲在屋檐上。',
    ].join('\n'), 'utf8');

    const inCommit = buildGateInput({
      projectRoot: root, chapterPath: candidateFile, chapter: 1, forCommit: true, storyCli: stub,
    });
    const resCommit = await evaluate(inCommit);
    assert.ok(namesCalls.length >= 1, 'names 步骤必须真实调用 storyCli.names');
    assert.ok(namesCalls[0].candidates.includes('阿禾'), `names 候选须含候选稿 cast：${JSON.stringify(namesCalls[0])}`);
    assert.equal(resCommit.inputSummary.candidateNamesCount >= 2, true);
    assert.ok(resCommit.usage.continuity, 'forCommit=true 必须执行 continuity');
    assert.ok(resCommit.usage.clues, 'forCommit=true 必须执行 clues');
    assert.equal(resCommit.coverageComplete, true);
    assert.deepEqual(resCommit.unavailableSteps, []);

    namesCalls.length = 0;
    const inDraft = buildGateInput({
      projectRoot: root, chapterPath: candidateFile, chapter: 1, forCommit: false, storyCli: stub,
    });
    const resDraft = await evaluate(inDraft);
    assert.ok(!resDraft.usage.continuity, 'forCommit=false 不执行 commitOnly continuity');
    assert.ok(!resDraft.usage.clues, 'forCommit=false 不执行 commitOnly clues');
    assert.equal(resDraft.coverageComplete, true);
  });

  test('W3 forCommit 候选稿连续性预检拦截已故角色入现实 cast（不误伤回忆提及）', async () => {
    const { buildGateInput } = await importNew('../../lib/gates/gate-input.js');
    const root = makeProject('inkwell-w3-deceased-');
    fs.writeFileSync(path.join(root, 'characters', '周伯.md'), [
      '---', 'name: 周伯', 'status: 已故', 'aliases:', '  - 老周', '---', '', '# 周伯', '',
    ].join('\n'), 'utf8');

    const stagingDir = path.join(root, '.inkwell', 'staging');
    fs.mkdirSync(stagingDir, { recursive: true });
    const badCandidate = path.join(stagingDir, 'chapter-001.md');
    fs.writeFileSync(badCandidate, [
      '---', 'title: 第1章', 'characters:', '  - 老周', '---', '',
      '渡口的水很冷，沈舟独自站在岸边，看着雾里的灯。',
    ].join('\n'), 'utf8');

    const badRes = await evaluate(buildGateInput({
      projectRoot: root, chapterPath: badCandidate, chapter: 1, forCommit: true, storyCli: makeStubCli(),
    }));
    const deceased = badRes.findings.find((f) => f.ruleId === 'INK-CONT-DECEASED-CAST');
    assert.ok(deceased, `候选 cast 含已故角色别名必须报 INK-CONT-DECEASED-CAST：${JSON.stringify(badRes.findings.map((f) => f.ruleId))}`);
    assert.equal(deceased.gate, 'blocking');
    assert.equal(badRes.verdict, 'block');
    assert.equal(badRes.canCommit, false);

    const goodCandidate = path.join(stagingDir, 'chapter-001-good.md');
    fs.writeFileSync(goodCandidate, [
      '---', 'title: 第1章', 'characters:', '  - 沈舟', '---', '',
      '沈舟想起已故的周伯，心里一沉，把油灯护在怀里继续往前走。',
    ].join('\n'), 'utf8');
    const goodRes = await evaluate(buildGateInput({
      projectRoot: root, chapterPath: goodCandidate, chapter: 1, forCommit: true, storyCli: makeStubCli(),
    }));
    assert.equal(goodRes.findings.some((f) => f.ruleId === 'INK-CONT-DECEASED-CAST'), false, '正文回忆提及已故角色不应误报 cast 违规');
  });

  test('W3 显式 false 覆盖配置 true 且 maxStageJump 覆盖生效', async () => {
    const { buildGateInput } = await importNew('../../lib/gates/gate-input.js');
    const root = makeProject('inkwell-w3-overrides-');
    fs.writeFileSync(path.join(root, '墨井', 'config.json'), JSON.stringify({
      heroJourneyRequired: true, outlineContractStrict: true, strict: true,
    }), 'utf8');
    const file = writeChapter(root, 1, '沈舟在屋里坐了一夜，没有开门，也没有点灯。');

    const overridden = buildGateInput({
      projectRoot: root,
      chapterPath: file,
      chapter: 1,
      storyCli: makeStubCli(),
      overrides: { heroJourneyRequired: false, outlineContractStrict: false, strict: false, maxStageJump: 10 },
    });
    assert.equal(overridden.heroJourneyRequired, false);
    assert.equal(overridden.outlineContractStrict, false);
    assert.equal(overridden.strict, false);
    assert.equal(overridden.maxStageJump, 10);

    const resNoHero = await evaluate(overridden);
    assert.equal(resNoHero.findings.some((f) => f.ruleId === 'INK-HERO-001'), false, '显式 heroJourneyRequired:false 必须生效');

    const root2 = makeProject('inkwell-w3-jump-');
    writeOutline(root2, '细纲_第001章.md', ['title: 第1章', 'hero_journey:', '  stage: ordinary_world', '  function: 日常', '  turn: 扰动']);
    const ch2 = writeChapter(root2, 2, '沈舟终于明白，逃避换不来安宁，他必须主动跨出这一步。');
    writeOutline(root2, '细纲_第002章.md', ['title: 第2章', 'hero_journey:', '  stage: ordeal', '  function: 核心考验', '  turn: 旧我死去']);

    const defaultJump = buildGateInput({ projectRoot: root2, chapterPath: ch2, chapter: 2, storyCli: makeStubCli() });
    const resDefaultJump = await evaluate(defaultJump);
    assert.ok(resDefaultJump.findings.some((f) => f.ruleId === 'INK-HERO-005'), '默认 maxStageJump=4 时 1→8 跳阶应报 INK-HERO-005 advisory');

    const wideJump = buildGateInput({
      projectRoot: root2, chapterPath: ch2, chapter: 2, storyCli: makeStubCli(), overrides: { maxStageJump: 10 },
    });
    const resWideJump = await evaluate(wideJump);
    assert.equal(resWideJump.findings.some((f) => f.ruleId === 'INK-HERO-005'), false, '显式 maxStageJump=10 必须覆盖默认阈值');
  });

  test('W3 本地步骤抛错 fail-closed 且工具忽略模型传入的 stepOverrides', async () => {
    const { buildGateInput } = await importNew('../../lib/gates/gate-input.js');
    const root = makeProject('inkwell-w3-failclosed-');
    const file = writeChapter(root, 1, '清晨的渡口很安静。船夫解开缆绳，一叶扁舟顺着水势缓缓滑向河心。');

    for (const strict of [true, false]) {
      const input = buildGateInput({
        projectRoot: root,
        chapterPath: file,
        chapter: 1,
        config: loadConfig(root, { strict }),
        storyCli: makeStubCli(),
        overrides: { strict },
        stepOverrides: { 'word-count': async () => { throw new Error('injected word-count failure'); } },
      });
      const res = await evaluate(input);
      assert.equal(res.localFailure, true);
      assert.equal(res.verdict, 'unavailable');
      assert.equal(res.canPromote, false);
      assert.equal(res.canCommit, false);
      assert.equal(res.usage['word-count'].status, 'block');
      assert.ok(res.findings.some((f) => f.ruleId === 'INK-GATE-INTERNAL' && f.gate === 'blocking'));
    }

    const tools = registerTools();
    const gateTool = tools.find((t) => t.name === 'inkwell_gate_check');
    const toolText = await gateTool.execute({
      projectRoot: root,
      chapterPath: 'chapters/chapter-01.md',
      chapter: 1,
      stepOverrides: { 'word-count': () => { throw new Error('model injected step override must not run'); } },
    }, {});
    const text = typeof toolText === 'string' ? toolText : JSON.stringify(toolText);
    assert.equal(text.includes('INK-GATE-INTERNAL'), false, '模型传入 stepOverrides 必须被忽略，不得触发门禁内部失败');
    assert.equal(text.includes('model injected step override must not run'), false);
  });

  test('W3 外部源不可用默认 INK-GATE-COVERAGE review_required 且作者 chapter ack 后 pass', async () => {
    const root = makeProject('inkwell-w3-coverage-');
    const body = '清晨的渡口很安静。船夫解开缆绳，一叶扁舟顺着水势缓缓滑向河心。';
    const file = writeChapter(root, 1, body);
    const sha = sha256Hex(fs.readFileSync(file, 'utf8'));

    const before = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null,
    });
    assert.equal(before.coverageComplete, false);
    const cov = before.findings.find((f) => f.ruleId === 'INK-GATE-COVERAGE');
    assert.ok(cov && cov.gate === 'review_required', `INK-GATE-COVERAGE 默认须 review_required，实际 ${cov && cov.gate}`);
    assert.equal(before.verdict, 'review');
    assert.equal(before.canPromote, false);
    assert.equal(before.canCommit, false);

    saveAck(root, {
      ruleId: 'INK-GATE-COVERAGE', scope: 'chapter', chapter: 1, candidateSha256: sha,
      reason: '作者确认离线环境本地门禁足够', by: 'author',
    });
    const after = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null,
    });
    const covAfter = after.findings.find((f) => f.ruleId === 'INK-GATE-COVERAGE');
    assert.equal(covAfter.acked, true);
    assert.equal(covAfter.gate, 'advisory');
    assert.equal(after.verdict, 'pass');
    assert.equal(after.canPromote, true);
    assert.equal(after.canCommit, true);

    writeChapter(root, 1, `${body}他回头望了一眼。`);
    const changed = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null,
    });
    const covChanged = changed.findings.find((f) => f.ruleId === 'INK-GATE-COVERAGE');
    assert.equal(covChanged.acked !== true, true, '候选稿字节变化后旧 chapter ack 不得继续生效');
    assert.equal(changed.canPromote, false);
  });

  test('W3 细纲精确章号匹配、唯一生效稿、多候选标注与路径逃逸拒绝', async () => {
    const { buildGateInput } = await importNew('../../lib/gates/gate-input.js');
    const root = makeProject('inkwell-w3-outline-');
    writeOutline(root, '细纲_第010章.md', ['title: 第10章'], '- 第10章内容\n');
    assert.equal(findOutline(root, 1), null, '第 1 章绝不可命中 细纲_第010章.md');
    assert.equal(resolveOutlineFile(root, 1, null), null, 'resolveOutlineFile 第 1 章不得命中第 10 章');

    const file = writeChapter(root, 1, '沈舟在渡口站了很久，直到天黑才回去。');
    writeOutline(root, '细纲_第001章.md', ['title: 第1章'], '- 第1章内容\n');
    assert.ok(findOutline(root, 1));
    assert.ok(path.basename(findOutline(root, 1).file).endsWith('细纲_第001章.md'));
    assert.ok(path.basename(resolveOutlineFile(root, 1, null).file).endsWith('细纲_第001章.md'));

    const chaptersDir = path.join(root, 'chapters');
    fs.writeFileSync(path.join(chaptersDir, 'chapter-01.r2.md'), '修订旁文件', 'utf8');
    fs.writeFileSync(path.join(chaptersDir, 'chapter-01.r99.md'), '修订旁文件', 'utf8');
    fs.writeFileSync(path.join(chaptersDir, 'notes.md'), '笔记', 'utf8');
    const listed = listChapters(root);
    assert.equal(listed.length, 1, `listChapters 只收唯一生效稿 chapter-XX.md，实际 ${JSON.stringify(listed.map((c) => c.file))}`);
    assert.equal(path.basename(listed[0].file), 'chapter-01.md');

    writeOutline(root, path.join('第一卷', '细纲_第001章_备选.md'), ['title: 备选'], '- 备选\n');
    const amb = resolveOutlineFile(root, 1, null);
    assert.equal(amb.ambiguousOutline, true, '存在两份候选细纲时必须标注 ambiguousOutline');
    assert.ok(amb.file.replace(/\\/g, '/').endsWith('/大纲/细纲_第001章.md'), '根层标准命名细纲优先于子目录备选');
    const ambRes = await evaluate(buildGateInput({ projectRoot: root, chapterPath: file, chapter: 1, storyCli: makeStubCli() }));
    assert.equal(ambRes.inputSummary.ambiguousOutline, true);
    assert.ok(ambRes.findings.some((f) => f.ruleId === 'INK-OUTLINE-AMBIGUOUS' && f.gate === 'advisory'));

    const outsideOutline = path.join(tempDir('inkwell-outside-'), 'outside-outline.md');
    fs.writeFileSync(outsideOutline, '---\ntitle: 外部细纲\n---\n', 'utf8');
    assert.throws(
      () => buildGateInput({ projectRoot: root, chapterPath: file, chapter: 1, overrides: { outlinePath: outsideOutline } }),
      (err) => err && err.code === 'PATH_ESCAPE',
    );
    assert.throws(
      () => buildGateInput({ projectRoot: root, chapterPath: file, chapter: 1, overrides: { outlinePath: '../outside.md' } }),
      (err) => err && err.code === 'PATH_ESCAPE',
    );
    assert.throws(
      () => buildGateInput({ projectRoot: root, chapterPath: outsideOutline, chapter: 1 }),
      (err) => err && err.code === 'PATH_ESCAPE',
    );
  });

  test('W3 GATE_STEPS 契约保持 12 步与 word-count id', () => {
    assert.equal(GATE_STEPS.length, 12);
    assert.ok(GATE_STEPS.some((s) => s.id === 'word-count'));
    assert.ok(GATE_STEPS.some((s) => s.id === 'outline') && GATE_STEPS.some((s) => s.id === 'structure'));
    assert.ok(GATE_STEPS.some((s) => s.id === 'continuity' && s.commitOnly));
    assert.ok(GATE_STEPS.some((s) => s.id === 'clues' && s.commitOnly));
  });
});
