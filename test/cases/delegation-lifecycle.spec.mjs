import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, tempDir } from '../helpers.mjs';
import * as entry from '../../index.js';
import { DelegationCoordinator, DelegationTracker, listDelegationRuns } from '../../lib/orchestrator/delegate.js';
import { collectSkillRoots } from '../../lib/core/project-context.js';
import { newRecordId, writeRecord } from '../../lib/memory/store.js';

function makeLifecycle(root, pluginConfig = {}) {
  const session = { id: 'sess-lifecycle-chief', header: { cwd: root, agentPreset: 'inkwell-chief' } };
  const tools = [];
  const guards = [];
  const hooks = new Map();
  const subagentCalls = [];
  const ctx = {
    tools: { register: (t) => tools.push(t), guard: (fn) => guards.push(fn) },
    commands: { register() {} },
    systemPrompt: { section() {} },
    on(ev, fn) { if (!hooks.has(ev)) hooks.set(ev, []); hooks.get(ev).push(fn); },
    agentPresets: { presetForSession: () => 'inkwell-chief' },
    workingDirectory: { get: () => root },
    subagents: { interruptByUser: (id) => { subagentCalls.push(id); return true; } },
  };
  const runtime = entry.apply(ctx, pluginConfig);
  const call = async (event, ...args) => {
    const list = hooks.get(event) || [];
    for (const fn of list) return await fn(...args);
    return null;
  };
  return { ctx, runtime, tools, guards, hooks, call, session, subagentCalls };
}

function writerExec(root, session, callId, prompt = '请写第 1 章正文（依据大纲）') {
  return {
    callId,
    name: 'inkwell_writer',
    agent: { session },
    arguments: { prompt },
  };
}

function auditText(root) {
  const dir = path.join(root, '墨井', 'audit');
  let text = '';
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('decisions')) text += fs.readFileSync(path.join(dir, name), 'utf8') + '\n';
    }
  } catch { /* 无审计目录 */ }
  return text;
}

const WRITER_RECEIPT = {
  summary: '完成第 1 章草稿，核心冲突落在渡口夜雨。',
  files: ['.inkwell/staging/chapter-001.md'],
  sections: {
    '实际读取的参考章节（未读取写「未读取」）': '未读取',
    '核心要点': '沈舟夜访渡口，决定留下。',
    '待作者裁决项（无则写「无」）': '无',
  },
  pending_decisions: [],
  findings: [],
};

