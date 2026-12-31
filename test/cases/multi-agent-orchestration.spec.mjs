import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject } from '../helpers.mjs';
import * as entry from '../../index.js';
import { loadConfig } from '../../lib/core/config.js';
import { recordCandidateAndReview } from '../../lib/orchestrator/pipeline.js';
import { listDelegationRuns } from '../../lib/orchestrator/delegate.js';
import { newRecordId, writeRecord } from '../../lib/memory/store.js';

const DRAFT_BODY = '夜雨落在渡口，沈舟把油布披在肩上，望着江心那盏迟迟没有靠岸的灯。他想起师父的叮嘱，却没有回头。';
const OUTLINE = '---\ntitle: 第1章 渡口夜雨\n---\n\n- 沈舟夜访渡口，决定留下\n';

function makeCtx(root, preset = 'inkwell-chief', extra = {}) {
  const session = { id: `sess-${preset}`, header: { cwd: root, agentPreset: preset } };
  const tools = [];
  const commands = [];
  const guards = [];
  const hooks = new Map();
  const ctx = {
    tools: { register: (t) => tools.push(t), guard: (fn) => guards.push(fn) },
    commands: { register: (c) => commands.push(c) },
    systemPrompt: { section() {} },
    on(ev, fn) { if (!hooks.has(ev)) hooks.set(ev, []); hooks.get(ev).push(fn); },
    agentPresets: { presetForSession: () => preset },
    workingDirectory: { get: () => root },
    ...extra,
  };
  const runtime = entry.apply(ctx, {});
  const tool = (name) => tools.find((t) => t.name === name);
  return { ctx, runtime, tools, commands, guards, hooks, session, tool };
}

function makeOrchestrationProject(prefix = 'ik-orch-') {
  const root = makeProject(prefix);
  fs.mkdirSync(path.join(root, '大纲'), { recursive: true });
  fs.writeFileSync(path.join(root, '大纲', '细纲_第001章.md'), OUTLINE, 'utf8');
  fs.mkdirSync(path.join(root, '.inkwell', 'staging'), { recursive: true });
  const draft = path.join(root, '.inkwell', 'staging', 'chapter-001.md');
  fs.writeFileSync(draft, [
    '---',
    'title: 第1章 渡口夜雨',
    'number: 1',
    'characters: []',
    'word-count: 48',
    '---',
    '',
    DRAFT_BODY,
  ].join('\n'), 'utf8');
  return { root, draft };
}

const WRITER_RECEIPT = {
  summary: '完成第 1 章草稿，渡口夜雨定下离别基调。',
  files: ['.inkwell/staging/chapter-001.md'],
  sections: {
    '实际读取的参考章节（未读取写「未读取」）': '未读取',
    '核心要点': '沈舟夜访渡口，决定留下。',
    '待作者裁决项（无则写「无」）': '无',
  },
  pending_decisions: [],
  findings: [],
};

