import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, writeChapter, tempDir } from '../helpers.mjs';
import { loadConfig } from '../../lib/core/config.js';
import { inkwellPaths } from '../../lib/core/paths.js';
import { ErrorCodes } from '../../lib/core/errors.js';
import { issueAuthorAck } from '../../lib/core/ack-store.js';
import { loadAcks } from '../../lib/gates/chain.js';
import { readState } from '../../lib/ledger/delta.js';
import { recordCandidateAndReview, commitApprovedRun } from '../../lib/orchestrator/pipeline.js';
import {
  loadCandidate, promoteCandidate, promotedRegistryFile, candidateManifestFile,
} from '../../lib/ledger/candidates.js';
import { runDoctor, formatDoctor } from '../../lib/core/doctor.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..', '..');
const CLI_PATH = path.join(PLUGIN_ROOT, 'cli', 'inkwell.mjs');

function writeDraft(root, chapter, body) {
  const dir = path.join(root, '.inkwell', 'staging');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `audit-draft-${String(chapter).padStart(2, '0')}.md`);
  fs.writeFileSync(file, [
    '---',
    `title: 第${chapter}章 账本完整性回归`,
    `number: ${chapter}`,
    'characters: []',
    'word-count: 83',
    '---',
    '',
    body,
    '',
  ].join('\n'), 'utf8');
  return file;
}

function writeOutline(root, chapter = 1) {
  const dir = path.join(root, '大纲');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `细纲_第${String(chapter).padStart(3, '0')}章.md`);
  fs.writeFileSync(file, `---\ntitle: 第${chapter}章 账本完整性回归\n---\n\n- 沈舟夜访渡口，决定留下\n`, 'utf8');
  return file;
}

async function makeApprovedCandidate(root, { chapter = 1, mode = 'append', existingBody = null } = {}) {
  writeOutline(root, chapter);
  if (existingBody !== null) writeChapter(root, chapter, existingBody);
  const draftBody = '夜雨落在渡口，沈舟把油布披在肩上，望着江心那盏迟迟没有靠岸的灯。他想起师父的叮嘱，却没有回头。江风卷着水汽扑面而来，他把灯笼提高了一些。';
  const draft = writeDraft(root, chapter, draftBody);
  const rec = await recordCandidateAndReview({
    projectRoot: root,
    chapter,
    stagingPath: draft,
    mode,
    requireReviews: false,
    reviews: [],
    config: loadConfig(root, {}),
    storyCli: null,
  });
  assert.ok(rec.candidateId, `应生成候选稿：${JSON.stringify(rec)}`);
  const rules = [...new Set((rec.findings || [])
    .filter((f) => f && !f.acked && (f.gate === 'blocking' || f.gate === 'review_required') && f.ruleId)
    .map((f) => String(f.ruleId)))];
  for (const ruleId of rules) {
    issueAuthorAck(root, {
      ruleId,
      scope: 'chapter',
      chapter,
      candidateSha256: rec.candidateSha256,
      reason: '账本完整性回归：作者确认合成测试稿',
    }, { channel: 'cli' });
  }
  const manifest = loadCandidate(root, rec.candidateId);
  assert.ok(manifest, '候选清单应可读取');
  return { draft, rec, manifest, rules };
}

function effectiveChapter(root, chapter = 1) {
  return path.join(root, 'chapters', `chapter-${String(chapter).padStart(2, '0')}.md`);
}

function assertUnchangedBeforePromotion(root, { candidateId, draft, chapter = 1, oldChapterBytes = null }) {
  const chapterFile = effectiveChapter(root, chapter);
  if (oldChapterBytes === null) {
    assert.equal(fs.existsSync(chapterFile), false, '预检失败不得写入 chapters 生效稿');
  } else {
    assert.ok(fs.existsSync(chapterFile), '修订测试的旧生效稿必须仍在');
    assert.ok(fs.readFileSync(chapterFile).equals(oldChapterBytes), '预检失败不得改动旧正文');
  }
  const manifest = loadCandidate(root, candidateId);
  assert.equal(manifest.status, 'awaiting_author', '预检失败后候选状态必须保持 awaiting_author');
  assert.equal(Boolean(manifest.committed), false, '预检失败后候选不得有 committed 标记');
  assert.ok(fs.existsSync(draft), '预检失败后 staging 原稿必须仍在');
  assert.equal(fs.existsSync(promotedRegistryFile(root)), false, '预检失败不得写入 promoted 注册表');
}

