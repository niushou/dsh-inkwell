import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, tempDir } from '../helpers.mjs';
import * as entryNs from '../../index.js';
import {
  validateContract,
  validateAllContracts,
  loadContractForRole,
  normalizeWritePrefix,
  resolveMustReadRefs,
  buildContractDispatchBlock,
} from '../../lib/orchestrator/contracts.js';
import { parseYaml } from '../../lib/core/yaml-lite.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..', '..');
const CONTRACT_ROLES = ['architect', 'characterizer', 'scout', 'writer', 'continuity', 'lint', 'keeper'];
const EXPECTED_MODEL_TOOLS = [
  'inkwell_doctor',
  'inkwell_context_pack',
  'inkwell_gate_check',
  'inkwell_structure_report',
  'inkwell_submit_chapter',
  'inkwell_memory_search',
  'inkwell_memory_propose',
  'inkwell_decision_record',
  'inkwell_chapter_commit',
  'inkwell_submit_outline',
  'inkwell_submit_setting',
  'inkwell_run_chapter',
  'inkwell_review_submit',
];
const EXPECTED_COMMANDS = [
  'inkwell',
  'inkwell-doctor',
  'inkwell-structure',
  'inkwell-init',
  'inkwell-write',
  'inkwell-review',
  'inkwell-ledger',
  'inkwell-clues',
  'inkwell-memory',
  'inkwell-resume',
  'inkwell-ack',
  'inkwell-commit',
  'inkwell-cancel',
  'inkwell-runs',
];

async function importNew(rel) {
  try {
    return await import(new URL(`../../${rel}`, import.meta.url).href);
  } catch (err) {
    throw new Error(`无法加载 ${rel}：${err && err.message ? err.message : String(err)}`);
  }
}

function prefixesOf(list) {
  return (Array.isArray(list) ? list : [])
    .map((x) => normalizeWritePrefix(x))
    .sort();
}

function patchPresetChunks(raw) {
  return raw.split(/\r?\n(?= {2,4}- id: preset-inkwell-)/).filter((c) => c.trimStart().startsWith('- id: preset-inkwell-'));
}

function makeApplyCtx(presetId = null) {
  const tools = [];
  const commands = [];
  const sections = [];
  const guards = [];
  const hooks = [];
  const ctx = {
    tools: {
      register: (t) => tools.push(t),
      guard: (fn) => guards.push(fn),
    },
    commands: { register: (c) => commands.push(c) },
    systemPrompt: { section: (s) => sections.push(s) },
    on: (event, fn) => hooks.push({ event, fn }),
    agentPresets: { presetForSession: () => presetId },
  };
  return { ctx, tools, commands, sections, guards, hooks };
}

