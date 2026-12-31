import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, tempDir } from '../helpers.mjs';
import { loadConfig } from '../../lib/core/config.js';
import * as entryNs from '../../index.js';
import { runChapterLoop } from '../../lib/orchestrator/chapter-loop.js';
import { readState } from '../../lib/ledger/delta.js';
import { listRecords } from '../../lib/memory/store.js';

async function importNew(rel) {
  try {
    return await import(new URL(rel, import.meta.url).href);
  } catch (err) {
    throw new Error(`缺少新版模块（${rel}）：${err && err.message ? err.message : String(err)}`);
  }
}

function makeCtx(presetId = null) {
  const tools = [];
  const commands = [];
  const ctx = {
    tools: { register: (t) => tools.push(t), guard: () => {} },
    commands: { register: (c) => commands.push(c) },
    systemPrompt: { section: () => {} },
    on: () => {},
    agentPresets: { presetForSession: () => presetId },
  };
  entryNs.apply(ctx, {});
  return { ctx, tools, commands };
}

function toolByName(tools, name) {
  const t = tools.find((item) => item.name === name);
  assert.ok(t, `工具未注册：${name}`);
  return t;
}

function commandByName(commands, name) {
  const c = commands.find((item) => item.name === name);
  assert.ok(c && typeof c.handler === 'function', `命令未注册或缺少独立 handler：${name}`);
  return c;
}

const DRAFT_BODY = '夜雨落在渡口，沈舟把油布披在肩上，望着江心那盏迟迟没有靠岸的灯。他想起师父的叮嘱，却没有回头。江风卷着水汽扑面而来，他把灯笼提高了一些。';

function makePipelineProject() {
  const root = makeProject('w5-pipe-');
  fs.mkdirSync(path.join(root, '大纲'), { recursive: true });
  fs.writeFileSync(path.join(root, '大纲', '细纲_第001章.md'), '---\ntitle: 第1章 渡口夜雨\n---\n\n- 沈舟夜访渡口，决定留下\n', 'utf8');
  const draft = path.join(root, '.inkwell', 'staging', 'draft-01.md');
  fs.writeFileSync(draft, [
    '---',
    'title: 第1章 渡口夜雨',
    'number: 1',
    'characters: []',
    'word-count: 83',
    '---',
    '',
    DRAFT_BODY,
  ].join('\n'), 'utf8');
  return { root, draft };
}

function effectiveChapterPath(root) {
  return path.join(root, 'chapters', 'chapter-01.md');
}

function passReviews() {
  return [
    { role: 'continuity', verdict: 'pass', findings: [] },
    { role: 'lint', verdict: 'pass', findings: [] },
  ];
}

async function ackAllUnackedForChapter(root, r1) {
  const { issueAuthorAck } = await importNew('../../lib/core/ack-store.js');
  const ruleIds = [...new Set((r1.findings || [])
    .filter((f) => !f.acked && (f.gate === 'blocking' || f.gate === 'review_required') && f.ruleId)
    .map((f) => f.ruleId))];
  assert.ok(ruleIds.length >= 1, '合成夹具应至少存在一条待作者知情放行的 review_required 项以验证 ack 闭环');
  for (const ruleId of ruleIds) {
    issueAuthorAck(root, {
      ruleId,
      scope: 'chapter',
      chapter: 1,
      candidateSha256: r1.candidateSha256,
      reason: '作者已审阅合成测试发现项并知情放行',
    }, { channel: 'cli' });
  }
  return ruleIds.length;
}