function runCliDoctor(root) {
  const home = tempDir('inkwell-cli-doctor-home-');
  const env = {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    DSH_AGENTS_HOME: home,
    INKWELL_STORY_CLI: '',
    STORY_CLI: '',
    NO_COLOR: '1',
  };
  const r = spawnSync(process.execPath, [CLI_PATH, 'doctor', '--project', root, '--json'], {
    cwd: root, env, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024,
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* 交由断言报告 */ }
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', json };
}

function assertStateCorrupt(root) {
  assert.throws(() => readState(root), (err) => err && err.code === ErrorCodes.LEDGER_STATE_CORRUPT);
}

describe('账本提交与体检完整性修复回归', () => {
  test('readState 严格校验：仅缺失 state 文件返回 0；{}、缺 revision、坏类型与坏 JSON 均 LEDGER_STATE_CORRUPT', () => {
    const root = makeProject('ledger-state-strict-');
    assert.equal(readState(root).revision, 0, 'state 文件不存在必须是唯一返回 0 的情形');
    const stateDir = inkwellPaths(root).ledgerMirror;
    fs.mkdirSync(stateDir, { recursive: true });
    const stateFile = path.join(stateDir, 'state.json');

    fs.writeFileSync(stateFile, '{"revision":3,"updatedAt":"2026-12-30T00:00:00.000Z"}\n', 'utf8');
    assert.equal(readState(root).revision, 3);

    const badStates = [
      '{}\n',
      '{"updatedAt":"2026-12-30T00:00:00.000Z"}\n',
      '{"revision":null}\n',
      '{"revision":"1"}\n',
      '{"revision":-1}\n',
      '{"revision":1.5}\n',
      '{ "revision": 1, broken json...',
    ];
    for (const raw of badStates) {
      fs.writeFileSync(stateFile, raw, 'utf8');
      assert.throws(
        () => readState(root),
        (err) => err && err.code === ErrorCodes.LEDGER_STATE_CORRUPT,
        `坏 state 必须抛 LEDGER_STATE_CORRUPT：${raw}`,
      );
      assert.equal(fs.readFileSync(stateFile, 'utf8'), raw, 'readState 失败不得改写原 state 字节');
    }
  });

  test('doctor acks 损坏 fail-closed；CLI doctor 健康 exit 0、不健康 exit 1', async () => {
    const root = makeProject('ledger-doctor-acks-');
    const healthy = runCliDoctor(root);
    assert.equal(healthy.status, 0, `健康项目 doctor 应 exit 0：${healthy.stdout}\n${healthy.stderr}`);
    assert.equal(healthy.json && healthy.json.healthy, true);
    assert.equal(healthy.json && healthy.json.acksCorrupt, false);

    const acksFile = inkwellPaths(root).acks;
    fs.mkdirSync(path.dirname(acksFile), { recursive: true });
    const brokenAcks = '{ 损坏凭据 ';
    fs.writeFileSync(acksFile, brokenAcks, 'utf8');
    const report = await runDoctor(root, {});
    assert.equal(report.healthy, false, 'acks.json 损坏时 doctor.healthy 必须为 false');
    assert.equal(report.acksCorrupt, true, 'acks.json 损坏时必须标记 acksCorrupt');
    assert.ok(report.warnings.some((w) => w.includes('acks.json')), `warnings 必须指出 acks.json：${JSON.stringify(report.warnings)}`);
    assert.ok(formatDoctor(report, '').includes('放行凭据损坏警告'), 'formatDoctor 必须展示放行凭据损坏警告');
    assert.equal(fs.readFileSync(acksFile, 'utf8'), brokenAcks, 'doctor 不得修改损坏的 acks.json');
    assert.throws(() => loadAcks(root), (err) => err && err.code === ErrorCodes.ACK_STORE_CORRUPT);

    const badAcksCli = runCliDoctor(root);
    assert.equal(badAcksCli.status, 1, `acks 损坏时 CLI doctor 应 exit 1：${badAcksCli.stdout}\n${badAcksCli.stderr}`);
    assert.equal(badAcksCli.json && badAcksCli.json.healthy, false);
    assert.equal(badAcksCli.json && badAcksCli.json.acksCorrupt, true);

    fs.rmSync(acksFile, { force: true });
    const cfgFile = inkwellPaths(root).config;
    fs.writeFileSync(cfgFile, '{ 损坏配置 ', 'utf8');
    const badCfgCli = runCliDoctor(root);
    assert.equal(badCfgCli.status, 1, '配置损坏时 CLI doctor 必须 exit 1');
    assert.equal(badCfgCli.json && badCfgCli.json.healthy, false);
    fs.rmSync(cfgFile, { force: true });

    const stateFile = path.join(inkwellPaths(root).ledgerMirror, 'state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, '{ 损坏账本 ', 'utf8');
    const badStateCli = runCliDoctor(root);
    assert.equal(badStateCli.status, 1, '账本损坏时 CLI doctor 必须 exit 1');
    assert.equal(badStateCli.json && badStateCli.json.healthy, false);
  });

  test('commitApprovedRun 在晋升前拒绝坏 state / {} state / 坏 acks，不产生半提交', async () => {
    // 坏 state JSON
    {
      const root = makeProject('ledger-preflight-badstate-');
      const { draft, manifest } = await makeApprovedCandidate(root);
      const stateFile = path.join(inkwellPaths(root).ledgerMirror, 'state.json');
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const broken = '{"revision":7, broken json...';
      fs.writeFileSync(stateFile, broken, 'utf8');
      const res = await commitApprovedRun({
        projectRoot: root, candidateId: manifest.candidateId, config: loadConfig(root, {}), storyCli: null,
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'unavailable');
      assert.equal(res.errorCode, ErrorCodes.LEDGER_STATE_CORRUPT);
      assertUnchangedBeforePromotion(root, { candidateId: manifest.candidateId, draft });
      assert.equal(fs.readFileSync(stateFile, 'utf8'), broken);
      assertStateCorrupt(root);
    }

    // 已存在 state.json 但缺 revision（{}）
    {
      const root = makeProject('ledger-preflight-emptystate-');
      const { draft, manifest } = await makeApprovedCandidate(root);
      const stateFile = path.join(inkwellPaths(root).ledgerMirror, 'state.json');
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, '{}\n', 'utf8');
      const res = await commitApprovedRun({
        projectRoot: root, candidateId: manifest.candidateId, config: loadConfig(root, {}), storyCli: null,
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'unavailable');
      assert.equal(res.errorCode, ErrorCodes.LEDGER_STATE_CORRUPT);
      assertUnchangedBeforePromotion(root, { candidateId: manifest.candidateId, draft });
      assert.equal(fs.readFileSync(stateFile, 'utf8'), '{}\n');
    }

    // acks.json 损坏
    {
      const root = makeProject('ledger-preflight-badacks-');
      const { draft, manifest } = await makeApprovedCandidate(root);
      const acksFile = inkwellPaths(root).acks;
      const broken = '{ 损坏凭据 ';
      fs.writeFileSync(acksFile, broken, 'utf8');
      const res = await commitApprovedRun({
        projectRoot: root, candidateId: manifest.candidateId, config: loadConfig(root, {}), storyCli: null,
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'unavailable');
      assert.equal(res.errorCode, ErrorCodes.ACK_STORE_CORRUPT);
      assertUnchangedBeforePromotion(root, { candidateId: manifest.candidateId, draft });
      assert.equal(fs.readFileSync(acksFile, 'utf8'), broken);
    }
  });

  test('commitApprovedRun 在晋升前拒绝非法 delta 与 expectedRevision 冲突，不写正文', async () => {
    {
      const root = makeProject('ledger-preflight-baddelta-');
      const { draft, manifest } = await makeApprovedCandidate(root);
      const res = await commitApprovedRun({
        projectRoot: root,
        candidateId: manifest.candidateId,
        expectedRevision: 0,
        delta: {
          schema_version: 1,
          chapter: 1,
          expected_state_revision: 0,
          mode: 'append',
          delta: { result: '' },
          unexpectedField: true,
        },
        config: loadConfig(root, {}),
        storyCli: null,
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'failed');
      assert.equal(res.errorCode, ErrorCodes.LEDGER_PROJECT_INVALID);
      assertUnchangedBeforePromotion(root, { candidateId: manifest.candidateId, draft });
      assert.equal(readState(root).revision, 0);
    }
    {
      const root = makeProject('ledger-preflight-revconflict-');
      const { draft, manifest } = await makeApprovedCandidate(root);
      const res = await commitApprovedRun({
        projectRoot: root,
        candidateId: manifest.candidateId,
        expectedRevision: 9,
        config: loadConfig(root, {}),
        storyCli: null,
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'failed');
      assert.equal(res.errorCode, ErrorCodes.LEDGER_REVISION_CONFLICT);
      assertUnchangedBeforePromotion(root, { candidateId: manifest.candidateId, draft });
      assert.equal(readState(root).revision, 0);
    }
  });

  test('commitApprovedRun 晋升后提交失败时补偿回滚旧正文、注册表、manifest、staging 与归档', async () => {
    const root = makeProject('ledger-rollback-after-promote-');
    const oldBody = '旧版第一章原稿字节，必须完整恢复。\n';
    const oldFile = writeChapter(root, 1, oldBody);
    const oldBytes = fs.readFileSync(oldFile);
    const { draft, manifest } = await makeApprovedCandidate(root, { mode: 'revision', existingBody: oldBody });
    const draftBefore = fs.readFileSync(draft);
    const manifestFile = candidateManifestFile(manifest);
    const manifestBefore = fs.readFileSync(manifestFile);
    const stateFile = path.join(inkwellPaths(root).ledgerMirror, 'state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, '{"revision":0}\n', 'utf8');

    let promotedObserved = false;
    const res = await commitApprovedRun({
      projectRoot: root,
      candidateId: manifest.candidateId,
      config: loadConfig(root, {}),
      storyCli: null,
      deps: {
        promoteCandidate: async (opts) => {
          const r = await promoteCandidate(opts);
          if (r.ok) {
            promotedObserved = true;
            // 模拟晋升后、账本提交前 state 被并发破坏。
            fs.writeFileSync(stateFile, '{"revision":7, broken after promote...', 'utf8');
          }
          return r;
        },
      },
    });
    assert.equal(promotedObserved, true, '测试必须先真实完成晋升');
    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, true, `晋升后失败必须补偿回滚：${JSON.stringify(res)}`);
    assert.equal(res.rollback && res.rollback.ok, true, JSON.stringify(res.rollback));
    assert.ok(res.rollback.recoveryFile && fs.existsSync(res.rollback.recoveryFile), '补偿回滚必须写 recovery 日志');
    assert.ok(fs.readFileSync(effectiveChapter(root, 1)).equals(oldBytes), '旧正文必须逐字节恢复');
    assert.ok(fs.readFileSync(manifestFile).equals(manifestBefore), '候选清单必须恢复到晋升前字节（awaiting_author）');
    assert.equal(loadCandidate(root, manifest.candidateId).status, 'awaiting_author');
    assert.equal(fs.existsSync(promotedRegistryFile(root)), false, 'promoted 注册表必须恢复到晋升前（不存在）');
    assert.ok(fs.existsSync(draft) && fs.readFileSync(draft).equals(draftBefore), 'staging 原稿必须恢复');
    assert.equal(res.rollback.restored.submittedArchiveRemoved, true, '本次晋升产生的新 submitted 归档必须移除');
    const submittedDir = inkwellPaths(root).submitted;
    assert.equal(!fs.existsSync(submittedDir) || fs.readdirSync(submittedDir).length === 0, true, '回滚后不得残留本次晋升归档');
    assertStateCorrupt(root);
  });

  test('commitApprovedRun 晋升后门禁复核失败也回滚并回到 awaiting_author，不留下半晋升正文', async () => {
    const root = makeProject('ledger-rollback-gate-refusal-');
    const { draft, manifest } = await makeApprovedCandidate(root);
    const draftBefore = fs.readFileSync(draft);
    const manifestFile = candidateManifestFile(manifest);
    const manifestBefore = fs.readFileSync(manifestFile);
    const acksFile = inkwellPaths(root).acks;
    let promotedObserved = false;
    const res = await commitApprovedRun({
      projectRoot: root,
      candidateId: manifest.candidateId,
      config: loadConfig(root, {}),
      storyCli: null,
      deps: {
        promoteCandidate: async (opts) => {
          const r = await promoteCandidate(opts);
          if (r.ok) {
            promotedObserved = true;
            // 模拟晋升后、账本提交前作者凭据被移除；commit 内门禁复核将拒绝。
            fs.rmSync(acksFile, { force: true });
          }
          return r;
        },
      },
    });
    assert.equal(promotedObserved, true, '测试必须先真实完成晋升');
    assert.equal(res.ok, false);
    assert.equal(res.status, 'awaiting_author', `门禁复核失败应回滚并返回待作者裁决：${JSON.stringify(res)}`);
    assert.equal(res.rolledBack, true);
    assert.equal(res.verdict, 'review');
    assert.equal(fs.existsSync(effectiveChapter(root, 1)), false, '回滚后不得留下已晋升正文');
    assert.equal(loadCandidate(root, manifest.candidateId).status, 'awaiting_author');
    assert.ok(fs.readFileSync(manifestFile).equals(manifestBefore));
    assert.ok(fs.existsSync(draft) && fs.readFileSync(draft).equals(draftBefore));
    assert.equal(fs.existsSync(promotedRegistryFile(root)), false);
    assert.equal(readState(root).revision, 0);
  });

  test('成功提交写 manifest committed/committedRevision；重复提交幂等且不推进 revision', async () => {
    const root = makeProject('ledger-idempotent-commit-');
    const { manifest } = await makeApprovedCandidate(root);
    const cfg = loadConfig(root, {});
    const first = await commitApprovedRun({
      projectRoot: root, candidateId: manifest.candidateId, config: cfg, storyCli: null,
    });
    assert.equal(first.ok, true, `首次提交应成功：${JSON.stringify(first)}`);
    assert.equal(first.status, 'committed');
    assert.equal(first.revision, 1);
    assert.equal(readState(root).revision, 1);
    const chapterFile = effectiveChapter(root, 1);
    assert.ok(fs.existsSync(chapterFile));
    const chapterBefore = fs.readFileSync(chapterFile);
    const committedManifest = loadCandidate(root, manifest.candidateId);
    assert.equal(committedManifest.status, 'promoted');
    assert.equal(committedManifest.committed, true);
    assert.equal(committedManifest.committedRevision, 1);
    assert.ok(committedManifest.committedAt, '应记录 committedAt');
    const gatesFile = inkwellPaths(root).gatesLog;
    const commitEntriesBefore = fs.existsSync(gatesFile)
      ? fs.readFileSync(gatesFile, 'utf8').split(/\r?\n/).filter((line) => line.includes('"kind":"commit"')).length
      : 0;

    const second = await commitApprovedRun({
      projectRoot: root, candidateId: manifest.candidateId, config: cfg, storyCli: null,
    });
    assert.equal(second.ok, true);
    assert.equal(second.status, 'committed');
    assert.equal(second.alreadyCommitted, true);
    assert.equal(second.revision, 1);
    assert.equal(String(second.text || '').includes('/inkwell-ack'), false, '幂等返回不得再提示旧候选 ack 重签');
    assert.equal(readState(root).revision, 1, '重复提交不得再次推进 revision');
    assert.ok(fs.readFileSync(chapterFile).equals(chapterBefore), '重复提交不得改写生效正文');
    const commitEntriesAfter = fs.existsSync(gatesFile)
      ? fs.readFileSync(gatesFile, 'utf8').split(/\r?\n/).filter((line) => line.includes('"kind":"commit"')).length
      : 0;
    assert.equal(commitEntriesAfter, commitEntriesBefore, '重复提交不得产生新的 commit 审计记录');
    assert.equal(loadCandidate(root, manifest.candidateId).committedRevision, 1);
  });
});
