import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, tempDir } from '../helpers.mjs';
import * as entry from '../../index.js';
import {
  optionalService,
  sessionCwdOf,
  resolveSessionRole,
  resolveRoleIdCore,
  resolveToolProjectRoot,
  extractTargetPaths,
  guardReadIntent,
} from '../../lib/core/project-context.js';
import {
  allowedToolNamesForRole,
  ROLE_IDS,
} from '../../lib/core/role-policy.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..', '..');

function strictCtx(services = {}, own = {}) {
  const base = { get(name) { return services[name]; }, ...own };
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
      const err = new Error(`cannot get property "${String(prop)}" without inject`);
      err.name = 'CordisError';
      throw err;
    },
  });
}

function writerAgent(root) {
  const session = { id: 'sess-host-fix-writer', header: { cwd: root, agentPreset: 'inkwell-writer' } };
  return { session, ctx: {} };
}

function ctxForWriter(root, overrides = {}) {
  const session = { id: 'sess-host-fix-writer', header: { cwd: root, agentPreset: 'inkwell-writer' } };
  const services = {
    workingDirectory: { get: (s) => (s === session ? root : null) },
    agentPresets: { presetForSession: (s) => (s === session ? 'inkwell-writer' : null), composedPreset: () => 'inkwell-writer' },
    ...overrides,
  };
  return { ctx: strictCtx(services), session };
}

