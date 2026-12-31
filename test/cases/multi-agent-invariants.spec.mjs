import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject } from '../helpers.mjs';
import * as entry from '../../index.js';
import { loadConfig } from '../../lib/core/config.js';
import { mergeFindings } from '../../lib/orchestrator/pipeline.js';
import { runChapterLoop } from '../../lib/orchestrator/chapter-loop.js';
import { DelegationCoordinator, listDelegationRuns } from '../../lib/orchestrator/delegate.js';
import { runUiBridge } from '../../lib/ui/bridge.js';

function makeLoopProject(prefix = 'ik-inv-') {
  const root = makeProject(prefix);
  fs.mkdirSync(path.join(root, '大纲'), { recursive: true });
  fs.writeFileSync(path.join(root, '大纲', '细纲_第001章.md'), '---\ntitle: 第1章 渡口夜雨\n---\n\n- 沈舟夜访渡口，决定留下\n', 'utf8');
  fs.mkdirSync(path.join(root, '.inkwell', 'staging'), { recursive: true });
  const draft = path.join(root, '.inkwell', 'staging', 'chapter-001.md');
  fs.writeFileSync(draft, '---\ntitle: 第1章 渡口夜雨\nnumber: 1\nword-count: 24\n---\n\n夜雨落在渡口，沈舟把油布披在肩上。\n', 'utf8');
  return { root, draft };
}

function auditAll(root) {
  const dir = path.join(root, '墨井', 'audit');
  let s = '';
  try { for (const n of fs.readdirSync(dir)) s += fs.readFileSync(path.join(dir, n), 'utf8') + '\n'; } catch { /* none */ }
  return s;
}

const passReviews = () => [
  { reviewer: 'continuity', receipt: { verdict: 'pass', findings: [] } },
  { reviewer: 'lint', receipt: { verdict: 'pass', findings: [] } },
];