describe('W5 编排流水线与作者裁决闭环', () => {
  test('W5 审校回执协议：非 JSON、未完成 stopReason、缺字段一律拒绝且 Unknown 归一为 review', async () => {
    const { parseReviewReceipt } = await importNew('../../lib/plugin/review-protocol.js');
    for (const bad of [
      '这不是 JSON 回执',
      { stopReason: 'max-tokens', verdict: 'pass', findings: [] },
      { stopReason: 'refusal', verdict: 'pass', findings: [] },
      { verdict: 'pass' },
      { verdict: 'pass', findings: [{ category: 'logic' }] },
    ]) {
      const r = parseReviewReceipt(bad);
      assert.equal(r.ok, false, `非法/未完成回执不得通过：${JSON.stringify(bad)} → ${JSON.stringify(r)}`);
    }
    const unknown = parseReviewReceipt({ verdict: 'Unknown', unknowns: ['无法确认渡口灯号'], findings: [] });
    assert.equal(unknown.ok, true);
    assert.equal(unknown.mappedFromUnknown, true);
    assert.equal(unknown.effectiveVerdict, 'review', 'Unknown 不得视为 pass');
    const good = parseReviewReceipt({ verdict: 'pass', findings: [] });
    assert.equal(good.ok, true);
    assert.equal(good.effectiveVerdict, 'pass');
  });

  test('W5 审校证据 grounding：假引文降 advisory、逐字命中保留 gate、遗漏无位置降参考', async () => {
    const { groundReviewFindings } = await importNew('../../lib/plugin/review-protocol.js');
    const out = groundReviewFindings(DRAFT_BODY, [
      { issue: '编造引文', evidence: '原文中根本不存在的句子XYZ', gate: 'blocking', category: 'consistency' },
      { issue: '逐字命中问题', evidence: '夜雨落在渡口', gate: 'blocking', category: 'consistency' },
      { issue: '遗漏了渡口照明交代', category: 'omission', location: '第2段' },
      { issue: '无位置遗漏', category: 'omission', gate: 'blocking' },
    ], { defaultRuleId: 'INK-TEST-REVIEW', reviewer: 'continuity' });
    assert.equal(out.length, 4);
    assert.equal(out[0].gate, 'advisory');
    assert.equal(out[0].unverifiedEvidence, true, '假引文必须标 unverifiedEvidence');
    assert.equal(out[1].gate, 'blocking');
    assert.equal(out[1].verifiedEvidence, true);
    assert.equal(out[2].gate, 'review_required');
    assert.equal(out[3].gate, 'advisory');
    assert.equal(out[3].unverifiedEvidence, true);
  });

  test('W5 recordCandidateAndReview：缺失/非 JSON/未完成回执均产 INK-REVIEW-FAILED 且不碰生效稿', async () => {
    const { recordCandidateAndReview } = await importNew('../../lib/orchestrator/pipeline.js');
    const cases = [
      { name: '空回执', reviews: [] },
      { name: '非 JSON 文本回执', reviews: [{ role: 'continuity', text: '非 JSON 审校文本' }, passReviews()[1]] },
      { name: '未完成 stopReason 回执', reviews: [{ role: 'continuity', stopReason: 'max-tokens', verdict: 'pass', findings: [] }, passReviews()[1]] },
    ];
    for (const c of cases) {
      const { root, draft } = makePipelineProject();
      const res = await recordCandidateAndReview({ projectRoot: root, chapter: 1, stagingPath: draft, reviews: c.reviews, storyCli: null });
      assert.equal(res.status, 'awaiting_author', `${c.name} 不得放行：${JSON.stringify({ status: res.status, verdict: res.verdict })}`);
      assert.ok(Array.isArray(res.externalFindings) && res.externalFindings.some((f) => f.ruleId === 'INK-REVIEW-FAILED' && f.gate === 'blocking' && f.reviewFailed === true),
        `${c.name} 必须产生 blocking/reviewFailed 的 INK-REVIEW-FAILED：${JSON.stringify(res.externalFindings)}`);
      assert.ok(!fs.existsSync(effectiveChapterPath(root)), `${c.name} 不得写入 chapters/ 生效稿`);
      assert.equal(readState(root).revision, 0, `${c.name} 不得推进账本 revision`);
    }
  });

  test('W5 recordCandidateAndReview：假引文降参考、Unknown 产生 INK-REVIEW-UNKNOWN 且不推进账本', async () => {
    const { recordCandidateAndReview } = await importNew('../../lib/orchestrator/pipeline.js');
    {
      const { root, draft } = makePipelineProject();
      const res = await recordCandidateAndReview({
        projectRoot: root,
        chapter: 1,
        stagingPath: draft,
        storyCli: null,
        reviews: [
          { role: 'continuity', verdict: 'block', findings: [{ issue: '幻觉指摘', evidence: '根本没有写过的句子AAA', gate: 'blocking', category: 'consistency' }] },
          passReviews()[1],
        ],
      });
      assert.equal(res.status, 'awaiting_author');
      assert.ok(res.externalFindings.some((f) => f.unverifiedEvidence === true && f.gate === 'advisory'),
        `假引文 finding 应降级为 advisory 参考：${JSON.stringify(res.externalFindings)}`);
      assert.ok(!fs.existsSync(effectiveChapterPath(root)));
      assert.equal(readState(root).revision, 0);
    }
    {
      const { root, draft } = makePipelineProject();
      const res = await recordCandidateAndReview({
        projectRoot: root,
        chapter: 1,
        stagingPath: draft,
        storyCli: null,
        reviews: [
          { role: 'continuity', verdict: 'Unknown', unknowns: ['无法确认'], findings: [] },
          passReviews()[1],
        ],
      });
      assert.equal(res.status, 'awaiting_author');
      assert.ok(res.externalFindings.some((f) => f.ruleId === 'INK-REVIEW-UNKNOWN'),
        `Unknown 审校结论必须显式标 INK-REVIEW-UNKNOWN：${JSON.stringify(res.externalFindings.map((f) => f.ruleId))}`);
      assert.equal(readState(root).revision, 0);
    }
  });

  test('W5 prepareChapterRun：超 token 预算 strict 默认阻断并落盘任务包，allowOverBudget 才放行', async () => {
    const { prepareChapterRun } = await importNew('../../lib/orchestrator/pipeline.js');
    const { root } = makePipelineProject();
    const deps = {
      packTaskPackage: async () => ({
        text: '超预算合成任务包正文',
        tokens: 20000,
        budget: 12000,
        withinBudget: false,
        omissions: ['背景设定省略'],
      }),
      evaluateOutlineContract: async () => ({ ran: true, findings: [] }),
      checkStructureGate: async () => ({ ran: true, findings: [] }),
    };
    const blocked = await prepareChapterRun({
      projectRoot: root,
      chapter: 1,
      storyCli: null,
      config: { ...loadConfig(root, {}), strict: true, outlineContractStrict: false },
      deps,
    });
    assert.equal(blocked.status, 'budget_exceeded');
    assert.equal(blocked.ok, false);
    assert.ok(blocked.taskPackagePath && fs.existsSync(blocked.taskPackagePath), '超预算任务包仍须写盘供作者审阅');
    assert.equal(fs.readFileSync(blocked.taskPackagePath, 'utf8'), '超预算合成任务包正文');

    const allowed = await prepareChapterRun({
      projectRoot: root,
      chapter: 1,
      storyCli: null,
      allowOverBudget: true,
      config: { ...loadConfig(root, {}), strict: true, outlineContractStrict: false },
      deps,
    });
    assert.equal(allowed.status, 'drafting');
    assert.equal(allowed.ok, true);
    assert.ok(Array.isArray(allowed.warnings) && allowed.warnings.length >= 1, '超预算放行必须给出显式 warning');
  });

  test('W5 prepareChapterRun：outlineContractStrict=true 时预检脚本未运行按 INK-OUTLINE-PRECHECK 阻断', async () => {
    const { prepareChapterRun } = await importNew('../../lib/orchestrator/pipeline.js');
    const { root } = makePipelineProject();
    const res = await prepareChapterRun({
      projectRoot: root,
      chapter: 1,
      storyCli: null,
      config: { ...loadConfig(root, {}), outlineContractStrict: true },
      deps: {
        evaluateOutlineContract: async () => ({ ran: false, findings: [] }),
      },
    });
    assert.equal(res.status, 'blocked');
    assert.equal(res.ok, false);
    assert.ok(Array.isArray(res.findings) && res.findings.some((f) => f.ruleId === 'INK-OUTLINE-PRECHECK' && f.gate === 'blocking'),
      `预检未运行须产出 blocking INK-OUTLINE-PRECHECK：${JSON.stringify(res.findings)}`);
  });

  test('W5 runChapterLoop：无作者 ack 时即便 onDecision 返回 accept 也绝不提交生效稿', async () => {
    const { root, draft } = makePipelineProject();
    let decisionCalls = 0;
    const res = await runChapterLoop({
      projectRoot: root,
      chapter: 1,
      stagingPath: draft,
      storyCli: null,
      reviews: passReviews(),
      onDecision: async () => {
        decisionCalls += 1;
        return { accept: true, approved: true };
      },
    });
    assert.equal(decisionCalls, 1, '存在未放行 review_required 项时应触发裁决回调');
    assert.equal(res.status, 'awaiting_author', `无作者 ack 不得提交（onDecision accept 无效）：${JSON.stringify({ status: res.status, ok: res.ok })}`);
    assert.equal(res.ok, false);
    assert.ok(!fs.existsSync(effectiveChapterPath(root)), '未获作者 ack 时 chapters/chapter-01.md 不得生成');
    assert.equal(readState(root).revision, 0, '未获作者 ack 时账本 revision 必须保持 0');
  });

  test('W5 runChapterLoop：作者 ack 恢复后提交成功、推进 revision 且未裁决记忆提案不自动入库', async () => {
    const { root, draft } = makePipelineProject();
    const first = await runChapterLoop({
      projectRoot: root,
      chapter: 1,
      stagingPath: draft,
      storyCli: null,
      reviews: passReviews(),
    });
    assert.equal(first.status, 'awaiting_author');
    assert.ok(first.candidateSha256, '待裁决结果必须携带 candidateSha256');

    const ctxObj = makeCtx();
    const memPropose = toolByName(ctxObj.tools, 'inkwell_memory_propose');
    const assertion = '渡口钟楼在雨夜会亮起三盏灯。';
    const prop = await memPropose.execute({
      projectRoot: root,
      chapter: 1,
      roleId: 'inkwell-writer',
      record: {
        scope: { level: 'global', value: null },
        kind: 'world_fact',
        assertion,
        source: { kind: 'explicit_user', ref: '作者合成陈述', confidence: 'high' },
      },
    });
    assert.equal(prop.status, 'proposed');
    assert.ok(!listRecords(root).some((r) => r.assertion === assertion), '提案提交前不得进入正式记忆库');

    await ackAllUnackedForChapter(root, first);
    const committed = await runChapterLoop({
      projectRoot: root,
      runId: first.runId,
      storyCli: null,
    });
    assert.equal(committed.status, 'committed', `作者知情放行后应可提交：${JSON.stringify({ status: committed.status, findings: (committed.findings || []).filter((f) => !f.acked && (f.gate === 'blocking' || f.gate === 'review_required')).map((f) => f.ruleId) })}`);
    assert.equal(committed.ok, true);
    assert.equal(readState(root).revision, 1, '提交成功后账本 revision 应从 0 推进到 1');
    const effFile = effectiveChapterPath(root);
    assert.ok(fs.existsSync(effFile), '提交后唯一生效稿 chapters/chapter-01.md 必须存在');
    assert.ok(fs.readFileSync(effFile, 'utf8').includes(DRAFT_BODY), '生效稿正文须保留候选稿正文');
    assert.ok(!listRecords(root).some((r) => r.assertion === assertion), '未获作者显式裁决的记忆提案不得随章节提交自动入库');
    const { listMemoryProposals, decideMemoryProposal } = await importNew('../../lib/memory/proposals.js');
    const pending = listMemoryProposals(root).find((p) => p.record && p.record.assertion === assertion);
    assert.ok(pending && pending.status === 'pending' && pending.proposalSha256, '提案应留在受保护收件箱等待作者裁决');
    const decided = decideMemoryProposal(root, { proposalId: pending.proposalId, decision: 'approve', reason: '作者核对来源后批准' });
    assert.equal(decided.status, 'approved');
    assert.ok(listRecords(root).some((r) => r.assertion === assertion), '作者显式批准后记忆提案才写入正式库');
  });

  test('W5 命令链闭环：review→未放行 commit 拒绝→无 reason ack 拒绝→作者 ack→commit 成功', async () => {
    const { root, draft } = makePipelineProject();
    const { commands } = makeCtx();
    const call = (name, rawInput) => commandByName(commands, name).handler({ rawInput, cwd: root, projectRoot: root });

    const rev = await call('inkwell-review', `--file "${draft}" --chapter 1`);
    assert.equal(rev.kind, 'success', `review 命令应成功进入候选区：${rev.text}`);
    const m = /cand-[a-z0-9-]+/.exec(String(rev.text));
    assert.ok(m, `review 输出须包含候选编号 cand-*：${rev.text.slice(0, 200)}`);
    const cid = m[0];

    const earlyCommit = await call('inkwell-commit', `--candidate ${cid}`);
    assert.equal(earlyCommit.kind, 'error', `未获放行时 commit 必须失败：${earlyCommit.text}`);
    assert.ok(!fs.existsSync(effectiveChapterPath(root)), '未放行 commit 失败不得产生生效稿');

    const noReason = await call('inkwell-ack', `--candidate ${cid} --all`);
    assert.equal(noReason.kind, 'error');
    assert.ok(String(noReason.text).includes('必须提供放行理由'), `无 --reason 须明确提示：${noReason.text}`);

    const acked = await call('inkwell-ack', `--candidate ${cid} --all --reason "作者确认放行合成测试项"`);
    assert.equal(acked.kind, 'success', `带 --reason 的作者 ack 应成功：${acked.text}`);

    const done = await call('inkwell-commit', `--candidate ${cid}`);
    assert.equal(done.kind, 'success', `放行后 commit 应成功：${done.text}`);
    assert.ok(String(done.text).includes('committed'));
    assert.equal(readState(root).revision, 1);
    assert.ok(fs.existsSync(effectiveChapterPath(root)));
  });

  test('W5 inkwell_decision_record 只记 by=model 提案且不写作者放行凭据', async () => {
    const { loadAcksStrict } = await importNew('../../lib/core/ack-store.js');
    const root = makeProject('w5-decision-');
    const { tools } = makeCtx();
    const dec = toolByName(tools, 'inkwell_decision_record');
    const before = loadAcksStrict(root).length;
    const out = await dec.execute({
      projectRoot: root,
      decisionId: 'w5-self-approve-attempt',
      accept: true,
      reason: '模型试图自行放行阻断项',
    }, { agent: { session: 'sess-model-dec' }, name: 'inkwell_decision_record' });
    assert.equal(out.ackWritten, false);
    assert.equal(out.by, 'model');
    assert.equal(loadAcksStrict(root).length, before, '模型 decision_record 后 acks 凭据条数不得增加');
    const auditDir = path.join(root, '墨井', 'audit');
    const auditFiles = fs.readdirSync(auditDir).filter((n) => n.includes('decision'));
    assert.ok(auditFiles.length >= 1, '模型提案应写入 decisions 审计文件');
    const auditText = auditFiles.map((n) => fs.readFileSync(path.join(auditDir, n), 'utf8')).join('\n');
    assert.ok(auditText.includes('"by":"model"') || auditText.includes('"by": "model"'), '审计记录必须标 by=model');
  });

  test('W5 14 个斜杠命令独立 handler 返回非空且去重，工具/命令注册表与角色白名单一致', async () => {
    const { ROLE_TOOL_ALLOWLIST } = await importNew('../../lib/core/role-policy.js');
    assert.ok(Array.isArray(entryNs.MODEL_TOOLS), 'index.js 必须导出 MODEL_TOOLS 数组');
    assert.equal(entryNs.MODEL_TOOLS.length, 13, `模型工具应为 13 个，实测 ${entryNs.MODEL_TOOLS.length}`);
    assert.ok(Array.isArray(entryNs.COMMANDS), 'index.js 必须导出 COMMANDS 数组');
    assert.equal(entryNs.COMMANDS.length, 14, `斜杠命令应为 14 个，实测 ${entryNs.COMMANDS.length}`);
    assert.equal(entryNs.MODEL_TOOLS.includes('inkwell_memory_propose'), true, '应包含 memory_propose 工具');
    assert.ok(!entryNs.MODEL_TOOLS.includes('inkwell_memory_write'), '不应再有模型直接写正式库 memory_write');

    const allowedUnion = new Set();
    for (const list of Object.values(ROLE_TOOL_ALLOWLIST)) {
      for (const t of list) allowedUnion.add(t);
    }
    assert.deepEqual([...allowedUnion].sort(), [...entryNs.MODEL_TOOLS].sort(), '各角色工具白名单并集必须与 MODEL_TOOLS 完全一致');

    const { commands } = makeCtx();
    assert.equal(commands.length, 14, `apply 实际注册命令应为 14 个，实测 ${commands.length}`);
    const initRoot = path.join(tempDir('w5-init-root-'), 'newbook');
    const cases = [
      ['inkwell', ''],
      ['inkwell-doctor', ''],
      ['inkwell-structure', ''],
      ['inkwell-init', `--dir "${initRoot}" --title "合成新书"`],
      ['inkwell-write', '1'],
      ['inkwell-ledger', ''],
      ['inkwell-clues', ''],
      ['inkwell-memory', '钟楼'],
      ['inkwell-resume', ''],
    ];
    const { root } = makePipelineProject();
    const texts = [];
    for (const [name, raw] of cases) {
      const out = await commandByName(commands, name).handler({ rawInput: raw, cwd: root, projectRoot: root });
      assert.ok(out && typeof out.text === 'string' && out.text.trim().length > 0, `${name} 必须返回非空 text：${JSON.stringify(out).slice(0, 160)}`);
      texts.push(out.text);
    }
    const extra = ['inkwell-review', 'inkwell-ack', 'inkwell-commit'];
    for (const name of extra) assert.ok(typeof commandByName(commands, name).handler === 'function', `${name} handler 须独立存在`);
    assert.ok(texts.includes('墨井') || texts.some((t) => t.includes('墨井')), '命令输出应带墨井标识');
    assert.ok(texts.some((t) => t.includes('墨井账本')), `inkwell-ledger 应返回账本信息：${texts[5].slice(0, 80)}`);
    assert.ok(texts.some((t) => t.includes('体检')), 'inkwell-doctor 应返回体检信息');
    assert.ok(new Set(texts).size === texts.length, `不同命令业务返回文本不应雷同（去重数 ${new Set(texts).size}/${texts.length}）`);
  });

  test('W5 inkwell_submit_outline 权限隔离与作者批准提案后不可变旧字节快照', async () => {
    const root = makeProject('w5-outline-');
    const writerCtx = makeCtx('inkwell-writer');
    const writerTool = toolByName(writerCtx.tools, 'inkwell_submit_outline');
    await assert.rejects(
      () => writerTool.execute({ projectRoot: root, chapter: 3, content: '---\ntitle: 越权\n---\n\n- 写手越权\n' }, {
        agent: { session: 'sess-w-outline' },
        name: 'inkwell_submit_outline',
      }),
      (e) => Boolean(e && e.code === 'TOOL_ACCESS_DENIED'),
    );

    const archCtx = makeCtx('inkwell-architect');
    const tool = toolByName(archCtx.tools, 'inkwell_submit_outline');
    const exec = { agent: { session: 'sess-a-outline' }, name: 'inkwell_submit_outline' };
    const content1 = '---\ntitle: 第3章 初版细纲\n---\n\n- 沈舟第一次试船\n';
    const content2 = '---\ntitle: 第3章 修订细纲\n---\n\n- 沈舟在雨夜第二次试船并返航\n';
    const target = path.join(root, '大纲', '细纲_第003章.md');
    const r1 = await tool.execute({ projectRoot: root, chapter: 3, content: content1 }, exec);
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 'proposed', '模型提交细纲只产提案，不直接覆盖真相源');
    assert.equal(fs.existsSync(target), false, '批准前目标细纲文件不得存在');
    const ps = await importNew('../../lib/core/proposal-service.js');
    const applied1 = ps.applyProposal(root, r1.proposalId, { reason: '作者核对初版细纲后批准' });
    assert.equal(applied1.status, 'approved');
    assert.equal(fs.readFileSync(target, 'utf8'), content1);

    const r2 = await tool.execute({ projectRoot: root, chapter: 3, content: content2 }, exec);
    assert.equal(r2.ok, true);
    assert.equal(r2.status, 'proposed');
    assert.equal(fs.readFileSync(target, 'utf8'), content1, '修订提案批准前不得改动生效细纲');
    const applied2 = ps.applyProposal(root, r2.proposalId, { reason: '作者核对修订细纲后批准' });
    assert.ok(applied2.snapshots.length > 0 && fs.existsSync(applied2.snapshots[0].file), '覆盖细纲必须产生存在的不可变快照');
    assert.equal(fs.readFileSync(applied2.snapshots[0].file, 'utf8'), content1, '快照必须逐字节等于第一次写入的旧内容');
    assert.equal(fs.readFileSync(target, 'utf8'), content2, '目标细纲应更新为新内容');
    fs.writeFileSync(target, '外部手改\n', 'utf8');
    assert.throws(() => ps.applyProposal(root, r1.proposalId, { reason: '重复批准' }), /已有裁决/);
  });

  test('W5 模型工具自鉴权：未知角色伪造 roleId 提案记忆与 writer 调 chapter_commit 均拒绝', async () => {
    const root = makeProject('w5-authz-');
    const unknownCtx = makeCtx('inkwell-unknown-preset');
    const memPropose = toolByName(unknownCtx.tools, 'inkwell_memory_propose');
    await assert.rejects(
      () => memPropose.execute({
        projectRoot: root,
        roleId: 'inkwell-chief',
        record: {
          scope: { level: 'global', value: null },
          kind: 'world_fact',
          assertion: '未知角色试图伪造主编身份写入的记忆。',
          source: { kind: 'explicit_user', ref: '伪造来源', confidence: 'high' },
        },
      }, { agent: { session: 'sess-unknown-mem' }, name: 'inkwell_memory_propose' }),
      (e) => Boolean(e && e.code === 'TOOL_ACCESS_DENIED'),
    );
    assert.ok(!listRecords(root).some((r) => String(r.assertion || '').includes('伪造主编身份')));

    const writerCtx = makeCtx('inkwell-writer');
    const commitTool = toolByName(writerCtx.tools, 'inkwell_chapter_commit');
    await assert.rejects(
      () => commitTool.execute({ projectRoot: root, chapter: 1 }, { agent: { session: 'sess-w-commit' }, name: 'inkwell_chapter_commit' }),
      (e) => Boolean(e && e.code === 'TOOL_ACCESS_DENIED'),
    );
  });

  test('W5 所有工具 output.schema 为 object 且 render 同时兼容单参与双参签名', () => {
    const { tools } = makeCtx();
    assert.equal(tools.length, 13);
    for (const t of tools) {
      assert.ok(t.output && t.output.schema && t.output.schema.type === 'object', `${t.name} output.schema.type 须为 object`);
      assert.equal(typeof t.output.render, 'function', `${t.name} 必须有 output.render`);
      const oneArg = t.output.render({ ok: true, text: '单参样例文本' });
      const twoArg = t.output.render({ chapter: 1 }, { ok: true, text: '双参样例文本' });
      for (const out of [oneArg, twoArg]) {
        assert.ok(Array.isArray(out) && out.length >= 1 && out[0].type === 'text' && String(out[0].text || '').length > 0,
          `${t.name} render 须返回非空 text 内容块数组`);
      }
      assert.ok(oneArg[0].text.includes('单参样例文本'), `${t.name} render(value) 须渲染 value.text`);
      assert.ok(twoArg[0].text.includes('双参样例文本'), `${t.name} render(args, value) 须取第二参 value.text`);
    }
  });
});
