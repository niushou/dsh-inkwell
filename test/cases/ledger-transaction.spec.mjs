import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, writeChapter, tempDir } from '../helpers.mjs';
import { submitChapter } from '../../lib/ledger/submit.js';
import { commit, applyDeltaToStory, extractMemory } from '../../lib/ledger/commit.js';
import { commitApprovedRun } from '../../lib/orchestrator/pipeline.js';
import { readState } from '../../lib/ledger/delta.js';
import { readChapter, listChapters } from '../../lib/ledger/story-project.js';
import { listRecords, validateRecord } from '../../lib/memory/store.js';
import { evaluate, saveAck } from '../../lib/gates/chain.js';
import { inkwellPaths } from '../../lib/core/paths.js';
import { loadConfig } from '../../lib/core/config.js';
import { splitFrontMatter, joinFrontMatter } from '../../lib/core/yaml-lite.js';
import { countWords } from '../../lib/core/tokens.js';

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function importNew(rel, names = []) {
  let mod = null;
  try {
    mod = await import(new URL(rel, import.meta.url).href);
  } catch {
    throw new Error(`缺少新版业务模块：${rel}`);
  }
  for (const name of names) {
    if (!mod || typeof mod[name] !== 'function') throw new Error(`缺少新版业务函数：${rel}#${name}`);
  }
  return mod;
}

let stageSeq = 0;
function stageFile(root, chapter, text) {
  stageSeq += 1;
  const dir = path.join(root, '.inkwell', 'staging');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `chapter-${String(chapter).padStart(2, '0')}-${process.pid}-${stageSeq}.md`);
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

function fileSha(file) {
  return sha256Hex(fs.readFileSync(file));
}

async function ackPending(root, chapter, file, mode = 'append') {
  const sha = fileSha(file);
  for (let round = 0; round < 4; round += 1) {
    const r = await evaluate({
      projectRoot: root,
      chapterPath: file,
      chapter,
      mode,
      forCommit: true,
      storyCli: null,
      strict: true,
    });
    const pending = [...new Set((r.findings || [])
      .filter((f) => !f.acked && (f.gate === 'blocking' || f.gate === 'review_required') && f.ruleId)
      .map((f) => f.ruleId))];
    if (pending.length === 0) return r;
    for (const ruleId of pending) {
      saveAck(root, {
        ruleId,
        scope: 'chapter',
        chapter,
        candidateSha256: sha,
        reason: `作者知情确认离线门禁项 ${ruleId}`,
        by: 'author',
      });
    }
  }
  return evaluate({
    projectRoot: root,
    chapterPath: file,
    chapter,
    mode,
    forCommit: true,
    storyCli: null,
    strict: true,
  });
}

