import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject } from '../helpers.mjs';
import { apply } from '../../index.js';
import { runUiBridge } from '../../lib/ui/bridge.js';
import { presentationMetaForTool, readInkwellToolMeta } from '../../lib/ui/tool-meta.js';
import { listRecords } from '../../lib/memory/store.js';
import { loadConfig } from '../../lib/core/config.js';
import { buildDelta } from '../../lib/orchestrator/pipeline.js';

function makeCtx() {
  const tools = [];
  const commands = [];
  const sections = [];
  const hooks = {};
  const guards = [];
  return {
    tools: { register: (t) => tools.push(t), guard: (fn) => guards.push(fn) },
    commands: { register: (c) => commands.push(c) },
    systemPrompt: { section: (s) => sections.push(s) },
    on: (event, fn) => { hooks[event] = fn; },
    agentPresets: { presetForSession: (s) => (s && s.header && s.header.agentPreset) || null },
    _captured: { tools, commands, sections, hooks, guards },
  };
}

function fakeInvocation(root, role = 'inkwell-writer') {
  const session = { id: 'sess-ui-test', header: { cwd: root, agentPreset: role } };
  return { agent: { session }, session, cwd: root };
}

function makeEnv(root, ctx, extras = {}) {
  const runtime = { pluginConfig: {}, storyCliCache: new Map(), sessionBindings: new Map() };
  const invocation = extras.invocation || fakeInvocation(root);
  return {
    root,
    invocation,
    ctx,
    runtime,
    getStoryCli: async () => null,
    callCommand: async () => ({ kind: 'success', text: 'ok', data: {} }),
    ...extras,
  };
}