describe('多 Agent 不变量（multi-agent-invariants）', () => {
  test('M-03 mergeFindings：跨审校同证据去重、合并 reviewers、保留最严 gate、acked 取与、reviewFailed 取或', () => {
    const base = { ruleId: 'INK-ORPHAN', category: 'consistency', location: 'chapters/chapter-01.md', evidence: '夜雨落在渡口' };
    const merged = mergeFindings([
      [{ ...base, gate: 'review_required', severity: 'S2', issue: '来自连续性', reviewer: 'continuity', acked: true, ackReason: '作者放行', fix: '补回收' }],
      [
        { ...base, gate: 'blocking', severity: 'S1', issue: '来自文风', reviewer: 'lint', acked: false, fix: '补一段呼应', reviewFailed: true, failureReason: '解析失败' },
        { ...base, ruleId: 'INK-OTHER', issue: '不同规则', gate: 'advisory', severity: 'S3', reviewer: 'lint', acked: false },
        { ...base, evidence: '另一个证据', issue: '同规则不同证据', gate: 'advisory', severity: 'S3', reviewer: 'continuity', acked: false },
      ],
    ]);
    const hit = merged.filter((f) => f.ruleId === 'INK-ORPHAN' && f.evidence === '夜雨落在渡口');
    assert.equal(hit.length, 1, '相同 ruleId+location+归一化 evidence 必须合并');
    assert.deepEqual([...hit[0].reviewers].sort(), ['continuity', 'lint']);
    assert.equal(hit[0].gate, 'blocking', '合并保留最严 gate');
    assert.equal(hit[0].severity, 'S1');
    assert.equal(hit[0].issue, '来自文风', '最严项的描述优先');
    assert.equal(hit[0].acked, false, 'ack 取与：任一审校未放行即未放行');
    assert.equal(hit[0].reviewFailed, true, 'reviewFailed 取或');
    assert.equal(hit[0].failureReason, '解析失败');
    assert.equal(hit[0].reviewer, undefined);
    assert.equal(hit[0].ackReason, undefined, '未 acked 时不保留 ackReason');
    assert.equal(merged.filter((f) => f.ruleId === 'INK-OTHER').length, 1, '不同 ruleId 不合并');
    assert.equal(merged.filter((f) => f.ruleId === 'INK-ORPHAN' && f.evidence === '另一个证据').length, 1, '不同证据不合并');
    const spaces = mergeFindings([
      [{ ...base, evidence: '夜雨  落在渡口', gate: 'advisory', issue: 'a', reviewer: 'continuity' }],
      [{ ...base, evidence: '夜雨 落在渡口', gate: 'advisory', issue: 'b', reviewer: 'lint' }],
    ]);
    assert.equal(spaces.length, 1, 'evidence 归一化空白后相同应合并');
    assert.deepEqual([...spaces[0].reviewers].sort(), ['continuity', 'lint']);
  });

  test('M-09 staging 按角色前缀隔离：writer 不得写 outline-*，护栏拒绝并写 staging-ownership-denied 审计', () => {
    const { root } = makeLoopProject('ik-inv-stage-');
    const writerPreset = { presetForSession: () => 'inkwell-writer' };
    const exec = (rel) => ({ name: 'write', arguments: { path: rel, content: 'x' }, agent: { session: { id: 's' } } });
    assert.equal(entry.guardRoleScope(exec('.inkwell/staging/chapter-001.md'), {}, root, null, writerPreset), null, 'writer 写 chapter-* 允许');
    const denied = entry.guardRoleScope(exec('.inkwell/staging/outline-001.md'), {}, root, null, writerPreset);
    assert.ok(typeof denied === 'string' && denied.includes('chapter-'), `writer 写 outline-* 必须拒绝：${denied}`);
    assert.ok(auditAll(root).includes('staging-ownership-denied'));
    assert.ok(auditAll(root).includes('.inkwell/staging/outline-001.md'));

    const architectPreset = { presetForSession: () => 'inkwell-architect' };
    assert.equal(entry.guardRoleScope(exec('.inkwell/staging/outline-001.md'), {}, root, null, architectPreset), null);
    assert.ok(typeof entry.guardRoleScope(exec('.inkwell/staging/chapter-001.md'), {}, root, null, architectPreset) === 'string');

    const charPreset = { presetForSession: () => 'inkwell-characterizer' };
    assert.equal(entry.guardRoleScope(exec('.inkwell/staging/character-shen.md'), {}, root, null, charPreset), null);
    assert.ok(typeof entry.guardRoleScope(exec('.inkwell/staging/outline-1.md'), {}, root, null, charPreset) === 'string');
  });

  test('M-05 并发上限/按章单飞/单章预算硬拦截，取消释放并触发中断；bridge inkwell.runs/cancel 可观测可控', async () => {
    const root = makeProject('ik-inv-budget-');
    const coord = new DelegationCoordinator({ maxParallel: 2, maxDelegationsPerChapter: 2 });
    const a = coord.acquire(root, { chapter: 1, toolName: 'inkwell_writer' });
    await assert.rejects(
      async () => coord.acquire(root, { chapter: 1, toolName: 'inkwell_writer' }),
      (e) => e && e.message && /按章|单飞|已有/.test(e.message),
    );
    const b = coord.acquire(root, { chapter: 2, toolName: 'inkwell_writer' });
    await assert.rejects(
      async () => coord.acquire(root, { chapter: 3, toolName: 'inkwell_writer' }),
      (e) => e && /并行/.test(e.message),
    );
    coord.release(root, a.id, { reason: 'tool-failed', outcome: 'error' });
    coord.release(root, b.id, { reason: 'tool-failed', outcome: 'error' });
    const c1 = coord.acquire(root, { chapter: 1, toolName: 'inkwell_writer' });
    coord.release(root, c1.id, { reason: 'tool-failed', outcome: 'error' });
    await assert.rejects(
      async () => coord.acquire(root, { chapter: 1, toolName: 'inkwell_writer' }),
      (e) => e && e.details && e.details.code === 'DELEGATION_BUDGET_EXCEEDED' && e.details.attempts === 2 && e.details.max === 2,
    );

    const coord2 = new DelegationCoordinator({ maxParallel: 2, maxDelegationsPerChapter: 8 });
    const interrupted = [];
    coord2.setInterrupter((info) => { interrupted.push(info); return true; });
    coord2.acquire(root, { chapter: 5, toolName: 'inkwell_writer' });
    const l6 = coord2.acquire(root, { chapter: 6, toolName: 'inkwell_continuity' });
    const env = { root, runtime: { delegation: coord2, pluginConfig: {} }, invocation: {}, ctx: {} };
    const runsBefore = await runUiBridge({ op: 'inkwell.runs', limit: 10 }, env);
    assert.equal(runsBefore.ok, true);
    assert.equal(runsBefore.data.active.length, 2);
    assert.equal(runsBefore.data.maxParallel, 2);
    assert.equal(runsBefore.data.maxDelegationsPerChapter, 8);
    assert.ok(runsBefore.data.recent.length >= 2);

    const cancelled = await runUiBridge({ op: 'inkwell.cancel', chapter: 5 }, env);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.data.released.length, 1);
    assert.equal(cancelled.data.interrupted, true);
    assert.equal(interrupted.length, 1, '取消必须尝试中断对应子代理');
    const runs = listDelegationRuns(root, { limit: 20 });
    const interruptedRun = runs.find((r) => r.releaseReason === 'user-interrupt');
    assert.ok(interruptedRun, '取消必须落用户中断留痕');
    assert.equal(interruptedRun.outcome, 'interrupted');
    assert.ok(auditAll(root).includes('user-interrupt'));
    const badCancel = await runUiBridge({ op: 'inkwell.cancel' }, env);
    assert.equal(badCancel.ok, false);
    assert.equal(badCancel.error.code, 'UI_REQUEST_INVALID');
    void l6;
  });

  test('M-10 修订轮数/时长/提示词预算超限均转 NEEDS_HUMAN 且不派发子代理', async () => {
    const { root, draft } = makeLoopProject('ik-inv-budget-loop-');
    const baseCfg = loadConfig(root, {});

    const rev = await runChapterLoop({
      projectRoot: root, chapter: 1, stagingPath: draft, mode: 'revision', revisionRound: 2, reviews: passReviews(),
      config: { ...baseCfg, maxRevisionRounds: 1 },
    });
    assert.equal(rev.status, 'NEEDS_HUMAN');
    assert.equal(rev.at, 'S5');
    assert.ok(rev.reason.includes('修订轮数 2 超过上限 1'), rev.reason);
    assert.equal(rev.ok, false);

    const timed = await runChapterLoop({
      projectRoot: root, chapter: 1, stagingPath: draft, reviews: passReviews(),
      config: { ...baseCfg, maxRunMinutes: 0.000001 },
    });
    assert.equal(timed.status, 'NEEDS_HUMAN');
    assert.ok(timed.reason.includes('上限'), timed.reason);

    let dispatched = 0;
    const dispatcher = {
      available: true,
      dispatch: async () => { dispatched += 1; throw new Error('超预算时不得派发 writer'); },
      dispatchParallel: async () => { dispatched += 1; throw new Error('超预算时不得派发审校'); },
    };
    const writerTooBig = await runChapterLoop({
      projectRoot: root, chapter: 1, dispatcher,
      config: { ...baseCfg, maxDelegationPromptBytes: 32 },
    });
    assert.equal(writerTooBig.status, 'NEEDS_HUMAN');
    assert.equal(writerTooBig.at, 'S5');
    assert.equal(writerTooBig.code, 'DELEGATION_PROMPT_TOO_LARGE');
    assert.equal(dispatched, 0, '预算检查失败不得调用 dispatcher');

    const bigDraft = path.join(root, '.inkwell', 'staging', 'chapter-big-001.md');
    fs.writeFileSync(bigDraft, `---\ntitle: 第1章\nnumber: 1\nword-count: 1000\n---\n\n${'夜雨落在渡口，沈舟把油布披在肩上。'.repeat(80)}\n`, 'utf8');
    const reviewTooBig = await runChapterLoop({
      projectRoot: root, chapter: 1, stagingPath: bigDraft, dispatcher,
      config: { ...baseCfg, maxDelegationPromptBytes: 64 },
    });
    assert.equal(reviewTooBig.status, 'NEEDS_HUMAN');
    assert.equal(reviewTooBig.at, 'S7');
    assert.equal(reviewTooBig.code, 'DELEGATION_PROMPT_TOO_LARGE');
    assert.equal(dispatched, 0);
  });
});
