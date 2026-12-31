import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, writeChapter } from '../helpers.mjs';
import { submitChapter, charactersOf } from '../../lib/ledger/submit.js';
import { commitApprovedRun } from '../../lib/orchestrator/pipeline.js';
import { readChapter, listChapters } from '../../lib/ledger/story-project.js';
import { loadCandidate, getPromotedRecord } from '../../lib/ledger/candidates.js';
import { readState } from '../../lib/ledger/delta.js';
import { saveAck } from '../../lib/gates/chain.js';
import { loadConfig } from '../../lib/core/config.js';

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

const CLEAN = '他站在屋檐下，等雨停。街上没有人，只有风从巷口灌进来。\n';

function stage(root, chapter, body) {
  const dir = path.join(root, '.inkwell', 'staging');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `chapter-${String(chapter).padStart(3, '0')}.md`);
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

describe('正文落盘闸', () => {
  test('干净正文通过并进入待作者确认候选区，不直接落盘也不推进账本', async () => {
    const root = makeProject();
    const staging = stage(root, 1, CLEAN);
    saveAck(root, {
      ruleId: 'INK-GATE-COVERAGE',
      scope: 'chapter',
      chapter: 1,
      candidateSha256: sha256Hex(fs.readFileSync(staging)),
      reason: '离线测试无 story CLI，作者知情确认本地门禁覆盖',
      by: 'author',
    });
    const result = await submitChapter({
      projectRoot: root,
      chapter: 1,
      stagingPath: staging,
      config: loadConfig(root, {}),
      storyCli: null,
    });
    assert.equal(result.status, 'awaiting_author', JSON.stringify(result.findings));
    assert.equal(result.verdict, 'pass', JSON.stringify(result.findings));
    assert.ok(result.candidateId, 'pass 草稿也必须产生候选编号');
    assert.ok(fs.existsSync(result.candidatePath), '候选正文文件必须落盘到候选区');
    assert.equal(fs.readFileSync(result.candidatePath, 'utf8'), CLEAN, '候选正文须与草稿字节一致');
    assert.equal(loadCandidate(root, result.candidateId).verdict, 'pass');
    assert.equal(fs.existsSync(staging), true, '候选阶段草稿必须保留');
    assert.equal(fs.existsSync(path.join(root, 'chapters', 'chapter-01.md')), false, 'submitChapter 不得直接写生效稿');
    assert.equal(getPromotedRecord(root, 1), null, 'submitChapter 不得登记 promoted sha');
    assert.equal(readState(root).revision, 0, 'submitChapter 不得推进账本 revision');
  });

  test('阻断时不落盘，旧版本永不覆盖', async () => {
    const root = makeProject();
    writeChapter(root, 1, '原有版本。\n');
    const staging = stage(root, 1, '他走进门，沉默了很久。窗外的雨一直没有停，谁也没有先开口说话。\n他走进门，沉默了很久。窗外的雨一直没有停，谁也没有先开口说话。\n');
    const result = await submitChapter({
      projectRoot: root,
      chapter: 1,
      stagingPath: staging,
      config: loadConfig(root, {}),
      storyCli: null,
    });
    assert.equal(result.ok, false);
    assert.equal(result.verdict, 'block');
    assert.ok(fs.existsSync(staging), '阻断时草稿应保留');
    const target = path.join(root, 'chapters', 'chapter-01.md');
    assert.equal(fs.readFileSync(target, 'utf8').includes('原有版本'), true, '旧版本不得被覆盖');
  });

  test('同内容重复提交被判真重复', async () => {
    const root = makeProject();
    const existing = writeChapter(root, 1, CLEAN);
    // 暂存与已落盘版本完全相同的内容
    const staging = stage(root, 1, fs.readFileSync(existing, 'utf8'));
    const result = await submitChapter({
      projectRoot: root,
      chapter: 1,
      stagingPath: staging,
      config: loadConfig(root, {}),
      storyCli: null,
    });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('真重复'));
    assert.ok(result.findings.some((f) => f.ruleId === 'INK-DUP-001'));
  });

  test('修订模式经作者提交事务更新唯一生效稿且旧版本进入不可变快照', async () => {
    const root = makeProject();
    const originalFile = writeChapter(root, 1, '原有版本。\n');
    const oldBytes = fs.readFileSync(originalFile);
    const oldSha = sha256Hex(oldBytes);
    const cfg = loadConfig(root, {});

    const staging = stage(root, 1, '改过的版本，风更大了。\n');
    saveAck(root, {
      ruleId: 'INK-GATE-COVERAGE',
      scope: 'chapter',
      chapter: 1,
      candidateSha256: sha256Hex(fs.readFileSync(staging)),
      reason: '离线测试无 story CLI，作者确认修订稿放行',
      by: 'author',
    });
    const result = await submitChapter({
      projectRoot: root, chapter: 1, stagingPath: staging, mode: 'revision', config: cfg, storyCli: null,
    });
    const target = path.join(root, 'chapters', 'chapter-01.md');
    assert.equal(result.status, 'awaiting_author', JSON.stringify(result.findings));
    assert.equal(result.verdict, 'pass', JSON.stringify(result.findings));
    assert.ok(fs.readFileSync(target).equals(oldBytes), '未提交前生效稿不得被改动');
    const committed = await commitApprovedRun({ projectRoot: root, candidateId: result.candidateId, config: cfg, storyCli: null });
    assert.equal(committed.ok, true, JSON.stringify(committed.reason || committed.findings));
    assert.ok(readChapter(root, 1).body.includes('改过的版本，风更大了。'));
    assert.ok(fs.readFileSync(target, 'utf8').includes('改过的版本，风更大了。'));
    assert.equal(listChapters(root).length, 1);
    assert.equal(getPromotedRecord(root, 1).sha256, sha256Hex(fs.readFileSync(target)), 'promoted sha 必须与最终生效稿一致');

    const versionsDir = path.join(root, '.inkwell', 'versions', 'chapter-01');
    const snaps1 = fs.readdirSync(versionsDir).filter((n) => n.endsWith('.md'));
    const snapHit = snaps1.find((n) => sha256Hex(fs.readFileSync(path.join(versionsDir, n))) === oldSha);
    assert.ok(snapHit, '应存在 sha256 等于旧稿原字节的不可变快照');
    const snapFile = path.join(versionsDir, snapHit);
    assert.ok(fs.readFileSync(snapFile).equals(oldBytes));

    const staging2 = stage(root, 1, '第二次修订，雨停了。\n');
    saveAck(root, {
      ruleId: 'INK-GATE-COVERAGE',
      scope: 'chapter',
      chapter: 1,
      candidateSha256: sha256Hex(fs.readFileSync(staging2)),
      reason: '离线测试无 story CLI，作者确认第二次修订放行',
      by: 'author',
    });
    const result2 = await submitChapter({
      projectRoot: root, chapter: 1, stagingPath: staging2, mode: 'revision', config: cfg, storyCli: null,
    });
    assert.equal(result2.status, 'awaiting_author', JSON.stringify(result2.findings));
    const committed2 = await commitApprovedRun({ projectRoot: root, candidateId: result2.candidateId, config: cfg, storyCli: null });
    assert.equal(committed2.ok, true, JSON.stringify(committed2.reason || committed2.findings));
    const snaps2 = fs.readdirSync(versionsDir).filter((n) => n.endsWith('.md'));
    assert.equal(snaps2.length, snaps1.length + 1, '快照只增不改');
    assert.ok(fs.readFileSync(snapFile).equals(oldBytes), '旧快照字节不得被后续修订改写');
    assert.equal(listChapters(root).length, 1);
    assert.equal(readState(root).revision, 2, '两次修订应各推进一次账本');
  });

  test('非修订模式不得覆盖已有版本', async () => {
    const root = makeProject();
    writeChapter(root, 1, '原有版本。\n');
    const staging = stage(root, 1, '完全不同的新内容，风更大了。\n');
    const result = await submitChapter({
      projectRoot: root,
      chapter: 1,
      stagingPath: staging,
      config: loadConfig(root, {}),
      storyCli: null,
    });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('旧版本永不覆盖'));
  });

  test('草稿不存在时明确失败', async () => {
    const root = makeProject();
    const result = await submitChapter({
      projectRoot: root,
      chapter: 1,
      stagingPath: path.join(root, '.inkwell', 'staging', 'missing.md'),
      config: loadConfig(root, {}),
      storyCli: null,
    });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('不存在'));
  });

  test('本章申报角色可从章节目录读出', () => {
    const root = makeProject();
    writeChapter(root, 1, '正文。\n', { characters: ['周明', '林砚'] });
    const names = charactersOf(root, 1);
    assert.ok(names.includes('周明'));
    assert.ok(names.includes('林砚'));
  });
});