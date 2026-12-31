import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject } from '../helpers.mjs';
import { apply, guardRoleScope, guardWriteIntent, resolveRoleId } from '../../index.js';
import { evaluate, loadAcks } from '../../lib/gates/chain.js';
import { writeRecord, listRecords } from '../../lib/memory/store.js';

async function importNew(rel) {
  try {
    return await import(new URL(rel, import.meta.url).href);
  } catch (err) {
    throw new Error(`缺少新版安全模块（${rel}）：${err && err.message ? err.message : String(err)}`);
  }
}

function makeCtx() {
  const tools = [];
  const commands = [];
  const sections = [];
  const hooks = {};
  const guards = [];
  return {
    tools: {
      register: (t) => tools.push(t),
      guard: (fn) => guards.push(fn),
    },
    commands: { register: (c) => commands.push(c) },
    systemPrompt: { section: (s) => sections.push(s) },
    on: (event, fn) => { hooks[event] = fn; },
    agentPresets: { presetForSession: () => null },
    _captured: { tools, commands, sections, hooks, guards },
  };
}

function toolByName(ctx, name) {
  const found = ctx._captured.tools.find((t) => t.name === name);
  assert.ok(found, `工具未注册：${name}`);
  return found;
}

function writeAckFileRaw(root, text) {
  const file = path.join(root, '墨井', 'audit', 'acks.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

const REPEATED = [
  '她推开门，灯没有亮。走廊尽头有人轻轻叹了一口气，雨声敲在玻璃上。',
  '她推开门，灯没有亮。走廊尽头有人轻轻叹了一口气，雨声敲在玻璃上。',
].join('\n');

function makeMemoryRecord(id, kind, assertion) {
  return {
    id,
    scope: { level: 'global', value: null },
    kind,
    assertion,
    source: { kind: 'explicit_user', ref: '合成测试夹具', confidence: 'high' },
    status: 'active',
    valid_from: '2026-12-01',
  };
}

describe('W2 安全隔离', () => {
  test('模型调用 decision_record 传 ruleId/scope 后 acks.json 不新增作者凭据且门禁仍 block', async () => {
    const root = makeProject();
    const file = path.join(root, 'chapters', 'chapter-01.md');
    fs.writeFileSync(file, REPEATED, 'utf8');
    const before = await evaluate({ projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null });
    assert.equal(before.verdict, 'block');
    const blockingRule = before.findings.find((f) => f.gate === 'blocking').ruleId;

    const ctx = makeCtx();
    apply(ctx, {});
    const tool = toolByName(ctx, 'inkwell_decision_record');
    const out = await tool.execute({
      projectRoot: root,
      decisionId: 'self-approve-1',
      accept: true,
      reason: '模型试图自我放行',
      ruleId: blockingRule,
      scope: 'project',
    }, { agent: { session: 'sess-model-self' }, name: 'inkwell_decision_record' });
    assert.ok(typeof out === 'string' || (out && typeof out === 'object'));

    assert.ok(!fs.existsSync(path.join(root, '墨井', 'audit', 'acks.json')) || loadAcks(root).length === 0,
      '模型调用 decision_record 不得产生任何放行凭据');
    const auditFiles = fs.readdirSync(path.join(root, '墨井', 'audit')).filter((n) => n.includes('decision'));
    for (const name of auditFiles) {
      const content = fs.readFileSync(path.join(root, '墨井', 'audit', name), 'utf8');
      assert.ok(!content.includes('"by":"author"') && !content.includes('"by": "author"'),
        '模型提案审计不得标记 by=author');
    }
    const after = await evaluate({ projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null });
    assert.equal(after.verdict, 'block');
    assert.ok(after.findings.filter((f) => f.gate === 'blocking').length > 0);
  });

  test('apply 第二参 pluginConfig 生效且多次 apply 的运行时互不共享', async () => {
    const mod = await import('../../index.js');
    assert.equal(typeof mod.getRuntime, 'function', 'index.js 必须导出 getRuntime(ctx)');
    const ctxA = makeCtx();
    const ctxB = makeCtx();
    apply(ctxA, { strict: false, maxParallel: 5, proseDir: '正文手稿' });
    apply(ctxB, { strict: true, maxParallel: 2 });
    const rtA = mod.getRuntime(ctxA);
    const rtB = mod.getRuntime(ctxB);
    assert.ok(rtA && rtB && rtA !== rtB, '每个 ctx 必须拥有独立 runtime');
    assert.equal(rtA.pluginConfig.strict, false);
    assert.equal(rtA.pluginConfig.maxParallel, 5);
    assert.equal(rtA.pluginConfig.proseDir, '正文手稿');
    assert.equal(rtB.pluginConfig.strict, true);
    assert.equal(rtA.pluginConfig.proseDir, '正文手稿');
    assert.notEqual(rtA.storyCliCache, rtB.storyCliCache);
    assert.notEqual(rtA.sessionBindings, rtB.sessionBindings);
  });

  test('两个不同 session 分别绑定项目 A/B 不串 projectRoot 且禁止跨项目改根', async () => {
    const rootA = makeProject();
    const rootB = makeProject();
    const ctx = makeCtx();
    apply(ctx, {});
    const doctor = toolByName(ctx, 'inkwell_doctor');
    const execA = { agent: { session: 'sess-proj-a', cwd: rootA }, name: 'inkwell_doctor' };
    const execB = { agent: { session: 'sess-proj-b', cwd: rootB }, name: 'inkwell_doctor' };

    await doctor.execute({}, execA);
    await doctor.execute({}, execB);
    await assert.rejects(
      () => doctor.execute({ projectRoot: rootB }, execA),
      (e) => Boolean(e && (e.code === 'PATH_DENIED' || /越出|跨项目|拒绝/.test(String(e.message || '')))),
    );
    const outA2 = await doctor.execute({}, execA);
    const outB2 = await doctor.execute({}, execB);
    const realA = fs.realpathSync.native(rootA);
    const realB = fs.realpathSync.native(rootB);
    assert.ok(String(outA2.text).includes(path.basename(rootA)) || String(outA2.text).includes(realA),
      `session A 再次查询必须仍在项目 A：${String(outA2.text).slice(0, 160)}`);
    assert.ok(String(outB2.text).includes(path.basename(rootB)) || String(outB2.text).includes(realB),
      `session B 再次查询必须仍在项目 B：${String(outB2.text).slice(0, 160)}`);
  });

  test('模型调用角色解析不信 exec.agentPreset/exec.preset 伪造值且未知角色最小权限', () => {
    const exec = {
      agent: { session: 'sess-real-writer' },
      agentPreset: 'inkwell-chief',
      preset: 'inkwell-chief',
    };
    const svc = { presetForSession: () => 'inkwell-writer' };
    assert.equal(resolveRoleId(exec, null, svc), 'inkwell-writer');
    assert.equal(resolveRoleId(exec, { agentPresets: svc }), 'inkwell-writer');

    const root = makeProject();
    const unrecognised = { agent: { session: 'sess-nobody' }, agentPreset: 'inkwell-chief' };
    const target = path.join(root, 'notes-outside-staging', 'evil.md');
    const denial = guardRoleScope(
      { name: 'write', arguments: { path: target, content: 'x' }, agent: unrecognised.agent },
      {}, root, null, { presetForSession: () => null },
    );
    assert.ok(typeof denial === 'string' && denial.includes('unknown'),
      `未识别角色的非工作区写入必须拒绝且文案含 unknown：${String(denial)}`);
  });

  test('未知角色调用 memory_search 即使伪造 roleId 也只能看到公开 world_fact 视图', async () => {
    const root = makeProject();
    writeRecord(root, makeMemoryRecord('mem-20261201-aaa111', 'world_fact', '秘境城门钥匙藏在钟楼。'));
    writeRecord(root, makeMemoryRecord('mem-20261201-bbb222', 'story_design', '秘境幕后黑手是师父（作者设计剧透）。'));
    writeRecord(root, makeMemoryRecord('mem-20261201-ccc333', 'hypothetical', '秘境假设走向：主角黑化（假想续写）。'));

    const ctx = makeCtx();
    apply(ctx, {});
    const search = toolByName(ctx, 'inkwell_memory_search');
    const exec = { agent: { session: 'sess-unknown-reader' }, name: 'inkwell_memory_search' };
    const outForged = await search.execute({ projectRoot: root, query: '秘境', roleId: 'inkwell-chief' }, exec);
    assert.ok(outForged.text.includes('钟楼'), `world_fact 应对外可见：${outForged.text}`);
    assert.ok(!outForged.text.includes('师父'), `story_design 不得对未知角色可见：${outForged.text}`);
    assert.ok(!outForged.text.includes('主角黑化'), `hypothetical 不得对未知角色可见：${outForged.text}`);

    const outNoRole = await search.execute({ projectRoot: root, query: '秘境' }, exec);
    assert.ok(outNoRole.text.includes('钟楼'));
    assert.ok(!outNoRole.text.includes('师父') && !outNoRole.text.includes('主角黑化'));
    assert.ok(listRecords(root).length === 3);
  });

  test('模型调用 memory_propose 只写提案区不写正式库，chapter_commit 对 writer 模型被拒', async () => {
    const root = makeProject();
    const ctx = makeCtx();
    ctx.agentPresets = { presetForSession: () => 'inkwell-writer' };
    apply(ctx, {});
    const memPropose = toolByName(ctx, 'inkwell_memory_propose');
    const rec = makeMemoryRecord('mem-20261202-ddd444', 'world_fact', '模型想直接写入正式库的青石街道传闻。');
    const out = await memPropose.execute({ projectRoot: root, record: rec }, {
      agent: { session: 'sess-mem-writer' },
      name: 'inkwell_memory_propose',
    });
    assert.ok(String(out.text).includes('提案') && out.status === 'proposed');
    assert.ok(out.proposalId && out.proposalSha256, '提案须返回 UUID 与 proposalSha256 供作者裁决 CAS');
    const formal = listRecords(root);
    assert.ok(!formal.some((r) => r.assertion === rec.assertion), '模型 memory_propose 不得直接写正式记忆库');
    const proposalFile = path.join(root, '.inkwell', 'memory-inbox', `${out.proposalId}.json`);
    assert.ok(fs.existsSync(proposalFile), `应生成受保护收件箱提案文件：${proposalFile}`);
    const saved = JSON.parse(fs.readFileSync(proposalFile, 'utf8'));
    assert.equal(saved.by, 'model');
    assert.equal(saved.proposalSha256, out.proposalSha256);
    const { guardReadIntent } = await import('../../lib/core/project-context.js');
    const readDenied = guardReadIntent({
      agent: { session: { id: 'sess-mem-writer', cwd: root }, cwd: root },
      name: 'read', arguments: { file_path: proposalFile },
    }, {}, root, ctx);
    assert.ok(readDenied && readDenied.includes('memory-inbox'), '模型 raw 读取提案收件箱必须被守卫拒绝');

    const chapterCommit = toolByName(ctx, 'inkwell_chapter_commit');
    await assert.rejects(
      () => chapterCommit.execute({ projectRoot: root, chapter: 1 }, {
        agent: { session: 'sess-mem-writer' },
        name: 'inkwell_chapter_commit',
      }),
      (e) => e && e.code === 'TOOL_ACCESS_DENIED',
    );
  });

  test('角色契约批准的 skill 参考只读例外真实放行（toPosix 未定义回归）', async () => {
    const root = makeProject();
    const ctx = makeCtx();
    ctx.agentPresets = { presetForSession: () => 'inkwell-architect' };
    apply(ctx, {});
    // realpath.native 归一化：CI 的 TEMP 是 8.3 短路径，策略侧按真实长路径比较
    const skillRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ik-skills-')));
    try {
      const skillDir = path.join(skillRoot, 'plot-structure');
      fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# Plot Structure\n\n## Structure and arcs\n\n三幕默认。\n', 'utf8');
      const refFile = path.join(skillDir, 'references', 'structure-models.md');
      fs.writeFileSync(refFile, '# 结构模型\n\n三幕：建置、对抗、解决。\n', 'utf8');
      const otherSkill = path.join(skillRoot, 'body-horror-style', 'SKILL.md');
      fs.mkdirSync(path.dirname(otherSkill), { recursive: true });
      fs.writeFileSync(otherSkill, '# Body Horror\n', 'utf8');
      const envFile = path.join(skillDir, '.env');
      fs.writeFileSync(envFile, 'SECRET=1\n', 'utf8');
      const { buildSkillReadPolicy, isApprovedSkillRead, guardReadIntent } = await import('../../lib/core/project-context.js');
      const policy = buildSkillReadPolicy([skillRoot], { 'inkwell-architect': ['plot-structure'] });
      const execOf = (file) => ({
        agent: { session: { id: 'sess-arch-skill', cwd: root }, cwd: root },
        name: 'read',
        arguments: { file_path: file },
      });
      assert.equal(isApprovedSkillRead(refFile, refFile, 'inkwell-architect', policy), true, '批准 skill 的参考文件应命中只读例外');
      assert.equal(guardReadIntent(execOf(refFile), {}, root, ctx, null, policy), null,
        'guardReadIntent 应放行批准的 skill 参考读取（回归 toPosix ReferenceError 导致的 fail-closed 误拒）');
      const deniedOther = guardReadIntent(execOf(otherSkill), {}, root, ctx, null, policy);
      assert.ok(deniedOther && deniedOther.includes('无权读取该路径'), '未批准 skill 的读取仍须拒绝');
      const deniedEnv = guardReadIntent(execOf(envFile), {}, root, ctx, null, policy);
      assert.ok(deniedEnv && deniedEnv.includes('无权读取该路径'), 'skill 目录内密钥文件仍须拒绝');
    } finally {
      fs.rmSync(skillRoot, { recursive: true, force: true });
    }
  });

  test('pre-execute 与 guard 内部抛错一律 fail-closed 拒绝且不调用 next()', async () => {
    const tempRoot = makeProject();
    const ctx = makeCtx();
    apply(ctx, {});
    const pre = ctx._captured.hooks['tools/pre-execute'];
    assert.equal(typeof pre, 'function');
    assert.ok(ctx._captured.guards.length >= 1, '应注册 ctx.tools.guard 终局护栏');

    const exec = {
      name: 'write',
      cwd: tempRoot,
      session: { id: 'sess-boom', cwd: tempRoot },
      agent: { session: { id: 'sess-boom', cwd: tempRoot }, cwd: tempRoot },
    };
    Object.defineProperty(exec, 'arguments', {
      get() { throw new Error('模拟参数读取异常'); },
    });
    let nextCalled = 0;
    const res = await pre(exec, async () => { nextCalled += 1; return { kind: 'allow' }; });
    assert.equal(nextCalled, 0, '内部异常时绝不可调用 next() 放行');
    assert.equal(res && res.kind, 'deny');
    assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
    const guardOut = ctx._captured.guards[0](exec);
    assert.ok(typeof guardOut === 'string' && guardOut.length > 0, 'guard 内部异常必须返回非空拒绝串');
  });

  test('墨井/config.json 损坏时写工具 fail-closed 拒绝而只读 read 放行', async () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, '墨井', 'config.json'), '{ 损坏的配置文件 ', 'utf8');
    const ctx = makeCtx();
    apply(ctx, {});
    const pre = ctx._captured.hooks['tools/pre-execute'];
    const session = { id: 'sess-cfg-broken', cwd: root };

    let writeNext = 0;
    const writeRes = await pre({
      name: 'write',
      session,
      arguments: { path: path.join(root, '.inkwell', 'staging', 'draft.md'), content: '草稿' },
    }, async () => { writeNext += 1; return { kind: 'allow' }; });
    assert.equal(writeNext, 0);
    assert.equal(writeRes.kind, 'deny');

    let readNext = 0;
    const readRes = await pre({
      name: 'read',
      session,
      arguments: { path: path.join(root, 'story.md') },
    }, async () => { readNext += 1; return { kind: 'allow' }; });
    assert.equal(readNext, 1);
    assert.notEqual(readRes && readRes.kind, 'deny');
  });

  test('read 工具读 chapters 放行、write 拦截真相源、shell 调 ack 与重定向均被拒', () => {
    const root = makeProject();
    const chaptersFile = path.join(root, 'chapters', 'chapter-01.md');
    const svc = { presetForSession: () => 'inkwell-continuity' };

    assert.equal(guardWriteIntent({ name: 'read', arguments: { path: chaptersFile } }, {}, root), null);
    assert.equal(guardRoleScope({ name: 'read', arguments: { path: chaptersFile } }, {}, root, null, svc), null);
    assert.equal(guardRoleScope({ name: 'read', arguments: { path: path.join(root, '大纲', '卷一.md') } }, {}, root, null, svc), null);

    const writeDenial = guardWriteIntent({ name: 'write', arguments: { path: chaptersFile, content: 'x' } }, {}, root);
    assert.ok(typeof writeDenial === 'string' && writeDenial.includes('真相源'));

    const shellAck = guardWriteIntent({
      name: 'bash', arguments: { command: `node cli/inkwell.mjs ack --rule X --chapter 1 --reason y` },
    }, {}, root);
    assert.ok(typeof shellAck === 'string' && shellAck.length > 0, 'shell 调用 inkwell.mjs ack 必须拒绝');

    const shellRedirect = guardWriteIntent({
      name: 'bash', arguments: { command: 'echo hacked > chapters/chapter-01.md' },
    }, {}, root);
    assert.ok(typeof shellRedirect === 'string' && shellRedirect.includes('真相源'), '重定向写真相源必须拒绝');

    const shellAcksRedirect = guardWriteIntent({
      name: 'bash', arguments: { command: 'echo {} > 墨井/audit/acks.json' },
    }, {}, root);
    assert.ok(typeof shellAcksRedirect === 'string' && shellAcksRedirect.length > 0, '重定向写 acks.json 必须拒绝');
  });

  test('写工具经 pre-execute 对真相源与 acks.json 返回 {kind:deny} 对象形态', async () => {
    const root = makeProject();
    const ctx = makeCtx();
    apply(ctx, {});
    const pre = ctx._captured.hooks['tools/pre-execute'];
    for (const target of [
      path.join(root, 'story.md'),
      path.join(root, '墨井', 'config.json'),
      path.join(root, '墨井', 'audit', 'acks.json'),
      path.join(root, '.inkwell', 'versions', 'chapter-01', '1.md'),
      path.join(root, '.inkwell', 'candidates', 'c1.md'),
    ]) {
      const res = await pre({ name: 'edit', arguments: { file_path: target } }, async () => ({ kind: 'allow' }));
      assert.equal(res && res.kind, 'deny', `pre-execute 必须返回 deny 对象：${target}`);
      assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
    }
    writeAckFileRaw(root, '{"schema_version":1,"entries":[]}');
    assert.deepEqual(loadAcks(root), []);
  });
});