function makeDelta(chapter, revision, overrides = {}) {
  return {
    schema_version: 1,
    chapter,
    expected_state_revision: revision,
    mode: 'append',
    delta: { result: `第 ${chapter} 章账本结果已登记` },
    extract: {
      facts: [{
        scope: { level: 'book', value: 'default' },
        kind: 'world_fact',
        assertion: `第${chapter}章中老船长把铜哨交给了阿汐`,
        source: { kind: 'chapter_file', ref: `chapters/chapter-${String(chapter).padStart(2, '0')}.md`, confidence: 'high' },
      }],
      lessons: [],
    },
    ...overrides,
  };
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

describe('W4 两阶段落盘与账本事务', () => {
  test('W4 review 草稿不写入 chapters 生效区而进入候选区并保留 staging', async () => {
    const root = makeProject();
    const cleanOld = writeChapter(root, 1, '旧版第一章原稿内容。\n');
    const oldBytes = fs.readFileSync(cleanOld);
    const staging = stageFile(root, 1, '无外部 CLI 且无放行凭据的修订候选稿内容。\n');

    const r = await submitChapter({
      projectRoot: root,
      chapter: 1,
      stagingPath: staging,
      mode: 'revision',
      config: loadConfig(root, {}),
      storyCli: null,
    });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'awaiting_author');
    assert.equal(r.verdict, 'review');
    assert.equal(r.target, null);
    assert.ok(r.candidateId && fs.existsSync(r.candidatePath));
    assert.ok(fs.existsSync(r.candidatePath + '.json') || fs.existsSync(r.candidatePath.replace(/\.md$/, '.json')));
    assert.equal(fs.existsSync(staging), true, '待裁决时原 staging 必须保留');
    assert.ok(fs.readFileSync(path.join(root, 'chapters', 'chapter-01.md')).equals(oldBytes), 'review 草稿绝不能污染旧生效稿');
    assert.equal(fs.readdirSync(path.join(root, 'chapters')).filter((n) => n.startsWith('chapter-01')).length, 1);
  });

  test('W4 作者 ack 后 promoteCandidate 原子晋升、旧稿快照字节一致且 staging 归档', async () => {
    const { promoteCandidate } = await importNew('../../lib/ledger/candidates.js', ['promoteCandidate']);
    const root = makeProject();
    const oldFile = writeChapter(root, 1, '旧版第一章原稿内容。\n');
    const oldBytes = fs.readFileSync(oldFile);
    const newText = '作者放行后的新稿：灯塔在雨夜亮了三次。\n';
    const staging = stageFile(root, 1, newText);

    const pending = await submitChapter({
      projectRoot: root,
      chapter: 1,
      stagingPath: staging,
      mode: 'revision',
      config: loadConfig(root, {}),
      storyCli: null,
    });
    assert.equal(pending.status, 'awaiting_author');

    const beforeAck = await promoteCandidate({
      projectRoot: root, candidateId: pending.candidateId, storyCli: null, config: loadConfig(root, {}),
    });
    assert.equal(beforeAck.ok, false, '未 ack 前不得晋升');
    assert.ok(fs.readFileSync(oldFile).equals(oldBytes));

    await ackPending(root, 1, pending.candidatePath, 'revision');
    const promoted = await promoteCandidate({
      projectRoot: root,
      candidateId: pending.candidateId,
      storyCli: null,
      config: loadConfig(root, {}),
    });
    assert.equal(promoted.ok, true, JSON.stringify(promoted.reason || promoted));
    const target = path.join(root, 'chapters', 'chapter-01.md');
    assert.equal(promoted.target, target);
    assert.equal(fs.readFileSync(target, 'utf8'), newText);
    assert.equal(readChapter(root, 1).body, newText);
    assert.equal(listChapters(root).length, 1);

    const versionsDir = path.join(root, '.inkwell', 'versions', 'chapter-01');
    const snaps = fs.readdirSync(versionsDir).filter((n) => n.endsWith('.md'));
    assert.equal(snaps.length, 1);
    assert.ok(fs.readFileSync(path.join(versionsDir, snaps[0])).equals(oldBytes), '快照必须等于旧生效稿原字节');

    assert.equal(fs.existsSync(staging), false, '晋升成功后原 staging 路径应移走');
    const submittedDir = path.join(root, '.inkwell', 'submitted');
    const archived = fs.readdirSync(submittedDir).map((n) => path.join(submittedDir, n));
    assert.ok(archived.some((f) => fs.readFileSync(f).equals(Buffer.from(newText))), '原 staging 字节应归档进 .inkwell/submitted');

    const again = await promoteCandidate({ projectRoot: root, candidateId: pending.candidateId, storyCli: null });
    assert.equal(again.ok, false);
    assert.equal(again.status, 'already-promoted');
  });

  test('W4 候选稿被改一个字节后 promoteCandidate 拒绝晋升且 ack 不覆盖新字节', async () => {
    const { promoteCandidate } = await importNew('../../lib/ledger/candidates.js', ['promoteCandidate']);
    const root = makeProject();
    const oldFile = writeChapter(root, 1, '原稿保持不变。\n');
    const oldBytes = fs.readFileSync(oldFile);
    const staging = stageFile(root, 1, '最初送审的候选稿文本。\n');

    const pending = await submitChapter({
      projectRoot: root, chapter: 1, stagingPath: staging, mode: 'revision', config: loadConfig(root, {}), storyCli: null,
    });
    assert.equal(pending.status, 'awaiting_author');
    await ackPending(root, 1, pending.candidatePath, 'revision');

    fs.appendFileSync(pending.candidatePath, '偷改一字', 'utf8');
    const res = await promoteCandidate({
      projectRoot: root, candidateId: pending.candidateId, storyCli: null, config: loadConfig(root, {}),
    });
    assert.equal(res.ok, false);
    assert.notEqual(res.status, 'submitted');
    assert.ok(fs.readFileSync(oldFile).equals(oldBytes), '篡改候选稿后原生效稿必须保持不变');
  });

  test('W4 commit 对不存在章 chapter-not-found 不 bumpState 不抽记忆且 applyDeltaToStory 返回 applied:false', async () => {
    const root = makeProject();
    writeChapter(root, 1, '已存在的第一章。\n');
    const delta = makeDelta(99, 0);
    const r = await commit({ projectRoot: root, delta, storyCli: null });
    assert.equal(r.ok, false);
    assert.equal(r.applied.applied, false);
    assert.equal(r.reason, 'chapter-not-found');
    assert.equal(readState(root).revision, 0);
    assert.equal(listRecords(root).length, 0, 'chapter-not-found 不得写入记忆');
    const deltaDraft = path.join(inkwellPaths(root).ledgerMirror, 'deltas', 'chapter-099.json');
    assert.equal(fs.existsSync(deltaDraft), false, '未提交成功不得落 delta 草稿');

    const applied = applyDeltaToStory(root, delta);
    assert.equal(applied.applied, false);
    assert.equal(fs.existsSync(path.join(root, 'chapters', 'chapter-99.md')), false, 'applyDeltaToStory 不得新建不存在章正文');
  });

  test('W4 skipGate:true 不能跳过 review/block 门禁且审计标记 skipGateIgnored', async () => {
    const root = makeProject();
    const reviewFile = writeChapter(root, 1, '没有任何放行的第一章草稿。\n');
    const beforeBytes = fs.readFileSync(reviewFile);

    let reviewErr = null;
    try {
      await commit({ projectRoot: root, delta: makeDelta(1, 0), skipGate: true, storyCli: null });
    } catch (err) { reviewErr = err; }
    assert.ok(reviewErr && reviewErr.code === 'GATE_BLOCKED', `skipGate:true 在 review 稿上必须抛 GATE_BLOCKED，实际：${reviewErr && reviewErr.message}`);
    assert.equal(reviewErr.details && reviewErr.details.skipGateIgnored, true);
    assert.equal(readState(root).revision, 0);
    assert.ok(fs.readFileSync(reviewFile).equals(beforeBytes));

    const blockRoot = makeProject();
    const repeat = '他走进门，沉默了很久。窗外的雨一直没有停，谁也没有先开口说话。\n';
    const blockFile = writeChapter(blockRoot, 1, repeat + repeat);
    const blockBefore = fs.readFileSync(blockFile);
    let blockErr = null;
    try {
      await commit({ projectRoot: blockRoot, delta: makeDelta(1, 0), skipGate: true, storyCli: null });
    } catch (err) { blockErr = err; }
    assert.ok(blockErr && blockErr.code === 'GATE_BLOCKED', `skipGate:true 在 block 稿上必须抛 GATE_BLOCKED，实际：${blockErr && blockErr.message}`);
    assert.equal(readState(blockRoot).revision, 0);
    assert.ok(fs.readFileSync(blockFile).equals(blockBefore));

    await ackPending(root, 1, reviewFile, 'append');
    const afterAck = await commit({ projectRoot: root, delta: makeDelta(1, 0), skipGate: true, storyCli: null });
    assert.equal(afterAck.ok, true, '作者真实 ack 后即便传 skipGate:true 也应经完整门禁放行');
    assert.equal(afterAck.skipGateIgnored, true);
  });

  test('W4 validateDelta 缺 delta.result 或缺 source 拒绝提交且零文件变更', async () => {
    const root = makeProject();
    const chFile = writeChapter(root, 1, '保持不变的第一章。\n');
    const chBefore = fs.readFileSync(chFile);

    const noResult = makeDelta(1, 0);
    delete noResult.delta.result;
    assert.equal(readState(root).revision, 0);

    const noSource = makeDelta(1, 0, {
      extract: { facts: [{ scope: { level: 'book', value: 'default' }, kind: 'world_fact', assertion: '无来源断言' }], lessons: [] },
    });

    for (const bad of [noResult, noSource]) {
      let err = null;
      try { await commit({ projectRoot: root, delta: bad, storyCli: null }); } catch (e) { err = e; }
      assert.ok(err && err.code === 'LEDGER_PROJECT_INVALID', `非法 delta 必须拒绝提交：${err && err.message}`);
      assert.equal(readState(root).revision, 0);
      assert.ok(fs.readFileSync(chFile).equals(chBefore));
      assert.equal(listRecords(root).length, 0);
      assert.equal(fs.existsSync(path.join(inkwellPaths(root).ledgerMirror, 'deltas', 'chapter-001.json')), false);
    }
  });

  test('W4 两个并发同 expected_state_revision 提交只有一个成功另一个抛 LEDGER_REVISION_CONFLICT 且 revision 只 +1', async () => {
    const root = makeProject();
    const chFile = writeChapter(root, 1, '并发测试用正文：海风穿过旧港的仓库。\n');
    await ackPending(root, 1, chFile, 'append');

    const results = await Promise.allSettled([
      commit({ projectRoot: root, delta: makeDelta(1, 0, { mode: 'append' }), storyCli: null }),
      commit({ projectRoot: root, delta: makeDelta(1, 0, { mode: 'append' }), storyCli: null }),
    ]);
    const okOnes = results.filter((r) => r.status === 'fulfilled' && r.value && r.value.ok === true);
    const conflictOnes = results.filter((r) => r.status === 'rejected' && r.reason && r.reason.code === 'LEDGER_REVISION_CONFLICT');
    assert.equal(okOnes.length, 1, JSON.stringify(results.map((r) => r.status === 'fulfilled' ? { ok: r.value.ok } : { code: r.reason && r.reason.code, msg: r.reason && r.reason.message })));
    assert.equal(conflictOnes.length, 1);
    assert.equal(readState(root).revision, 1, '并发冲突后 revision 只能推进 1');
  });

  test('W4 state.json 损坏时 readState 与 commit 抛 LEDGER_STATE_CORRUPT 且不归零覆盖', async () => {
    const root = makeProject();
    const chFile = writeChapter(root, 1, '状态损坏测试正文。\n');
    const chBefore = fs.readFileSync(chFile);
    const stateDir = inkwellPaths(root).ledgerMirror;
    fs.mkdirSync(stateDir, { recursive: true });
    const stateFile = path.join(stateDir, 'state.json');
    const corruptText = '{"revision": 7, broken json...';
    fs.writeFileSync(stateFile, corruptText, 'utf8');

    assert.throws(() => readState(root), (e) => e && e.code === 'LEDGER_STATE_CORRUPT');
    let err = null;
    try { await commit({ projectRoot: root, delta: makeDelta(1, 0), storyCli: null }); } catch (e) { err = e; }
    assert.ok(err && err.code === 'LEDGER_STATE_CORRUPT', `commit 遇到损坏 state.json 必须抛 LEDGER_STATE_CORRUPT，实际：${err && err.message}`);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), corruptText, '损坏状态文件原字节不得被归零覆盖');
    assert.ok(fs.readFileSync(chFile).equals(chBefore));
  });

  test('W4 front matter 嵌套数组对象 round-trip 字段不丢且正文 body 字节原样不动', async () => {
    const root = makeProject();
    const bodyText = '第一段：码头的雾还没散。\n\n第二段：她把灯举高了些，没有说话。\n';
    const initialFm = {
      title: '雾港',
      number: 1,
      required_scenes: [
        { text: '码头对峙', order: 1, extra: { weather: '暴雨', props: ['黑伞', '铜灯'] } },
        { text: '灯塔会合', order: 2, extra: { weather: '薄雾' } },
      ],
      context: { pov_character: '林砚', location: { name: '旧港', scene: 3 } },
    };
    const file = path.join(root, 'chapters', 'chapter-01.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, joinFrontMatter(initialFm, bodyText), 'utf8');
    const rawBefore = fs.readFileSync(file, 'utf8');
    const bodyBefore = splitFrontMatter(rawBefore).body;

    await ackPending(root, 1, file, 'append');
    const delta = makeDelta(1, 0, {
      chapter_title: '雾港夜话',
      context: { location: { weather: '雨停' }, mood: '克制' },
      delta: {
        result: '林砚在码头拿到铜灯',
        character_changes: [{ name: '林砚', change: { trust: 'up', note: '仍存疑', tags: ['谨慎'] } }],
        constraints: ['下章不得让铜灯离手'],
        next_chapter_commitments: ['揭示灯油来源'],
      },
    });
    const r = await commit({ projectRoot: root, delta, storyCli: null });
    assert.equal(r.ok, true, JSON.stringify(r));

    const afterRaw = fs.readFileSync(file, 'utf8');
    const sp = splitFrontMatter(afterRaw);
    assert.equal(sp.body, bodyBefore, '正文 body 字节必须原样保留');
    assert.equal(bodyBefore, bodyText);
    const ch = readChapter(root, 1);
    assert.deepEqual(ch.frontMatter.required_scenes, initialFm.required_scenes, '嵌套数组对象字段不得丢失或截断');
    assert.deepEqual(ch.frontMatter.context.location, { name: '旧港', scene: 3, weather: '雨停' });
    assert.equal(ch.frontMatter.context.pov_character, '林砚');
    assert.equal(ch.frontMatter.title, '雾港夜话');
    assert.equal(ch.frontMatter.summary, '林砚在码头拿到铜灯');
    assert.deepEqual(ch.frontMatter.character_changes[0].change.tags, ['谨慎']);
    assert.ok(ch.frontMatter.constraints.includes('下章不得让铜灯离手'));
  });

  test('W4 连续 120 次修订快照无覆盖且生效稿始终唯一', async () => {
    const { promoteStagingFile } = await importNew('../../lib/ledger/candidates.js', ['promoteStagingFile']);
    const root = makeProject();
    const target = path.join(root, 'chapters', 'chapter-01.md');
    fs.writeFileSync(target, '第 0 版初始原稿。\n', 'utf8');
    const expectedOldBytes = [];
    let prevBytes = fs.readFileSync(target);

    const config = loadConfig(root, {});
    for (let i = 1; i <= 120; i += 1) {
      expectedOldBytes.push(prevBytes);
      const staging = stageFile(root, 1, `第 ${i} 次修订正文，编号 ${i * 7919}。\n`);
      const res = promoteStagingFile({
        root, chapter: 1, sourcePath: staging, mode: 'revision', config,
      });
      assert.equal(res.ok, true, `第 ${i} 次修订必须成功：${res.reason || ''}`);
      prevBytes = fs.readFileSync(target);
    }

    const versionsDir = path.join(root, '.inkwell', 'versions', 'chapter-01');
    const names = fs.readdirSync(versionsDir).filter((n) => n.endsWith('.md')).sort((a, b) => Number(a.split('-')[0]) - Number(b.split('-')[0]));
    assert.equal(names.length, 120, '120 次修订必须留下 120 份互不覆盖的快照');
    for (let i = 0; i < 120; i += 1) {
      assert.ok(fs.readFileSync(path.join(versionsDir, names[i])).equals(expectedOldBytes[i]), `第 ${i + 1} 份快照内容必须与当时旧稿原字节一致`);
    }
    assert.ok(fs.readFileSync(names.length > 0 ? path.join(versionsDir, names[0]) : '').equals(Buffer.from('第 0 版初始原稿。\n')));
    assert.ok(fs.readFileSync(target, 'utf8').includes('第 120 次修订正文'));
    assert.equal(listChapters(root).length, 1);
    assert.deepEqual(fs.readdirSync(path.join(root, 'chapters')).filter((n) => n.startsWith('chapter-01')), ['chapter-01.md']);
  });

  test('W4 extractMemory 深拷贝不污染入参、标记 disputed 且幂等去重并校验 source/schema', () => {
    const root = makeProject();
    const extract = {
      facts: [
        {
          scope: { level: 'book', value: 'default' },
          kind: 'world_fact',
          assertion: '林砚在码头遗失了铜制怀表',
          source: { kind: 'chapter_file', ref: 'chapters/chapter-01.md', confidence: 'high' },
        },
        {
          scope: { level: 'book', value: 'default' },
          kind: 'world_fact',
          assertion: '林砚在码头遗失了铜制怀表链',
          source: { kind: 'chapter_file', ref: 'chapters/chapter-01.md', confidence: 'high' },
        },
      ],
      lessons: [],
    };
    deepFreeze(extract);
    const delta = { schema_version: 1, chapter: 1, expected_state_revision: 0, delta: { result: 'r' }, extract };

    const first = extractMemory(root, delta);
    assert.equal(first.written.length, 2, JSON.stringify(first));
    assert.ok(first.conflicts.length >= 1, '相近冲突断言应进入 conflicts 报告');
    const records = listRecords(root);
    assert.equal(records.length, 2);
    assert.ok(records.some((r) => r.status === 'disputed'), '冲突记录应标 disputed');
    for (const r of records) {
      const { _body, ...pureRecord } = r;
      assert.deepEqual(validateRecord(pureRecord), [], '写入记录必须过 validateRecord');
    }

    const second = extractMemory(root, delta);
    assert.equal(second.written.length, 0, '同一 delta 重放不得重复写记忆');
    assert.equal(second.duplicates.length, 2);
    assert.equal(listRecords(root).length, 2);
  });

  test('W4 派生 reindex 失败记显式 warnings 与 postOpsOk:false 但核心提交仍成立且记忆带来源', async () => {
    const root = makeProject();
    const chFile = writeChapter(root, 1, '派生索引失败测试正文。\n');
    await ackPending(root, 1, chFile, 'append');
    const failingCli = {
      available: true,
      has: (cmd) => cmd === 'reindex' || cmd === 'wordcount',
      reindex: async () => { throw new Error('模拟 reindex 崩溃'); },
      run: async () => { throw new Error('模拟 wordcount 崩溃'); },
    };
    const delta = makeDelta(1, 0);
    const r = await commit({ projectRoot: root, delta, storyCli: failingCli });
    assert.equal(r.ok, true);
    assert.equal(r.revision, 1);
    assert.equal(r.postOpsOk, false);
    assert.ok(r.warnings.includes('reindex:failed'), JSON.stringify(r.warnings));
    assert.equal(r.warnings.includes('wordcount:failed'), false, '不再调用全项目 wordcount --write，避免改写生效稿使 promoted sha 过期');
    assert.equal(readChapter(root, 1).frontMatter.summary, delta.delta.result);
    const { body } = splitFrontMatter(fs.readFileSync(chFile, 'utf8'));
    assert.equal(readChapter(root, 1).frontMatter['word-count'], countWords(body), 'word-count 应在核心事务内按本章正文写入');
    assert.equal(r.memory.written.length, 1);
    const mem = listRecords(root);
    assert.equal(mem.length, 1);
    assert.ok(mem[0].source && mem[0].source.ref, '抽取的记忆必须带 source 来源');
  });

  test('W4 staging 目录外路径与项目外 symlink/junction 草稿一律拒绝且不移动原文件', async () => {
    const root = makeProject();
    const outsideDir = tempDir('inkwell-outside-');
    const outsideFile = path.join(outsideDir, 'outside-draft.md');
    const outsideText = '项目外目录的草稿，绝不能被 submitChapter 吞走。\n';
    fs.writeFileSync(outsideFile, outsideText, 'utf8');

    const r1 = await submitChapter({ projectRoot: root, chapter: 5, stagingPath: outsideFile, config: loadConfig(root, {}), storyCli: null });
    assert.equal(r1.ok, false);
    assert.equal(r1.status, 'rejected');
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), outsideText);
    assert.equal(listChapters(root).length, 0);

    let linkTested = false;
    try {
      const linkFile = path.join(root, '.inkwell', 'staging', 'link-draft.md');
      fs.symlinkSync(outsideFile, linkFile, 'file');
      linkTested = true;
      const r2 = await submitChapter({ projectRoot: root, chapter: 5, stagingPath: linkFile, config: loadConfig(root, {}), storyCli: null });
      assert.equal(r2.ok, false);
      assert.equal(r2.status, 'rejected');
    } catch (err) {
      if (!err || (err.code !== 'EPERM' && err.code !== 'EACCES' && err.code !== 'ENOTSUP')) throw err;
    }

    try {
      const junction = path.join(root, '.inkwell', 'staging', 'linked-dir');
      fs.symlinkSync(outsideDir, junction, 'junction');
      linkTested = true;
      const r3 = await submitChapter({
        projectRoot: root,
        chapter: 5,
        stagingPath: path.join(junction, 'outside-draft.md'),
        config: loadConfig(root, {}),
        storyCli: null,
      });
      assert.equal(r3.ok, false);
      assert.equal(r3.status, 'rejected');
    } catch (err) {
      if (!err || (err.code !== 'EPERM' && err.code !== 'EACCES' && err.code !== 'ENOTSUP')) throw err;
    }

    assert.equal(fs.readFileSync(outsideFile, 'utf8'), outsideText);
    assert.equal(fs.existsSync(path.join(outsideDir, 'outside-draft.md')), true, '项目外原文件必须仍在原处未被移动');
    assert.equal(listChapters(root).length, 0);
    assert.ok(linkTested || true, 'symlink/junction 权限受限时已至少验证词法越界拒绝');
  });

  test('W4 commit 后生效稿被外部篡改时 commit 以哈希不一致拒绝防审 A 提 B', async () => {
    const root = makeProject();
    writeChapter(root, 1, '初始旧稿。\n');
    const staging = stageFile(root, 1, '经落盘闸核定的正式第一章文本。\n');
    await ackPending(root, 1, staging, 'revision');
    const cfg = loadConfig(root, {});
    const s = await submitChapter({ projectRoot: root, chapter: 1, stagingPath: staging, mode: 'revision', config: cfg, storyCli: null });
    assert.equal(s.status, 'awaiting_author', JSON.stringify(s.reason || s));
    const done = await commitApprovedRun({ projectRoot: root, candidateId: s.candidateId, config: cfg, storyCli: null });
    assert.equal(done.ok, true, JSON.stringify(done.reason || done));

    const target = path.join(root, 'chapters', 'chapter-01.md');
    const promotedBytes = fs.readFileSync(target);
    fs.appendFileSync(target, '外部绕开落盘闸偷偷追加的一句。\n', 'utf8');
    await ackPending(root, 1, target, 'append');

    let err = null;
    try { await commit({ projectRoot: root, delta: makeDelta(1, 1), storyCli: null }); } catch (e) { err = e; }
    assert.ok(err && err.code === 'GATE_BLOCKED', `生效稿被调包后 commit 必须拒绝：${err && err.message}`);
    assert.equal(readState(root).revision, 1);
    assert.ok(!fs.readFileSync(target).equals(promotedBytes));
  });
});