function scriptedSubagents() {
  const calls = [];
  const subagents = {
    startActivation: async (req) => {
      calls.push({ agentPreset: req.agentPreset, label: req.label, prompt: req.prompt });
      let payload;
      if (req.agentPreset === 'inkwell-writer') payload = WRITER_RECEIPT;
      else payload = { verdict: 'pass', findings: [] };
      return {
        result: {
          stopReason: 'completed',
          output: [{ type: 'text', text: `完成。\n\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`` }],
        },
      };
    },
  };
  return { subagents, calls };
}

describe('多 Agent 受控编排与回执工具（multi-agent-orchestration）', () => {
  test('新工具仅主编可调用；缺少宿主 subagents 时返回可操作 SUBAGENT_UNAVAILABLE 且评审工具做入参门禁', async () => {
    const { root } = makeOrchestrationProject('ik-orch-perm-');
    const chief = makeCtx(root, 'inkwell-chief');
    const runTool = chief.tool('inkwell_run_chapter');
    const revTool = chief.tool('inkwell_review_submit');
    assert.ok(runTool && revTool, '应注册 inkwell_run_chapter 与 inkwell_review_submit');
    assert.equal(chief.tools.length, 13);
    assert.ok(runTool.description.includes('受控'));

    const unavailable = await runTool.execute({ projectRoot: root, chapter: 1, roleId: 'inkwell-chief' }, {});
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.code, 'SUBAGENT_UNAVAILABLE');
    assert.ok(unavailable.guidance.includes('inkwell_review_submit'), `指引应给出替代路径：${unavailable.guidance}`);
    assert.ok(unavailable.text.includes('SUBAGENT_UNAVAILABLE'));

    const writer = makeCtx(root, 'inkwell-writer');
    await assert.rejects(
      () => writer.tool('inkwell_run_chapter').execute({ projectRoot: root, chapter: 1 }, { agent: { session: writer.session } }),
      (e) => e && (e.code === 'TOOL_ACCESS_DENIED' || /无权/.test(e.message)),
    );
    await assert.rejects(
      () => writer.tool('inkwell_review_submit').execute({ projectRoot: root, chapter: 1, reviews: [] }, { agent: { session: writer.session } }),
      (e) => e && (e.code === 'TOOL_ACCESS_DENIED' || /无权/.test(e.message)),
    );

    const execChief = { agent: { session: chief.session } };
    const badArg = await revTool.execute({ projectRoot: root, chapter: 1, reviews: [], roleId: 'inkwell-chief' }, execChief);
    assert.equal(badArg.code, 'BAD_ARGUMENT');
    const badRole = await revTool.execute({ projectRoot: root, chapter: 1, reviews: [{ reviewer: 'keeper', receipt: { verdict: 'pass', findings: [] } }], roleId: 'inkwell-chief' }, execChief);
    assert.equal(badRole.code, 'RECEIPT_INVALID');
    const noCand = await revTool.execute({ projectRoot: root, chapter: 1, roleId: 'inkwell-chief', reviews: [{ reviewer: 'continuity', receipt: { verdict: 'pass', findings: [] } }] }, execChief);
    assert.equal(noCand.code, 'CANDIDATE_REQUIRED');
  });

  test('inkwell_run_chapter 受控串行编排：mock dispatcher 走完 draft→review→gate，注入记忆并留下受控租约留痕', async () => {
    const { root } = makeOrchestrationProject('ik-orch-run-');
    writeRecord(root, {
      id: newRecordId(),
      scope: { level: 'global', value: null },
      kind: 'world_fact',
      assertion: '渡口钟楼在雨夜会亮起三盏灯，这是本地船工的暗号。',
      source: { kind: 'explicit_user', ref: '作者设定', confidence: 'high' },
      status: 'active',
      valid_from: '2026-12-31',
    });
    const { subagents, calls } = scriptedSubagents();
    const chief = makeCtx(root, 'inkwell-chief', { subagents });
    const res = await chief.tool('inkwell_run_chapter').execute({
      projectRoot: root, chapter: 1, mode: 'draft', roleId: 'inkwell-chief',
    }, { agent: { session: chief.session } });
    assert.equal(res.chapter, 1);
    assert.ok(res.runId, '应创建运行 runId');
    assert.ok(res.candidateId, `完成候选记录应返回 candidateId：${JSON.stringify(res)}`);
    assert.equal(res.status, 'awaiting_author', `无作者 ack 不得越过裁决直接提交：${res.status}`);
    assert.ok(Array.isArray(res.findings));
    assert.ok(!fs.existsSync(path.join(root, 'chapters', 'chapter-01.md')), '受控编排不得绕过 ack 写生效稿');
    assert.equal(calls.length, 3, `应派发 writer + continuity + lint 共 3 个子代理，实际 ${calls.map((c) => c.agentPreset)}`);
    assert.deepEqual(calls.map((c) => c.agentPreset).sort(), ['inkwell-continuity', 'inkwell-lint', 'inkwell-writer'].sort());
    const writerCall = calls.find((c) => c.agentPreset === 'inkwell-writer');
    const writerPrompt = writerCall.prompt.map((b) => b.text).join('\n');
    assert.ok(writerPrompt.includes('【角色契约与输入要求（派单器自动附加，优先遵守）】'), '受控派单必须含契约块');
    assert.ok(writerPrompt.includes('路径映射（外部技能约定 → 墨井目录）'), '受控派单必须含路径映射');
    assert.ok(writerPrompt.includes('【墨井 · 触发记忆】') && writerPrompt.includes('渡口钟楼在雨夜会亮起三盏灯'), '受控派单必须注入触发记忆');

    const runs = listDelegationRuns(root, { limit: 20 });
    assert.ok(runs.length >= 3, `受控派单应逐次留痕（writer/continuity/lint）：${runs.length}`);
    const roles = runs.map((r) => r.roleId);
    assert.ok(roles.includes('inkwell-writer') && roles.includes('inkwell-continuity') && roles.includes('inkwell-lint'), JSON.stringify(roles));
    for (const r of runs.filter((x) => x.roleId !== 'inkwell-writer')) {
      assert.equal(r.state, 'released');
      assert.equal(r.outcome, 'ok');
      assert.equal(r.receiptValid, true);
    }
    assert.ok(chief.runtime.delegation.list(root).length === 0, '受控派单结束应释放全部租约');
  });

  test('inkwell_review_submit：RECEIPT_INVALID/EVIDENCE_UNGROUNDED 均不写入，合法双回执合并同证据 finding 并标 reviewers', async () => {
    const { root, draft } = makeOrchestrationProject('ik-orch-rev-');
    const config = loadConfig(root, {});
    const first = await recordCandidateAndReview({
      projectRoot: root, chapter: 1, stagingPath: draft,
      reviews: [
        { reviewer: 'continuity', receipt: { verdict: 'pass', findings: [] } },
        { reviewer: 'lint', receipt: { verdict: 'pass', findings: [] } },
      ],
      requireReviews: true, config, storyCli: null,
    });
    assert.ok(first.candidateId, '前置候选应建立');
    const chief = makeCtx(root, 'inkwell-chief');
    const revTool = chief.tool('inkwell_review_submit');
    const exec = { agent: { session: chief.session } };

    const invalid = await revTool.execute({
      projectRoot: root, chapter: 1, roleId: 'inkwell-chief',
      reviews: [{ reviewer: 'continuity', receipt: '不是 JSON 回执' }],
    }, exec);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'RECEIPT_INVALID');
    assert.ok(invalid.errors.length >= 1);

    const shared = {
      ruleId: 'INK-ORPHAN', category: 'consistency', severity: 'S1',
      location: '.inkwell/staging/chapter-001.md', evidence: '夜雨落在渡口',
      issue: '师父叮嘱这一伏笔在本章未回收', fix: '在结尾补一句回收呼应',
    };
    const ungrounded = await revTool.execute({
      projectRoot: root, chapter: 1, roleId: 'inkwell-chief',
      reviews: [{ reviewer: 'continuity', receipt: { verdict: 'block', findings: [{ ...shared, evidence: '稿件里根本不存在的句子' }] } }],
    }, exec);
    assert.equal(ungrounded.ok, false);
    assert.equal(ungrounded.code, 'EVIDENCE_UNGROUNDED');
    assert.ok(ungrounded.errors.some((e) => e.reviewer === 'continuity' && e.ruleId === 'INK-ORPHAN'));

    const okRes = await revTool.execute({
      projectRoot: root, chapter: 1, roleId: 'inkwell-chief', candidatePath: '.inkwell/staging/chapter-001.md',
      reviews: [
        { reviewer: 'continuity', receipt: { verdict: 'block', findings: [shared] } },
        { reviewer: 'lint', receipt: { verdict: 'block', findings: [shared] } },
      ],
    }, exec);
    assert.equal(okRes.chapter, 1);
    assert.equal(okRes.status, 'awaiting_author');
    assert.ok(okRes.candidateId);
    const merged = okRes.findings.filter((f) => f.ruleId === 'INK-ORPHAN');
    assert.equal(merged.length, 1, `相同证据的跨审校 finding 必须合并为一条：${JSON.stringify(okRes.findings.filter((f) => f.ruleId === 'INK-ORPHAN'))}`);
    assert.deepEqual([...merged[0].reviewers].sort(), ['continuity', 'lint']);
    assert.equal(merged[0].reviewer, undefined, '合并后以 reviewers 数组表示，不再保留单数 reviewer');
    assert.equal(merged[0].gate, 'blocking');
    assert.ok(!fs.existsSync(path.join(root, 'chapters', 'chapter-01.md')), '回执收录绝不直写生效稿');
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, '墨井', 'audit', 'gates.log'), 'utf8').trim().split('\n').pop()).kind, 'review-grounding');
  });
});