describe('派单租约生命周期与注入（delegation-lifecycle）', () => {
  test('D5 post-execute 必须调用并透传 next 决策；next 抛错时原样抛出且失败释放租约', async () => {
    const root = makeProject('inkwell-deleg-post-');
    const { runtime, call, session } = makeLifecycle(root);
    const exec = writerExec(root, session, 'call-post-1');
    const decision = { kind: 'deny', reason: '合成拒绝' };
    let nextCalled = 0;
    const got = await call('tools/post-execute', exec, { isError: false }, async () => { nextCalled += 1; return decision; });
    assert.equal(nextCalled, 1, 'post-execute 必须先 await next()');
    assert.strictEqual(got, decision, '必须原样透传下游决策对象');
    assert.equal(runtime.delegation.list(root).length, 0);

    const exec2 = writerExec(root, session, 'call-post-2');
    await call('tools/pre-execute', exec2, async () => ({ kind: 'allow' }));
    assert.equal(runtime.delegation.list(root).length, 1, 'pre-execute 应获取租约');
    const boom = new Error('下游执行抛错');
    await assert.rejects(
      () => call('tools/post-execute', exec2, { isError: false }, async () => { throw boom; }),
      (e) => e === boom,
    );
    assert.equal(runtime.delegation.list(root).length, 0, '执行抛错必须立即释放租约');
    const runs = listDelegationRuns(root, { limit: 10 });
    const hit = runs.find((r) => r.state === 'released');
    assert.ok(hit, '必须有终态留痕');
    assert.equal(hit.releaseReason, 'tool-error');
    assert.equal(hit.outcome, 'error');
  });

  test('D4 租约绑定 subagent/start，在 subagent/end 才释放并校验 writer 回执', async () => {
    const root = makeProject('inkwell-deleg-lifecycle-');
    const { runtime, call, session } = makeLifecycle(root);
    const exec = writerExec(root, session, 'call-life-1', '写第 1 章（过渡章）');
    const pre = await call('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
    assert.equal(pre.kind, 'allow', '未触发拦截时 pre-execute 应返回 next 的结果');
    assert.equal(runtime.delegation.list(root).length, 1);
    const post = await call('tools/post-execute', exec, { isError: false }, async () => ({ kind: 'accept' }));
    assert.equal(post.kind, 'accept');
    assert.equal(runtime.delegation.list(root)[0].state, 'pending-bind', '工具成功返回后进入待绑定而非直接释放');

    await call('subagent/start', { runId: 'run-life-1', id: 'child-life-1', parentSessionId: 'sess-parent-1', provider: 'spawn' });
    const bound = runtime.delegation.list(root);
    assert.equal(bound.length, 1);
    assert.equal(bound[0].state, 'bound');
    assert.equal(bound[0].runId, 'run-life-1');
    assert.equal(bound[0].childRunId, 'child-life-1');
    assert.equal(bound[0].parentSessionId, 'sess-parent-1');

    await call('subagent/end', {
      runId: 'run-life-1', stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: `完成。\n\n\`\`\`json\n${JSON.stringify(WRITER_RECEIPT)}\n\`\`\`` }],
    });
    assert.equal(runtime.delegation.list(root).length, 0, 'subagent/end 必须释放租约');
    const run = listDelegationRuns(root, { limit: 10 }).find((r) => r.runId === 'run-life-1');
    assert.ok(run, '应有 runId 留痕');
    assert.equal(run.state, 'released');
    assert.equal(run.releaseReason, 'subagent-end');
    assert.equal(run.outcome, 'ok');
    assert.equal(run.receiptValid, true, `合法 writer 回执应记 receiptValid=true：${JSON.stringify(run.receiptErrors)}`);
    assert.equal(run.childRunId, 'child-life-1');
    assert.ok(Array.isArray(run.events) && run.events.some((e) => e.type === 'subagent-start') && run.events.some((e) => e.type === 'release'));
  });

  test('D4 审校子代理非法回执标记 receipt-invalid 且不阻断释放；无匹配租约时 end 安全忽略', async () => {
    const root = makeProject('inkwell-deleg-review-');
    const { runtime, call, session } = makeLifecycle(root);
    const exec = { callId: 'call-rev-1', name: 'inkwell_continuity', agent: { session }, arguments: { prompt: '审校第 2 章正文' } };
    await call('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
    await call('tools/post-execute', exec, { isError: false }, async () => ({ kind: 'accept' }));
    await call('subagent/start', { runId: 'run-rev-1', id: 'child-rev-1' });
    await call('subagent/end', { runId: 'run-rev-1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '我认为整体不错，但节奏略慢。' }] });
    const run = listDelegationRuns(root, { limit: 10 }).find((r) => r.runId === 'run-rev-1');
    assert.equal(run.state, 'released');
    assert.equal(run.outcome, 'receipt-invalid', '非 JSON 审校回执必须归类 receipt-invalid');
    assert.equal(run.receiptValid, false);
    assert.ok(run.receiptErrors.length >= 1);
    await call('subagent/end', { runId: 'run-not-exist', stopReason: 'completed' });
  });

  test('D4 失败立即释放：result.isError / post 决策 block 释放为 tool-failed', async () => {
    const root = makeProject('inkwell-deleg-fail-');
    const { runtime, call, session } = makeLifecycle(root);
    const exec = writerExec(root, session, 'call-fail-1', '写第 3 章');
    await call('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
    await call('tools/post-execute', exec, { isError: true }, async () => ({ kind: 'accept' }));
    assert.equal(runtime.delegation.list(root).length, 0);
    let runs = listDelegationRuns(root, { limit: 10 });
    assert.equal(runs.find((r) => r.releaseReason === 'tool-failed').outcome, 'error');

    const exec2 = writerExec(root, session, 'call-fail-2', '写第 4 章');
    await call('tools/pre-execute', exec2, async () => ({ kind: 'allow' }));
    await call('tools/post-execute', exec2, { isError: false }, async () => ({ kind: 'block' }));
    assert.equal(runtime.delegation.list(root).length, 0);
    runs = listDelegationRuns(root, { limit: 10 });
    assert.equal(runs.filter((r) => r.releaseReason === 'tool-failed').length, 2);
  });

  test('D4 宽限期超时回收未绑定租约并写 delegation-grace-timeout 审计', async () => {
    const root = makeProject('inkwell-deleg-grace-');
    const coord = new DelegationCoordinator({ maxParallel: 2, graceMs: 500 });
    const lease = coord.acquire(root, { chapter: 5, toolName: 'inkwell_writer' });
    assert.equal(coord.markPending(root, lease.id), true);
    assert.equal(coord.list(root)[0].state, 'pending-bind');
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(coord.list(root).length, 0, '宽限期满后未绑定租约应被回收');
    const run = listDelegationRuns(root, { limit: 5 })[0];
    assert.equal(run.releaseReason, 'grace-timeout');
    assert.equal(run.outcome, 'unbound');
    assert.ok(auditText(root).includes('delegation-grace-timeout'));
    assert.equal(coord.cancel(root, { all: true }).length, 0, '重复取消应为空且幂等');
  });

  test('D25 租约超时尝试中断子代理并写 lease-timeout 审计', async () => {
    const root = makeProject('inkwell-deleg-timeout-');
    const coord = new DelegationCoordinator({ maxParallel: 2, leaseMs: 10000, graceMs: 500 });
    coord.leaseMs = 30;
    const interrupted = [];
    coord.setInterrupter((info) => { interrupted.push(info); return true; });
    coord.acquire(root, { chapter: 6, toolName: 'inkwell_writer' });
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(coord.list(root).length, 0, '租约到期必须释放');
    assert.equal(interrupted.length, 1, '到期释放必须尝试中断对应子代理');
    const run = listDelegationRuns(root, { limit: 5 })[0];
    assert.equal(run.releaseReason, 'lease-expired');
    assert.equal(run.outcome, 'timeout');
    assert.ok(auditText(root).includes('lease-timeout'));
  });

  test('D6 注入失败（exec.arguments 不可写）写 contract-inject-failed 审计且不阻断放行', async () => {
    const root = makeProject('inkwell-deleg-injectfail-');
    const { call, session } = makeLifecycle(root);
    const exec = { callId: 'call-ro-1', name: 'inkwell_writer', agent: { session } };
    Object.defineProperty(exec, 'arguments', { value: { prompt: '写第 7 章' }, writable: false, configurable: false, enumerable: true });
    const out = await call('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
    assert.equal(out.kind, 'allow', '注入失败不应阻断工具调用');
    assert.ok(auditText(root).includes('contract-inject-failed'), '必须写入 contract-inject-failed 审计');
    assert.ok(auditText(root).includes('arguments-not-writable'));
  });

  test('D7 契约块 + 记忆触发块 + 回执格式同时进入派单 prompt，字节数落盘且超限拒绝', async () => {
    const root = makeProject('inkwell-deleg-memory-');
    const rec = {
      id: newRecordId(),
      scope: { level: 'global', value: null },
      kind: 'prose_style',
      assertion: '渡口场景务必保持冷峻克制的叙述语气',
      source: { kind: 'explicit_user', ref: 'conversation:42', confidence: 'high' },
      status: 'active',
      valid_from: '2026-12-30',
      importance: 'high',
    };
    writeRecord(root, rec);
    const { call, session, runtime } = makeLifecycle(root, { maxDelegationPromptBytes: 24000 });
    const exec = writerExec(root, session, 'call-mem-1', '请写第 1 章正文，注意码头氛围。');
    await call('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
    const prompt = exec.arguments.prompt;
    assert.ok(prompt.includes('【角色契约与输入要求（派单器自动附加，优先遵守）】'), 'prompt 必须含契约块');
    assert.ok(prompt.includes('【墨井 · 触发记忆】'), 'prompt 必须含记忆触发块');
    assert.ok(prompt.includes(rec.assertion), '记忆内容应注入');
    assert.ok(prompt.includes('【回执格式（派单器自动附加，必须遵守）】'), 'writer 派单必须带结构化回执格式');
    assert.ok(prompt.includes('summary') && prompt.includes('files'), '回执格式应列出 output_contract 字段');
    assert.ok(prompt.includes('草稿命名：'), '必须声明 staging 命名规范');
    assert.ok(prompt.includes('路径映射（外部技能约定 → 墨井目录）'), '派单块应包含路径映射');
    const lease = runtime.delegation.list(root)[0];
    const snap = listDelegationRuns(root, { limit: 5 }).find((r) => r.id === lease.id);
    assert.equal(snap.contractInjected, true);
    assert.ok(snap.contractBlockBytes > 0);
    assert.ok(snap.memoryBlockBytes > 0);
    assert.ok(snap.promptBytes > Buffer.byteLength('请写第 1 章正文，注意码头氛围。', 'utf8'));

    // 超限拒绝：极小上限 2048 字节，喂超长 prompt
    const root2 = makeProject('inkwell-deleg-too-large-');
    const life2 = makeLifecycle(root2, { maxDelegationPromptBytes: 2048 });
    const exec2 = writerExec(root2, life2.session, 'call-mem-2', `写第 2 章：${'剧情梗概'.repeat(1000)}`);
    const denied = await life2.call('tools/pre-execute', exec2, async () => ({ kind: 'allow' }));
    assert.equal(denied.kind, 'deny');
    assert.equal(denied.info.code, 'DELEGATION_PROMPT_TOO_LARGE');
    assert.ok(denied.reason.includes('DELEGATION_PROMPT_TOO_LARGE'));
    assert.equal(life2.runtime.delegation.list(root2).length, 0, '超限必须释放租约');
    assert.ok(auditText(root2).includes('delegation-prompt-too-large'));
  });

  test('D8 skills 根组合覆盖 DSH_HOME/AGENTS_HOME/项目根/宿主服务/额外根并去重', () => {
    const saved = { dsh: process.env.DSH_HOME, agents: process.env.DSH_AGENTS_HOME, up: process.env.USERPROFILE, home: process.env.HOME };
    const base = tempDir('inkwell-roots-home-');
    const project = makeProject('inkwell-roots-proj-');
    const extra = path.join(base, 'extra-skills');
    const svcRoot = path.join(base, 'svc-skills');
    process.env.DSH_HOME = path.join(base, 'dsh');
    process.env.DSH_AGENTS_HOME = path.join(base, 'agents');
    process.env.USERPROFILE = base;
    try {
      const roots = collectSkillRoots({
        projectRoot: project,
        extraRoots: [extra],
        ctx: { get: (name) => (name === 'skills' ? { listRoots: () => [svcRoot] } : null) },
      });
      const norm = roots.map((r) => path.resolve(r));
      assert.ok(norm.includes(path.resolve(base, 'dsh', 'skills')), '应含 DSH_HOME/skills');
      assert.ok(norm.includes(path.resolve(base, 'agents', 'skills')), '应含 AGENTS_HOME/skills');
      assert.ok(norm.includes(path.resolve(base, 'agents', 'skills-sources', 'story-skills-main', 'skills')), '应含 story-skills 检出根');
      assert.ok(norm.includes(path.resolve(project, '.dsh', 'skills')), '应含项目 .dsh/skills');
      assert.ok(norm.includes(path.resolve(project, '.agents', 'skills')), '应含项目 .agents/skills');
      assert.ok(norm.includes(path.resolve(svcRoot)), '应含宿主 skills 服务暴露的根');
      assert.ok(norm.includes(path.resolve(extra)), '应含显式额外根');
      assert.equal(new Set(norm).size, norm.length, '根列表必须去重');
      const dup = collectSkillRoots({ projectRoot: project, extraRoots: [extra, extra, svcRoot], ctx: null });
      assert.equal(new Set(dup.map((r) => r.toLowerCase())).size, dup.length, '重复额外根也必须去重');
    } finally {
      if (saved.dsh === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = saved.dsh;
      if (saved.agents === undefined) delete process.env.DSH_AGENTS_HOME; else process.env.DSH_AGENTS_HOME = saved.agents;
      if (saved.up === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.up;
      if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home;
    }
  });

  test('D7 tracker 同步 FIFO 绑定与 expire 纯逻辑可独立测试', () => {
    const tracker = new DelegationTracker({ graceMs: 500 });
    tracker.markPending('/p', 'deleg-1', 1000);
    tracker.markPending('/p', 'deleg-2', 1100);
    assert.deepEqual(tracker.expire(1500).map((x) => x.leaseId), ['deleg-1']);
    const b = tracker.bindStart({ runId: 'r-1', id: 'c-1' });
    assert.equal(b.leaseId, 'deleg-2');
    tracker.releaseByRun('r-1');
    assert.equal(tracker.byRun.size, 0);
  });
});