describe('W6 角色策略单一事实源与派生文件 parity', () => {
  test('W6 sync-role-policy 派生的 16 个文件与磁盘逐字一致且 check 模式零差异', async () => {
    const sync = await importNew('scripts/sync-role-policy.mjs');
    const rels = sync.listDerivedRelPaths();
    assert.equal(rels.length, 16, `派生文件应为 16 个，实际 ${rels.length}`);
    assert.ok(rels.includes('presets/presets.yml') && rels.includes('cordis.patch.yml'));
    const current = {};
    for (const rel of rels) {
      const abs = path.join(PLUGIN_ROOT, rel);
      assert.ok(fs.existsSync(abs), `派生文件缺失：${rel}`);
      current[rel] = fs.readFileSync(abs, 'utf8');
    }
    const derived = sync.computeDerivedFiles(current);
    for (const rel of rels) {
      assert.equal(derived[rel], current[rel].replace(/\r\n/g, '\n'), `派生文件与 role-policy.js 不同步：${rel}（请运行 node scripts/sync-role-policy.mjs --write）`);
    }
    const checked = sync.runSync({ root: PLUGIN_ROOT, write: false });
    assert.equal(checked.ok, true);
    assert.deepEqual(checked.diffs, []);
  });

  test('W6 presets.yml 结构由 parseYaml 可读，8 preset 的写集与工具白名单与 role-policy 完全一致且无硬编码模型路由', async () => {
    const rp = await importNew('lib/core/role-policy.js');
    const raw = fs.readFileSync(path.join(PLUGIN_ROOT, 'presets', 'presets.yml'), 'utf8');
    const doc = parseYaml(raw);
    assert.ok(doc && Array.isArray(doc.presets), 'presets.yml 必须能被 parseYaml 解析为含 presets 数组的对象');
    assert.equal(doc.presets.length, 8);
    assert.deepEqual(Object.keys(doc.defaults || {}).sort(), ['maxDepth', 'provider'], 'defaults 只允许 provider/maxDepth，不得硬编码 agentOptions');
    assert.equal(doc.defaults.maxDepth, 1);

    const byId = new Map(doc.presets.map((p) => [p.id, p]));
    for (const pid of rp.ROLE_IDS) {
      const p = byId.get(pid);
      assert.ok(p, `presets.yml 缺少 preset ${pid}`);
      assert.deepEqual([...p.fs_writes_allowed].sort(), [...rp.ROLE_FS_WRITE_SCOPE[pid]].sort(), `${pid} fs_writes_allowed 漂移`);
      assert.deepEqual([...p.writes_allowed].sort(), [...rp.ROLE_WRITE_SCOPE[pid]].sort(), `${pid} writes_allowed（逻辑写集）漂移`);
      assert.deepEqual([...p.model_tools].sort(), [...rp.ROLE_TOOL_ALLOWLIST[pid]].sort(), `${pid} model_tools 漂移`);
      assert.deepEqual([...p.read_scope].sort(), [...rp.ROLE_READ_SCOPE[pid]].sort(), `${pid} read_scope 漂移`);
      const fsNorm = prefixesOf(p.fs_writes_allowed);
      const logicNorm = prefixesOf(p.writes_allowed);
      for (const f of fsNorm) {
        assert.ok(logicNorm.some((l) => f === l || f.startsWith(`${l}/`)), `${pid} raw fs 目录 ${f} 必须 ⊆ 逻辑写集`);
      }
      if (pid === 'inkwell-scout') assert.equal(p.web, false);
      if (pid !== 'inkwell-chief') assert.equal(p.subagents, undefined, `${pid} 不得声明委派子代理`);
    }
    const chief = byId.get('inkwell-chief');
    assert.equal(chief.subagents.length, 7);
    for (const r of CONTRACT_ROLES) {
      const sub = chief.subagents.find((s) => s.toolName === `inkwell_${r}`);
      assert.ok(sub && sub.agentPreset === `inkwell-${r}`, `chief 缺少指向 inkwell-${r} 的委派声明`);
    }
    for (const bad of ['deepseek-flash', 'deepseek-account', 'reasoningEffort']) {
      assert.ok(!raw.includes(bad), `presets.yml 不得含硬编码模型路由字样：${bad}`);
    }
  });

  test('W6 MODEL_TOOLS（13）等于各角色工具白名单并集，apply 注册 13 工具与 14 个独立命令，ARCHITECTURE.md 工具命令表一致', () => {
    assert.deepEqual([...entryNs.MODEL_TOOLS].sort(), [...EXPECTED_MODEL_TOOLS].sort());
    const commandNames = entryNs.COMMANDS.map((c) => (typeof c === 'string' ? c : c.name));
    assert.deepEqual([...commandNames].sort(), [...EXPECTED_COMMANDS].sort());

    const a = makeApplyCtx('inkwell-chief');
    entryNs.apply(a.ctx, {});
    assert.equal(a.tools.length, 13, `apply 应注册 13 个工具，实际 ${a.tools.length}`);
    assert.equal(a.commands.length, 14, `apply 应注册 14 个命令，实际 ${a.commands.length}`);
    assert.ok(a.commands.every((c) => typeof c.handler === 'function'));
    assert.ok(a.hooks.some((h) => h.event === 'tools/pre-execute'), 'apply 必须挂载 tools/pre-execute 钩子');
    assert.ok(a.guards.length >= 1, 'apply 必须注册 ctx.tools.guard 终局护栏');

    const doc = fs.readFileSync(path.join(PLUGIN_ROOT, 'docs', 'ARCHITECTURE.md'), 'utf8');
    assert.ok(/13\s*个模型工具/.test(doc), 'ARCHITECTURE.md 必须明确写出「13 个模型工具」');
    assert.ok(/14\s*(?:个)?斜杠命令/.test(doc), 'ARCHITECTURE.md 必须明确写出「14 个斜杠命令」');
    for (const t of EXPECTED_MODEL_TOOLS) {
      assert.ok(doc.includes(`\`${t}\``), `ARCHITECTURE.md 工具表缺少 ${t}`);
    }
    for (const c of EXPECTED_COMMANDS) {
      assert.ok(doc.includes(`\`/${c}\``), `ARCHITECTURE.md 命令表缺少 /${c}`);
    }
  });

  test('W6 cordis.patch.yml：7 个委派实例仅在 chief 且参数正确，8 preset 无 shell 插件、无 agentOptions、persona 权限块与策略一致', async () => {
    const rp = await importNew('lib/core/role-policy.js');
    const sync = await importNew('scripts/sync-role-policy.mjs');
    const raw = fs.readFileSync(path.join(PLUGIN_ROOT, 'cordis.patch.yml'), 'utf8');
    assert.ok(!raw.includes('agentOptions'), 'cordis.patch.yml 不得硬编码 agentOptions 覆盖用户模型');
    assert.ok(!raw.includes('deepseek-flash') && !raw.includes('deepseek-account'));

    const chunks = patchPresetChunks(raw);
    assert.equal(chunks.length, 8);
    for (const chunk of chunks) {
      const idMatch = chunk.match(/^\s+id:\s*(inkwell-[a-z-]+)\s*$/m);
      assert.ok(idMatch, 'preset 段须含 config.id（inkwell-*）');
      const pid = idMatch[1];
      assert.ok(rp.ROLE_FS_WRITE_SCOPE[pid], `未知角色 preset：${pid}`);

      const pluginIds = [...chunk.matchAll(/^\s+- id:\s*([^\s#]+)\s*$/gm)].map((m) => m[1]);
      const pluginNames = [...chunk.matchAll(/^\s+name:\s*['"]?(@deepseek-ai\/[^\s'"]+)/gm)].map((m) => m[1]);
      for (const p of [...pluginIds, ...pluginNames]) {
        assert.ok(!/(bash|shell|pwsh|powershell|terminal)/i.test(p), `${pid} 不得挂载 shell 类工具插件：${p}`);
      }

      const subagentCount = (chunk.match(/name:\s*['"]?@deepseek-ai\/dsh-tool-subagent/g) || []).length;
      if (pid === 'inkwell-chief') {
        assert.equal(subagentCount, 7, '仅 chief 应挂载 7 个 dsh-tool-subagent 委派工具');
        for (const r of CONTRACT_ROLES) {
          assert.ok(chunk.includes(`toolName: inkwell_${r}`), `chief 缺 toolName inkwell_${r}`);
          assert.ok(chunk.includes(`agentPreset: inkwell-${r}`), `chief 缺 agentPreset inkwell-${r}`);
          assert.ok(chunk.includes(`allowedAgentPresets: [inkwell-${r}]`), `chief 缺 allowedAgentPresets inkwell-${r}`);
        }
        assert.equal((chunk.match(/maxDepth:\s*1/g) || []).length, 7, '7 个委派工具 maxDepth 均须为 1');
      } else {
        assert.equal(subagentCount, 0, `${pid} 不得挂载委派工具（maxDepth=1 扁平委派）`);
      }

      for (const line of sync.patchPolicyLines(pid)) {
        assert.ok(chunk.includes(line), `${pid} persona 缺少策略派生行：${line}`);
      }
    }
  });

  test('W6 7 份契约通过 validateContract，字段与 role-policy 一致，写集/工具越界与编造 skill 字段被校验拒绝', async () => {
    const rp = await importNew('lib/core/role-policy.js');
    const all = validateAllContracts();
    assert.equal(all.length, 7);
    for (const r of all) {
      assert.equal(r.ok, true, `契约 ${r.role} 校验失败：${r.errors.join('；')}`);
    }

    for (const role of CONTRACT_ROLES) {
      const c = loadContractForRole(role);
      assert.ok(c, `缺少契约 ${role}`);
      const pid = `inkwell-${role}`;
      assert.equal(c.preset, pid);
      assert.deepEqual(prefixesOf(c.writes_allowed), prefixesOf(rp.ROLE_WRITE_SCOPE[pid]), `${role} writes_allowed 与逻辑写集不一致`);
      assert.deepEqual(prefixesOf(c.fs_writes_allowed), prefixesOf(rp.ROLE_FS_WRITE_SCOPE[pid]).map((p) => p), `${role} fs_writes_allowed 与 raw fs 写集不一致`);
      assert.deepEqual(prefixesOf(rp.ROLE_FS_WRITE_SCOPE[pid]).map((p) => p), [...rp.ROLE_FS_WRITE_SCOPE[pid]].map(normalizeWritePrefix).sort());
      assert.deepEqual([...c.tools_allowed].sort(), [...rp.ROLE_TOOL_ALLOWLIST[pid]].sort(), `${role} tools_allowed 漂移`);
      for (const prefix of rp.ROLE_FS_WRITE_SCOPE[pid]) {
        const normalizedPrefix = prefix.replace(/\/+$/, '');
        assert.ok(
          rp.ROLE_WRITE_SCOPE[pid].some((w) => normalizedPrefix === w || normalizedPrefix.startsWith(`${w}/`)),
          `${role} raw fs 目录 ${prefix} 必须 ⊆ 逻辑写集`,
        );
      }
      assert.ok(!c.output_contract.required_sections.includes('本次使用的 skill 章节'), `${role} required_sections 不得诱导编造 skill 章节`);
      assert.ok(c.output_contract.required_sections.some((s) => String(s).includes('未读取')), `${role} required_sections 须声明未读取写「未读取」`);
      assert.ok(!JSON.stringify(c.model || {}).includes('deepseek-flash'), `${role} model 不得硬编码 deepseek-flash`);
      assert.ok(!JSON.stringify(c.model || {}).includes('deepseek-account'), `${role} model 不得硬编码 deepseek-account provider`);
    }

    const writer = loadContractForRole('writer');
    assert.ok(validateContract({ ...writer, fs_writes_allowed: ['账本/**'] }).length > 0, 'writer 越界 fs_writes_allowed 必须被拒');
    assert.ok(validateContract({ ...writer, fs_writes_allowed: ['大纲/**'] }).length > 0, 'writer 逻辑外 raw fs 写大纲必须被拒');
    assert.ok(validateContract({ ...writer, tools_allowed: [...writer.tools_allowed, 'inkwell_chapter_commit'] }).length > 0, 'writer 越权工具白名单必须被拒');
    assert.ok(validateContract({ ...writer, writes_allowed: [...writer.writes_allowed, '账本/**'] }).length > 0, 'writer writes_allowed 写账本必须被拒');
    const badSections = JSON.parse(JSON.stringify(writer));
    badSections.output_contract.required_sections = ['本次使用的 skill 章节', '核心要点'];
    assert.ok(validateContract(badSections).length > 0, '诱导编造 skill 章节必须被 validateContract 拒绝');
  });

  test('W6 must_read 本地必读真实存在、外部 skill 未安装如实标 installed:false 且派单块禁止编造', async () => {
    const emptySkills = tempDir('inkwell-empty-skills-');
    for (const role of CONTRACT_ROLES) {
      const c = loadContractForRole(role);
      const refs = resolveMustReadRefs(c, { skillsRoots: [emptySkills] });
      for (const l of refs.local) {
        assert.equal(l.exists, true, `${role} 本地必读文件不存在：${l.file}`);
        assert.ok(fs.existsSync(l.absPath), `绝对路径不存在：${l.absPath}`);
      }
      for (const e of refs.external) {
        assert.equal(e.installed, false, `在空 skillsRoots 下外部 skill ${e.skill} 不得误判为已安装`);
      }
      if (refs.external.length > 0) {
        const block = buildContractDispatchBlock(c, { skillsRoots: [emptySkills] });
        assert.ok(block.includes('严禁编造'), `${role} 派单块须含严禁编造外部 skill 内容提示`);
        assert.ok(block.includes('未安装'), `${role} 派单块须如实标注外部 skill 未安装`);
        assert.ok(block.includes('raw fs 可写目录'), `${role} 派单块须写明 raw fs 可写目录`);
      }
    }
    const archRefs = resolveMustReadRefs(loadContractForRole('architect'), { skillsRoots: [emptySkills] });
    assert.ok(archRefs.local.some((l) => l.file === 'references/hero-journey.md' && l.exists), 'architect 必读 references/hero-journey.md 必须本地存在');
  });

  test('W6 guardWriteIntent/guardRoleScope 真相源保护与角色 raw fs 写集和 role-policy 对齐', async () => {
    const rp = await importNew('lib/core/role-policy.js');
    const root = makeProject();
    const writerExec = (rel) => ({ name: 'write', arguments: { path: path.join(root, rel) }, agent: { session: 'sess-parity-writer' } });
    const presetSvc = { presetForSession: () => 'inkwell-writer' };

    assert.ok(typeof entryNs.guardWriteIntent === 'function');
    assert.ok(typeof entryNs.guardRoleScope === 'function');
    for (const truthRel of ['chapters/chapter-01.md', '大纲/细纲_第001章.md', '设定/world.md', '账本/state.json', '墨井/ledger/state.json']) {
      const deny = entryNs.guardWriteIntent(writerExec(truthRel), {}, root);
      assert.ok(typeof deny === 'string' && deny.length > 0, `真相源 ${truthRel} 必须被 guardWriteIntent 拦截`);
    }
    for (const okRel of ['.inkwell/staging/chapter-01.md', '.inkwell/work/writer/notes.md']) {
      assert.equal(entryNs.guardWriteIntent(writerExec(okRel), {}, root), null, `${okRel} 非真相源不应被真相源守卫拦截`);
      assert.equal(entryNs.guardRoleScope(writerExec(okRel), {}, root, null, presetSvc), null, `${okRel} 在 writer raw fs 范围内`);
    }
    assert.ok(typeof entryNs.guardRoleScope(writerExec('参考资料/other.md'), {}, root, null, presetSvc) === 'string', 'writer 不得 raw fs 写 scout 专属目录');
    assert.ok(typeof entryNs.guardRoleScope(writerExec('.inkwell/work/architect/plan.md'), {}, root, null, presetSvc) === 'string', 'writer 不得 raw fs 写 architect 专属 work 目录');

    assert.equal(rp.canRoleRawFsWrite(root, 'inkwell-writer', path.join(root, '.inkwell/staging/a.md')), true);
    assert.equal(rp.canRoleRawFsWrite(root, 'inkwell-lint', path.join(root, 'chapters/chapter-01.md')), false);
  });

  test('W6 doctor.js 与 index.runDoctor 共用实现：正常字段超集、partial 显示名、配置损坏与账本损坏均 fail-closed 可见', async () => {
    const doctor = await importNew('lib/core/doctor.js');
    assert.equal(typeof doctor.runDoctor, 'function');
    assert.equal(typeof doctor.formatDoctor, 'function');

    const root = makeProject();
    const report = await doctor.runDoctor(root, { pluginConfig: {} });
    assert.equal(report.contracts.total, 7);
    assert.equal(report.contracts.passed, 7);
    assert.equal(report.gateScripts.allPresent, true);
    assert.ok(report.gateScripts.files.some((f) => (typeof f === 'string' ? f : f.name) === 'wordcount_core.js'));
    assert.deepEqual(report.skills.family, report.skills.storySkillsFamily, 'skills.family 与 storySkillsFamily 应一致');
    assert.equal(typeof report.skills.family.installed, 'number');
    assert.equal(typeof report.skills.family.missing, 'number');
    assert.equal(report.ledger.corrupt, false);

    const viaIndex = await entryNs.runDoctor(root, {});
    assert.equal(viaIndex.contracts.total, report.contracts.total);
    assert.equal(viaIndex.gateScripts.allPresent, report.gateScripts.allPresent);

    const cfgFile = path.join(root, '墨井', 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ outlineContractStrict: true, heroJourneyRequired: false }), 'utf8');
    const partialReport = await doctor.runDoctor(root, { pluginConfig: {} });
    assert.equal(partialReport.config.profile, 'partial');
    assert.equal(partialReport.config.profileLabel, '自定义（细纲阻断·阶段提醒）');
    const partialText = doctor.formatDoctor(partialReport, '');
    assert.ok(partialText.includes('自定义（细纲阻断·阶段提醒）'), 'formatDoctor 必须展示 profileLabel 而非裸 partial');

    fs.writeFileSync(cfgFile, '{"strict":', 'utf8');
    const badCfg = await doctor.runDoctor(root, { pluginConfig: {} });
    assert.ok(badCfg.config.fileError, '配置损坏时 config.fileError 必须非空');
    assert.equal(badCfg.healthy, false, '配置损坏时 healthy 必须为 false');
    assert.ok(doctor.formatDoctor(badCfg, '').includes('配置损坏警告'), '配置损坏时 formatDoctor 必须显著告警');

    fs.rmSync(cfgFile, { force: true });
    const mirrorDir = path.join(root, '墨井', 'ledger', 'mirror');
    fs.mkdirSync(mirrorDir, { recursive: true });
    fs.writeFileSync(path.join(mirrorDir, 'state.json'), '{"revision":', 'utf8');
    const badLedger = await doctor.runDoctor(root, { pluginConfig: {} });
    assert.equal(badLedger.ledger.corrupt, true, 'state.json 损坏时 ledger.corrupt 必须为 true');
    assert.ok(doctor.formatDoctor(badLedger, '').includes('账本状态损坏警告'), '账本损坏时 formatDoctor 必须显著告警');
  });
});