describe('宿主契约与角色隔离修复（host-contract-fixes）', () => {
  test('optionalService / sessionCwdOf / resolveSessionRole 在严格 Cordis Proxy 下不直接读取未注入属性', () => {
    const root = makeProject();
    const session = { id: 'sess-strict', header: { cwd: root, agentPreset: 'inkwell-writer' } };
    const liveRoot = tempDir('inkwell-host-live-');
    const services = {
      workingDirectory: { get: (s) => (s === session ? liveRoot : null) },
      agentPresets: { presetForSession: (s) => (s === session ? 'inkwell-writer' : null) },
    };
    const ctx = strictCtx(services);
    assert.equal(optionalService(ctx, 'agentPresets'), services.agentPresets);
    assert.equal(optionalService(ctx, 'notInstalled'), null);
    assert.equal(sessionCwdOf({ agent: { session } }, ctx), path.resolve(liveRoot), '必须优先使用 workingDirectory 当前投影');
    assert.equal(sessionCwdOf({ agent: { session: { id: 'x', header: { cwd: root } } } }, {}), path.resolve(root), '无 workingDirectory 时回退 header.cwd');
    assert.equal(resolveSessionRole({ agent: { session } }, ctx), 'inkwell-writer');

    const bare = strictCtx({});
    assert.equal(sessionCwdOf({ agent: { session } }, bare), path.resolve(root), '缺 workingDirectory 服务时仍从 header.cwd 解析且不触碰 ctx.cwd');
    assert.equal(resolveSessionRole({ agent: { session } }, bare), null, '缺 agentPresets 时按 unknown 处理而非抛 without inject');
  });

  test('resolveRoleIdCore 优先同步 composedPreset，不把 remoteComposedPreset 的 Promise 当角色对象', () => {
    const session = { id: 'sess-role-sync', header: { cwd: 'C:/tmp', agentPreset: 'inkwell-writer' } };
    const syncService = {
      presetForSession: () => null,
      composedPreset: () => 'inkwell-writer',
      remoteComposedPreset: () => Promise.resolve('inkwell-writer'),
    };
    assert.equal(resolveRoleIdCore({ agent: { session, ctx: {} } }, syncService), 'inkwell-writer');
    const remoteSync = { presetForSession: () => null, remoteComposedPreset: () => 'inkwell-lint' };
    assert.equal(resolveRoleIdCore({ agent: { session, ctx: {} } }, remoteSync), 'inkwell-lint');
    const remoteAsyncOnly = { presetForSession: () => null, remoteComposedPreset: () => Promise.resolve('inkwell-writer') };
    assert.equal(resolveRoleIdCore({ agent: { session, ctx: {} } }, remoteAsyncOnly), null);
  });

  test('真实 CommandInvocation 形状：无 cwd/session 字段时通过 workingDirectory/agent.session 解析项目根', async () => {
    const root = makeProject();
    const { ctx, session } = ctxForWriter(root);
    const commands = [];
    const services = {
      tools: { register() {}, guard() {} },
      systemPrompt: { section() {} },
      commands: { register(c) { commands.push(c); } },
      on() {},
      agentPresets: { presetForSession: (s) => (s === session ? 'inkwell-writer' : null) },
      workingDirectory: { get: (s) => (s === session ? root : null) },
    };
    const invocationCtx = strictCtx(services, {
      tools: services.tools,
      systemPrompt: services.systemPrompt,
      commands: services.commands,
      on: services.on,
    });
    entry.apply(invocationCtx, {});
    const cmd = commands.find((c) => c.name === 'inkwell');
    assert.ok(cmd, '应注册 /inkwell');
    const out = await cmd.handler({
      commandId: 'cmd-fix-1',
      agent: { session },
      rawInput: '',
      attachments: [],
      signal: new AbortController().signal,
    });
    assert.equal(out.kind, 'success', String(out.text || ''));
    assert.ok(String(out.text).includes(root), `命令应绑定当前会话工作目录：${String(out.text).slice(0, 180)}`);
    assert.ok(!String(out.text).includes('cannot get property "cwd"'), '不得再出现 ctx.cwd without inject');
    // 保留旧测试兼容：plain invocation.cwd 仍可覆盖（非真实宿主路径）。
    const cwd = commands.find((c) => c.name === 'inkwell-doctor');
    const out2 = await cwd.handler({ rawInput: '', cwd: root });
    assert.equal(out2.kind, 'success');
  });

  test('模型工具缺省项目根取真实 sessions header/workingDirectory，首调 projectRoot 不得脱离会话根', () => {
    const root = makeProject();
    const other = tempDir('inkwell-other-root-');
    const session = { id: 'sess-project-root', header: { cwd: root, agentPreset: 'inkwell-writer' } };
    const ctx = strictCtx({ workingDirectory: { get: () => root } });
    const runtime = { sessionBindings: new Map() };
    const exec = { agent: { session }, name: 'inkwell_doctor' };
    assert.equal(resolveToolProjectRoot({}, exec, runtime, ctx), path.resolve(root), '无显式 projectRoot 时应绑定会话根，而不是 process.cwd');
    const runtime2 = { sessionBindings: new Map() };
    assert.throws(
      () => resolveToolProjectRoot({ projectRoot: other }, exec, runtime2, ctx),
      (err) => err && err.code === 'PATH_DENIED' && /工作目录/.test(String(err.message || '')),
      '首次调用显式 projectRoot 越出 session cwd 必须拒绝',
    );
    assert.equal(runtime2.sessionBindings.size, 0, '拒绝后不得留下错误绑定');
    const runtime3 = { sessionBindings: new Map() };
    assert.equal(resolveToolProjectRoot({ projectRoot: root }, exec, runtime3, ctx), path.resolve(root));
  });

  test('真实 apply_patch 参数 input 形状被解析，混合真假目标整批拒绝', () => {
    const root = makeProject();
    const input = [
      '*** Begin Patch',
      '*** Update File: chapters/chapter-01.md',
      '@@',
      '-旧正文',
      '+新正文',
      '*** Update File: 墨井/audit/acks.json',
      '+{"fake":true}',
      '*** End Patch',
    ].join('\n');
    const exec = { name: 'apply_patch', arguments: { input } };
    const targets = extractTargetPaths(exec);
    assert.ok(targets.includes('chapters/chapter-01.md'));
    assert.ok(targets.includes('墨井/audit/acks.json'));
    const deny = entry.guardWriteIntent(exec, {}, root);
    assert.ok(typeof deny === 'string' && deny.length > 0, 'host arguments.input 必须被守卫拦截');
    // 旧参数形状继续兼容
    assert.ok(entry.guardWriteIntent({ name: 'apply_patch', arguments: { patch: input } }, {}, root));
    // 合法 staging patch 可通过
    const okInput = '*** Begin Patch\n*** Add File: .inkwell/staging/new.md\n+草稿\n*** End Patch';
    assert.equal(entry.guardWriteIntent({ name: 'apply_patch', arguments: { input: okInput } }, {}, root), null);
  });

  test('角色读取守卫：记忆只能四视投影、读范围生效、无路径搜索与硬链接别名被拒', () => {
    const root = makeProject();
    const memoryDir = path.join(root, '墨井', 'memory', 'ap', 'global');
    fs.mkdirSync(memoryDir, { recursive: true });
    const secret = path.join(memoryDir, 'mem-secret.md');
    fs.writeFileSync(secret, '---\nkind: hypothetical\nassertion: SECRET\n---\nSECRET_BODY\n', 'utf8');
    const { ctx, session } = ctxForWriter(root);
    const exec = (name, args) => ({ name, arguments: args, agent: { session } });
    const chapter = path.join(root, 'chapters', 'chapter-01.md');
    fs.writeFileSync(chapter, '正文\n', 'utf8');
    assert.equal(guardReadIntent(exec('read', { file_path: chapter }), {}, root, ctx), null, 'writer 可读 chapters');
    const denyMemory = guardReadIntent(exec('read', { file_path: secret }), {}, root, ctx);
    assert.ok(denyMemory && denyMemory.includes('墨井/memory'), String(denyMemory));
    const denyGrep = guardReadIntent(exec('grep', { pattern: 'SECRET', path: root }), {}, root, ctx);
    assert.ok(denyGrep && denyGrep.includes('墨井/memory'), String(denyGrep));
    const noPath = guardReadIntent(exec('glob', { pattern: '**/*.md' }), {}, root, ctx);
    assert.ok(noPath && noPath.includes('未指定可读路径'), String(noPath));
    const denyAckRead = guardReadIntent(exec('read', { file_path: path.join(root, '墨井', 'audit', 'acks.json') }), {}, root, ctx);
    assert.ok(denyAckRead && denyAckRead.includes('无权读取'), String(denyAckRead));
    // 硬链接别名读：即使路径在 writer 可读目录，也必须按文件身份拒绝
    const alias = path.join(root, '.inkwell', 'staging', 'memory-alias.md');
    let linked = false;
    try { fs.linkSync(secret, alias); linked = true; } catch { /* 某些文件系统不支持硬链接则跳过此断言 */ }
    if (linked) {
      const denyAlias = guardReadIntent(exec('read', { file_path: alias }), {}, root, ctx);
      assert.ok(denyAlias && denyAlias.includes('硬链接'), String(denyAlias));
    }
    // 非 Inkwell 项目不被读取守卫干扰
    const plain = tempDir('inkwell-plain-repo-');
    fs.mkdirSync(path.join(plain, 'chapters'));
    fs.writeFileSync(path.join(plain, 'chapters', 'x.md'), 'x');
    assert.equal(guardReadIntent(exec('read', { file_path: path.join(plain, 'chapters', 'x.md') }), {}, plain, ctx), null);
  });

  test('写守卫：agent 的 shell 一律拒绝；硬链接别名写真相源被拒；非 story 仓库不干扰', () => {
    const root = makeProject();
    const { session } = ctxForWriter(root);
    const agentExec = { name: 'pwsh', arguments: { command: 'Write-Output ok' }, agent: { session } };
    const shellDeny = entry.guardWriteIntent(agentExec, {}, root);
    assert.ok(shellDeny && shellDeny.includes('shell'), String(shellDeny));
    assert.ok(entry.guardWriteIntent({ name: 'pwsh', arguments: { command: 'Set-Content chapters/chapter-01.md pwn' } }, {}, root), '非 agent 直接调用仍应保留原来的 shell 正则守卫');

    const alias = path.join(root, '.inkwell', 'staging', 'story-alias.md');
    let linked = false;
    try { fs.linkSync(path.join(root, 'story.md'), alias); linked = true; } catch { /* fs without hardlinks */ }
    if (linked) {
      const denyAlias = entry.guardWriteIntent({ name: 'write', arguments: { file_path: alias, content: 'pwn' }, agent: { session } }, {}, root);
      assert.ok(denyAlias && denyAlias.includes('硬链接'), String(denyAlias));
    }
    const plain = tempDir('inkwell-plain-repo-write-');
    fs.mkdirSync(path.join(plain, 'chapters'));
    assert.equal(entry.guardWriteIntent({ name: 'write', arguments: { path: path.join(plain, 'chapters', 'x.md'), content: 'x' } }, {}, plain), null);
  });

  test('配置损坏时只读 inkwell_doctor 仍可通过 pre-execute 白名单', async () => {
    const root = makeProject();
    fs.mkdirSync(path.join(root, '墨井'), { recursive: true });
    fs.writeFileSync(path.join(root, '墨井', 'config.json'), '{ broken', 'utf8');
    const { session } = ctxForWriter(root);
    const hooks = {};
    const services = {
      tools: { register() {}, guard() {} },
      systemPrompt: { section() {} },
      commands: { register() {} },
      on(evt, fn) { hooks[evt] = fn; },
      agentPresets: { presetForSession: (s) => (s === session ? 'inkwell-writer' : null) },
      workingDirectory: { get: () => root },
    };
    entry.apply(strictCtx(services, {
      tools: services.tools,
      systemPrompt: services.systemPrompt,
      commands: services.commands,
      on: services.on,
    }), {});
    const pre = hooks['tools/pre-execute'];
    assert.equal(typeof pre, 'function');
    const agent = { session };
    const doctorResult = await pre(
      { name: 'inkwell_doctor', arguments: { projectRoot: root }, agent },
      async () => ({ kind: 'allow' }),
    );
    assert.notEqual(doctorResult.kind, 'deny', `inkwell_doctor 应被允许诊断坏配置：${doctorResult.reason || ''}`);
    const writeDeny = await pre(
      { name: 'write', arguments: { file_path: path.join(root, 'chapters', 'chapter-01.md'), content: 'x' }, agent },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(writeDeny.kind, 'deny');
  });

  test('cordis.patch.yml 每个 preset 有真实 native registry allow、tool-fs-search/tool-todo 必填 config，且 allow 与 role-policy 一致', () => {
    const raw = fs.readFileSync(path.join(PLUGIN_ROOT, 'cordis.patch.yml'), 'utf8');
    const starts = [...raw.matchAll(/^    - id: preset-inkwell-([a-z0-9-]+)\s*$/gm)];
    assert.equal(starts.length, 8);
    const parsedRoles = [];
    for (let i = 0; i < starts.length; i += 1) {
      const role = `inkwell-${starts[i][1]}`;
      const block = raw.slice(starts[i].index, i + 1 < starts.length ? starts[i + 1].index : raw.length);
      parsedRoles.push(role);
      const registryAt = block.indexOf('id: role-tool-registry');
      assert.ok(registryAt >= 0, `${role} 缺 role-tool-registry`);
      const allowMatch = /allow:\s*\[([^\]]+)\]/.exec(block.slice(registryAt));
      assert.ok(allowMatch, `${role} 缺 allow 列表`);
      const allow = allowMatch[1].split(',').map((s) => s.trim()).filter(Boolean).sort();
      assert.deepEqual(allow, allowedToolNamesForRole(role), `${role} allow 必须与 role-policy 完全一致`);
      const fsSearchAt = block.indexOf("name: '@deepseek-ai/dsh-tool-fs-search'");
      assert.ok(fsSearchAt >= 0, `${role} 缺 tool-fs-search`);
      assert.match(block.slice(fsSearchAt, fsSearchAt + 260), /sampleOverCapGlobResults:\s*false/, `${role} 缺 tool-fs-search 必填 config`);
    }
    assert.deepEqual(parsedRoles.sort(), [...ROLE_IDS].sort());
    const chief = raw.slice(starts[0].index, starts[1].index);
    const todoAt = chief.indexOf("name: '@deepseek-ai/dsh-tool-todo'");
    assert.ok(todoAt >= 0);
    assert.match(chief.slice(todoAt, todoAt + 260), /allowParallelInProgress:\s*true/, 'chief tool-todo 缺必填 config');
  });
});