describe('墨井工作台后端桥接与工具摘要', () => {
  test('apply 注册 14 条命令（含 /inkwell-cancel 与 /inkwell-runs）；/inkwell --ui 模式返回真实上下文 JSON 且不进入模型工具列表', async () => {
    const root = makeProject();
    const ctx = makeCtx();
    apply(ctx, {});
    assert.equal(ctx._captured.commands.length, 14, '命令数应与 COMMANDS 14 条一致');
    const names = ctx._captured.commands.map((c) => c.name);
    assert.ok(names.includes('inkwell-cancel') && names.includes('inkwell-runs'), '应注册取消派单与运行态命令');
    assert.ok(!ctx._captured.tools.some((t) => t.name === 'inkwell_ui'), 'UI 桥接不得进入模型工具');
    const inkwell = ctx._captured.commands.find((c) => c.name === 'inkwell');
    const res = await inkwell.handler({
      ...fakeInvocation(root),
      rawInput: `--ui ${JSON.stringify({ op: 'context' })}`,
    });
    assert.equal(res.kind, 'success');
    const parsed = JSON.parse(res.text);
    assert.equal(parsed.ok, true);
    assert.equal(path.resolve(parsed.data.projectRoot), path.resolve(root));
    assert.equal(parsed.data.storyOk, true);
    assert.equal(parsed.data.roleId, 'inkwell-writer');
    // /inkwell 原有总览仍正常
    const normal = await inkwell.handler({ ...fakeInvocation(root), rawInput: '' });
    assert.equal(normal.kind, 'success');
    assert.ok(String(normal.text).includes('墨井总览'));
  });

  test('doctor / overview / structure / roles / ledger / clues / files.list 返回真实数据', async () => {
    const root = makeProject();
    fs.mkdirSync(path.join(root, '大纲'), { recursive: true });
    fs.writeFileSync(path.join(root, '大纲', '细纲_第001章.md'), '---\nchapter: 1\nhero_journey:\n  stage: 1\n---\n\n# 细纲\n', 'utf8');
    fs.writeFileSync(path.join(root, '.inkwell', 'staging', 'draft-01.md'), '草稿内容\n', 'utf8');
    const ctx = makeCtx();
    apply(ctx, {});
    const env = makeEnv(root, ctx);
    const overview = await runUiBridge({ op: 'overview' }, env);
    assert.equal(overview.ok, true);
    assert.equal(overview.data.title, '测试书');
    assert.ok(Array.isArray(overview.data.chapters));
    const doctor = await runUiBridge({ op: 'doctor' }, env);
    assert.equal(doctor.ok, true);
    assert.equal(typeof doctor.data.report.healthy, 'boolean');
    assert.equal(typeof doctor.data.text, 'string');
    const structure = await runUiBridge({ op: 'structure' }, env);
    assert.equal(structure.ok, true);
    assert.equal(structure.data.heroStages.length, 12);
    assert.ok(structure.data.report.exists === true);
    const roles = await runUiBridge({ op: 'roles' }, env);
    assert.equal(roles.ok, true);
    assert.equal(roles.data.roleIds.length, 8);
    const writer = roles.data.roles.find((r) => r.id === 'inkwell-writer');
    assert.ok(writer.allowedTools.includes('inkwell_submit_chapter'));
    assert.ok(writer.allowedTools.includes('read'));
    assert.ok(!writer.allowedTools.includes('pwsh'));
    assert.equal(roles.data.roles.find((r) => r.id === 'inkwell-chief').delegation.length, 7);
    const ledger = await runUiBridge({ op: 'ledger' }, env);
    assert.equal(ledger.ok, true);
    assert.equal(ledger.data.state.revision, 0);
    const clues = await runUiBridge({ op: 'clues', chapter: 1 }, env);
    assert.equal(clues.ok, true);
    assert.equal(clues.data.chapter, 1);
    const files = await runUiBridge({ op: 'files.list', dir: '.inkwell/staging' }, env);
    assert.equal(files.ok, true);
    const draft = files.data.entries.find((e) => e.name === 'draft-01.md');
    assert.ok(draft && draft.mtimeMs > 0 && draft.relativePath === '.inkwell/staging/draft-01.md');
    const denied = await runUiBridge({ op: 'files.list', dir: '墨井/memory' }, env);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'PATH_DENIED');
    const escape = await runUiBridge({ op: 'files.list', dir: '../outside' }, env);
    assert.equal(escape.ok, false);
  });

  test('state.json 损坏时 ledger/context 报告 corrupt 而不是抛错归零', async () => {
    const root = makeProject();
    const ledgerDir = path.join(root, '墨井', 'ledger', 'mirror');
    fs.mkdirSync(ledgerDir, { recursive: true });
    fs.writeFileSync(path.join(ledgerDir, 'state.json'), '{ 坏 json', 'utf8');
    const ctx = makeCtx();
    const env = makeEnv(root, ctx);
    const ledger = await runUiBridge({ op: 'ledger' }, env);
    assert.equal(ledger.ok, true);
    assert.equal(ledger.data.state.corrupt, true);
    const ctxRes = await runUiBridge({ op: 'context' }, env);
    assert.equal(ctxRes.data.ledger.corrupt, true);
    assert.equal(ctxRes.data.ledger.revision, null);
  });

  test('配置 CAS：config.save 使用 expectedSha256，外部修改后冲突且不覆盖', async () => {
    const root = makeProject();
    const cfgFile = path.join(root, '墨井', 'config.json');
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    fs.writeFileSync(cfgFile, '{"strict":true}\n', 'utf8');
    const ctx = makeCtx();
    const env = makeEnv(root, ctx);
    const got = await runUiBridge({ op: 'config.get' }, env);
    assert.equal(got.ok, true);
    assert.match(got.data.sha256, /^[0-9a-f]{64}$/);
    assert.equal(got.data.profile, 'loose');
    const saved = await runUiBridge({
      op: 'config.save',
      expectedSha256: got.data.sha256,
      patch: { strict: false, maxParallel: 3, taskPackBudgetTokens: 9000 },
    }, env);
    assert.equal(saved.ok, true, JSON.stringify(saved.error || {}));
    assert.notEqual(saved.data.sha256, got.data.sha256);
    assert.equal(saved.data.effective.strict, false);
    assert.equal(saved.data.effective.maxParallel, 3);
    assert.equal(saved.data.effective.taskPackBudgetTokens, 9000);
    // 外部修改后，用旧 sha 保存必须 CONFIG_CONFLICT 且不覆盖
    fs.writeFileSync(cfgFile, '{"strict":false,"maxParallel":5}\n', 'utf8');
    const before = fs.readFileSync(cfgFile, 'utf8');
    const conflict = await runUiBridge({
      op: 'config.save',
      expectedSha256: saved.data.sha256,
      patch: { maxParallel: 2 },
    }, env);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error.code, 'CONFIG_CONFLICT');
    assert.equal(fs.readFileSync(cfgFile, 'utf8'), before);
    // 不允许触碰路径/安全边界字段
    const denied = await runUiBridge({ op: 'config.save', expectedSha256: got.data.sha256, patch: { proseDir: 'hacked' } }, env);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'UI_REQUEST_INVALID');
  });

  test('记忆提案：批准走 extractMemory 写入并审计；重复裁决拒绝；驳回不写记忆；已裁决提案不进入 buildDelta 抽取', async () => {
    const root = makeProject();
    const propDir = path.join(root, '.inkwell', 'work', 'writer', 'memory-proposals');
    fs.mkdirSync(propDir, { recursive: true });
    const mkRecord = (id, assertion) => ({
      id,
      scope: { level: 'global' },
      kind: 'world_fact',
      assertion,
      source: { kind: 'explicit_user', ref: 'test-fixture', confidence: 'high' },
      status: 'active',
      valid_from: '2026-12-30',
    });
    const writeProposal = (record, chapter = 2) => {
      fs.writeFileSync(path.join(propDir, `${record.id}.json`), JSON.stringify({
        kind: 'memory-proposal', by: 'model', roleId: 'writer', chapter,
        record, createdAt: '2026-12-30T00:00:00.000Z',
      }, null, 2), 'utf8');
    };
    const aId = 'mem-20261230-aaaa';
    const bId = 'mem-20261230-bbbb';
    const cId = 'mem-20261230-cccc';
    writeProposal(mkRecord(aId, '作者批准的世界事实'));
    writeProposal(mkRecord(bId, '作者驳回的世界事实'));
    writeProposal(mkRecord(cId, '尚未裁决的世界事实'));
    const ctx = makeCtx();
    const env = makeEnv(root, ctx);
    const list = await runUiBridge({ op: 'memory.proposals' }, env);
    assert.equal(list.ok, true);
    assert.equal(list.data.pending, 3);
    const byRecord = (id) => list.data.items.find((p) => p.record && p.record.id === id);
    const aProp = byRecord(aId);
    const bProp = byRecord(bId);
    assert.ok(aProp && aProp.proposalSha256 && byRecord(cId), '历史 pending 提案应迁入收件箱并带 proposalSha256');
    const approve = await runUiBridge({ op: 'memory.decide', proposalId: aProp.proposalId, decision: 'approve', reason: '核对来源通过' }, env);
    assert.equal(approve.ok, true, JSON.stringify(approve.error || {}));
    assert.equal(approve.data.status, 'approved');
    assert.ok(approve.data.memory.written.includes(aId));
    assert.ok(listRecords(root).some((r) => r.id === aId));
    const again = await runUiBridge({ op: 'memory.decide', proposalId: aProp.proposalId, decision: 'approve', reason: '重复' }, env);
    assert.equal(again.ok, false);
    assert.equal(again.error.code, 'MEMORY_PROPOSAL_DECIDED');
    const reject = await runUiBridge({ op: 'memory.decide', proposalId: bProp.proposalId, decision: 'reject', reason: '与设定矛盾' }, env);
    assert.equal(reject.ok, true);
    assert.equal(reject.data.status, 'rejected');
    assert.ok(!listRecords(root).some((r) => r.id === bId));
    const log = fs.readFileSync(path.join(root, '墨井', 'audit', 'decisions.log'), 'utf8');
    assert.ok(log.includes('memory-proposal-decision') && log.includes('"by":"author"') && log.includes('"channel":"slash"'));
    const acksPath = path.join(root, '墨井', 'audit', 'acks.json');
    assert.equal(fs.existsSync(acksPath) && fs.readFileSync(acksPath, 'utf8').includes('memory-proposal'), false);
    const delta = buildDelta(root, 2, { resultSummary: '章节摘要', config: loadConfig(root, {}) });
    assert.equal(delta.extract, undefined, 'buildDelta 绝不自动收集未裁决记忆提案');
    assert.ok(!listRecords(root).some((r) => r.id === cId), '未裁决提案不得进入正式记忆库');
  });

  test('pack / gate 返回真实估算与门禁结构；ack / commit 桥接映射到既有命令 handler 数据', async () => {
    const root = makeProject();
    fs.mkdirSync(path.join(root, '大纲'), { recursive: true });
    fs.writeFileSync(path.join(root, '大纲', '细纲_第001章.md'), '---\nchapter: 1\nhero_journey:\n  stage: 1\n---\n\n# 细纲\n', 'utf8');
    fs.writeFileSync(path.join(root, '.inkwell', 'staging', 'draft-01.md'), '---\ntitle: 第一章\n---\n\n正文内容测试。\n', 'utf8');
    const ctx = makeCtx();
    apply(ctx, {});
    const env = makeEnv(root, ctx);
    const pack = await runUiBridge({ op: 'pack', chapter: 1, budgetTokens: 2000 }, env);
    assert.equal(pack.ok, true);
    assert.equal(pack.data.chapter, 1);
    assert.equal(typeof pack.data.tokens, 'number');
    assert.equal(pack.data.budget, 2000);
    const gate = await runUiBridge({ op: 'gate', chapter: 1, stagingPath: '.inkwell/staging/draft-01.md' }, env);
    assert.equal(gate.ok, true);
    assert.ok(['pass', 'review', 'block', 'unavailable'].includes(gate.data.verdict));
    assert.ok(gate.data.stepDefinitions.length >= 10);
    assert.equal(typeof gate.data.stepStatuses, 'object');
    const calls = [];
    env.callCommand = async (name, parsed, inv, r) => {
      calls.push({ name, parsed });
      if (name === 'inkwell-ack') return { kind: 'success', text: 'ack ok', data: { issued: [{ ruleId: 'INK-DEMO', expiresAt: '2027-01-01T00:00:00.000Z' }] } };
      return { kind: 'success', text: 'commit ok', data: { ok: true, status: 'committed', revision: 4, chapter: 1, candidateId: 'cand-01-demo' } };
    };
    const ack = await runUiBridge({ op: 'ack', candidateId: 'cand-01-demo', reason: '作者核对', all: true }, env);
    assert.equal(ack.ok, true);
    assert.equal(ack.data.issued[0].ruleId, 'INK-DEMO');
    assert.equal(calls[0].name, 'inkwell-ack');
    assert.equal(calls[0].parsed.candidate, 'cand-01-demo');
    assert.equal(calls[0].parsed.reason, '作者核对');
    assert.equal(calls[0].parsed.all, true);
    const commit = await runUiBridge({ op: 'commit', candidateId: 'cand-01-demo', expectedRevision: 3 }, env);
    assert.equal(commit.ok, true);
    assert.equal(commit.data.revision, 4);
    assert.equal(calls[1].name, 'inkwell-commit');
    assert.equal(calls[1].parsed.candidate, 'cand-01-demo');
    assert.equal(calls[1].parsed.expectedRevision, 3);
  });

  test('工具 presentationMeta 摘要不泄漏正文/长文本，已注册工具输出声明带 presentationMeta', () => {
    const doctor = presentationMetaForTool('inkwell_doctor', {}, {
      report: { healthy: true, isStoryProject: true, config: { profileLabel: '标准' }, ledger: { revision: 2 }, warnings: ['w1'] },
      text: '很长的报告正文',
    });
    assert.equal(doctor.tool, 'inkwell_doctor');
    assert.equal(doctor.healthy, true);
    assert.equal(doctor.revision, 2);
    assert.ok(!JSON.stringify(doctor).includes('很长的报告正文'));
    const gate = presentationMetaForTool('inkwell_gate_check', {}, {
      verdict: 'review', findings: [{ gate: 'blocking', acked: false }, { gate: 'review_required' }, { gate: 'review_required', acked: true }],
    });
    assert.equal(gate.findings.total, 3);
    assert.equal(gate.findings.blocking, 1);
    assert.equal(gate.findings.acked, 1);
    assert.equal(readInkwellToolMeta({ v: 1, tool: 'x' }).tool, 'x');
    assert.equal(readInkwellToolMeta({ v: 2, tool: 'x' }), null);
    assert.equal(readInkwellToolMeta(null), null);
    const ctx = makeCtx();
    apply(ctx, {});
    const tool = ctx._captured.tools.find((t) => t.name === 'inkwell_doctor');
    assert.ok(tool && tool.output && typeof tool.output.presentationMeta === 'function', '工具 output 必须带 presentationMeta');
    const meta = tool.output.presentationMeta({}, { report: { healthy: false, warnings: [] }, text: 'x' });
    assert.equal(meta.tool, 'inkwell_doctor');
    assert.equal(meta.healthy, false);
  });
});
