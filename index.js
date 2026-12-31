/**
 * 墨井 · DSH 插件入口（宿主侧接线）。
 * 所有实例状态放在 apply 闭包内的 runtime（WeakMap 按 ctx 索引），禁止跨实例/跨项目串根。
 * 业务逻辑在 lib/（宿主无关），模型工具在 execute 内做会话根与角色自鉴权。
 * 人类裁决只经 CLI / 斜杠命令通道（作者签发 issueAuthorAck，by='author'）；模型永不自批：
 * decision_record 只写 by='model' 提案审计，memory_propose 只写角色提案区。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, PROFILE_LABELS } from './lib/core/config.js';
import { decisionsLogger } from './lib/core/logger.js';
import { ErrorCodes, InkwellError, toErrorPayload } from './lib/core/errors.js';
import { inkwellPaths, classifyWriteTarget } from './lib/core/paths.js';
import { toPosix, assertRealInside, isInside, resolveRealPath } from './lib/core/fs-safe.js';
import { writeFileAtomic } from './lib/core/fs-atomic.js';
import {
  LEGACY_GUARD_TRUTH_DIRS, ROLE_TOOL_ALLOWLIST, canRoleRawFsWrite, classifyControlTarget,
  isProtectedControlFile, normalizeRelPath, checkStagingOwnership,
} from './lib/core/role-policy.js';
import {
  execArgsOf, extractTargetPaths, guardShellCommand, resolveRoleIdCore, resolveSessionRole,
  resolveEffectiveRoleId, sessionKeyOf, sessionCwdOf, toolNameOf, classifyToolKind,
  validatePluginConfig, canonicalRoot, resolveToolProjectRoot, optionalService, guardReadIntent,
  isInkwellProjectRoot, isProtectedFileAlias, buildSkillReadPolicy, collectSkillRoots,
} from './lib/core/project-context.js';
import { issueAuthorAck, findingFingerprint, sha256Hex } from './lib/core/ack-store.js';
import { initProject } from './lib/core/init-project.js';
import { StoryCli } from './lib/story-cli/api.js';
import { evaluate, applyAck, loadAcks } from './lib/gates/chain.js';
import { buildGateInput } from './lib/gates/gate-input.js';
import { inspectStructure } from './lib/gates/structure-gate.js';
import { chapterNumberFromName } from './lib/story/hero-journey.js';
import { commit } from './lib/ledger/commit.js';
import { submitChapter } from './lib/ledger/submit.js';
import { getPromotedRecord, listCandidates, loadCandidate, snapshotBeforeOverwrite } from './lib/ledger/candidates.js';
import { readState, readDeltaDraft } from './lib/ledger/delta.js';
import { diffMirror } from './lib/ledger/oh-mirror.js';
import { isStoryProject, listChapters } from './lib/ledger/story-project.js';
import { listRecords, newRecordId, validateRecord } from './lib/memory/store.js';
import { writeProposal } from './lib/memory/proposal-inbox.js';
import { createProposal } from './lib/core/proposal-service.js';
import { vaultDir, listVaultNotes, rebuildVaultIndex, writeVaultNote, withdrawVaultNote } from './lib/memory/vault.js';
import { searchVault, buildVaultIndexBlock } from './lib/memory/retrieval.js';
import { searchRecords } from './lib/memory/keyword.js';
import { buildTriggerBlock } from './lib/memory/inject.js';
import { projectForRole } from './lib/memory/views.js';
import { buildDepGraph } from './lib/context/dep-graph.js';
import { packTaskPackage } from './lib/context/packer.js';
import { runDoctor as runCoreDoctor, formatDoctor as formatCoreDoctor } from './lib/core/doctor.js';
import { runUiBridge } from './lib/ui/bridge.js';
import { presentationMetaForTool } from './lib/ui/tool-meta.js';
import { prepareChapterRun, recordCandidateAndReview, commitApprovedRun, buildDelta, listRuns, loadRun } from './lib/orchestrator/pipeline.js';
import { roleSkillAllowlist, resolveGenreStyleInfo } from './lib/orchestrator/contracts.js';
import {
  DELEGATION_TOOLS, DelegationCoordinator, DelegationTracker, listDelegationRuns,
  buildDelegatedPrompt, chapterFromDispatchPrompt,
} from './lib/orchestrator/delegate.js';
import { runChapterLoop } from './lib/orchestrator/chapter-loop.js';
import { Dispatcher, parseSubagentResult } from './lib/orchestrator/dispatcher.js';
import { parseReviewReceipt, groundReviewFindings } from './lib/plugin/review-protocol.js';

// 优先用宿主的 defineTool；宿主包不可解析时用本地等价实现降级。
let defineTool;
try { ({ defineTool } = await import('@deepseek-ai/dsh-tools')); } catch { ({ defineTool } = await import('./lib/core/define-tool.js')); }
let HostHarnessError = null;
try {
  ({ HarnessError: HostHarnessError } = await import('@deepseek-ai/dsh-error'));
} catch {
  try { ({ HarnessError: HostHarnessError } = await import('@deepseek-ai/dsh-llm')); } catch { /* 本地单测/CLI 兜底 */ }
}

const guardInfo = (code = 'INKWELL_GUARD_DENIED') => ({ name: 'InkwellGuardError', code });

/** 解析本次派单实际生效的题材样式包相对路径（配置 > story.md sub-genre > 通用长篇回退）。 */
function resolvedGenreRel(root, cfg) {
  try {
    const info = resolveGenreStyleInfo(root, (cfg && cfg.genreStyle) || null, {
      skillsRoots: collectSkillRoots({ projectRoot: root }),
    });
    return (info && info.rel) || null;
  } catch { return null; }
}

export const name = 'dsh-inkwell';
export const inject = ['tools', 'systemPrompt', 'commands', 'skills'];

/** 模型可见工具名清单（与 ROLE_TOOL_ALLOWLIST 各角色并集严格一致）。 */
export const MODEL_TOOLS = Object.freeze([
  'inkwell_doctor', 'inkwell_context_pack', 'inkwell_gate_check', 'inkwell_structure_report',
  'inkwell_submit_chapter', 'inkwell_memory_search', 'inkwell_memory_propose', 'inkwell_decision_record',
  'inkwell_chapter_commit', 'inkwell_submit_outline', 'inkwell_submit_setting',
  'inkwell_run_chapter', 'inkwell_review_submit',
]);

/** 斜杠命令注册表（14 个，每个接独立真实业务 handler）。 */
export const COMMANDS = Object.freeze([
  { name: 'inkwell', description: '墨井总入口：显示当前作品、账本修订号与待裁决候选稿' },
  { name: 'inkwell-doctor', description: '墨井体检：技能、story CLI、门禁脚本与账本状态' },
  { name: 'inkwell-structure', description: '墨井结构体检：十二阶段覆盖度与逐章阶段卡问题' },
  { name: 'inkwell-init', description: '墨井开书：建立 story 项目与墨井目录' },
  { name: 'inkwell-write', description: '墨井写第N章：写前闸检查并装配本章任务包（写作用稿交写手或提交草稿）' },
  { name: 'inkwell-review', description: '墨井审校：对草稿跑统一门禁与所附审校回执，进入候选区待作者裁决' },
  { name: 'inkwell-ledger', description: '墨井账本：读取账本修订号、delta 结果摘要与派生镜像一致性' },
  { name: 'inkwell-clues', description: '墨井伏笔：本章依赖伏笔看板与待回收线索' },
  { name: 'inkwell-memory', description: '墨井记忆：按角色投影只读检索记忆记录（写入随账本事务生效）' },
  { name: 'inkwell-resume', description: '墨井恢复：跨会话重建最近运行、待裁决候选稿与下一步指令' },
  { name: 'inkwell-ack', description: '墨井作者放行：作者本人对指定候选稿或章节签发放行凭据（须给 --reason 理由）' },
  { name: 'inkwell-commit', description: '墨井作者提交：晋升已获放行的候选稿并执行账本提交事务' },
  { name: 'inkwell-cancel', description: '墨井取消派单租约：按章号或 runId 释放并尝试中断对应子代理（--all 释放全部）' },
  { name: 'inkwell-runs', description: '墨井运行态：列出当前活跃派单租约与最近委派留痕（含契约注入与回执校验结果）' },
]);

/** 静态宪法：文本恒定，保护 provider 的 KV cache。 */
const CONSTITUTION_TEXT = [
  '【墨井 · 铁律】',
  '1. 唯一真相源是 story 项目。剧情事实一律回账本取，记忆层只是索引，不是真相。',
  '2. 所有写入口共用一条判定链，没有旁路。真相源目录只能经墨井工具写入。',
  '3. 你只能登记 findings 与提案，不能自己批自己的提案。采纳永远是作者的动作。',
  '4. 写手只写正文，不写账本。账本写入只由记忆与账本管理员执行。',
  '5. 汇报用白话，不出现字段名、脚本名与内部代号。',
  '6. 记忆有四视：世界事实、角色信念、叙事进展、假想续写。写手只见前两者；设计类记忆只对策划与验收角色开放。',
  '7. 结构看英雄之旅十二阶段（细纲阶段卡），场景内因果与转折按麦基标准验收；阶段名不进正文。',
  '8. 预算省略必须让作者看见。',
].join('\n');

/** 实例级 runtime（按 ctx 隔离，不跨实例共享可变状态）。 */
const RUNTIMES = new WeakMap();

export function getRuntime(ctx) {
  return RUNTIMES.get(ctx) || null;
}

/** 解析发起工具调用的角色（防伪造：有 exec.agent 时只查会话 preset 服务）。 */
export function resolveRoleId(exec, ctx = null, presetService = null) {
  return resolveRoleIdCore(exec, presetService || optionalService(ctx, 'agentPresets') || null);
}

function resolveUnderRoot(projectRoot, raw, exec = null) {
  if (!raw || typeof raw !== 'string') return null;
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(projectRoot, raw);
  return exec && exec.agent ? assertRealInside(projectRoot, abs, { allowNonExistent: true }) : abs;
}

function safeRealTarget(projectRoot, abs) {
  try { return { realAbs: resolveRealPath(abs), realRoot: resolveRealPath(projectRoot) }; } catch {
    return { realAbs: abs, realRoot: projectRoot };
  }
}

function inferProjectRootFromTarget(abs) {
  let cur = path.dirname(path.resolve(abs));
  for (let i = 0; i < 16; i += 1) {
    if (fs.existsSync(path.join(cur, '墨井')) || fs.existsSync(path.join(cur, 'story.md'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function underAnyDir(abs, root, dirs) {
  const rel = toPosix(path.relative(root, abs));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return dirs.some((d) => rel === d || rel.startsWith(`${d}/`));
}

/** 原始写意图守卫（真相源 + 控制文件 + shell 旁路）。返回拒绝原因字符串或 null。 */
export function guardWriteIntent(exec, config = {}, projectRoot) {
  const kind = classifyToolKind(toolNameOf(exec));
  if (kind !== 'write' && kind !== 'shell') return null;
  const root = path.resolve(projectRoot || process.cwd());
  const args = execArgsOf(exec);
  if (exec && exec.agent) {
    const skillRoots = collectSkillRoots({ projectRoot: root });
    for (const raw of extractTargetPaths(exec)) {
      const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
      if (skillRoots.some((sr) => isInside(abs, sr))) {
        return `技能目录（${raw}）只读，墨井角色禁止 raw 写入；如需修改技能请由作者在技能工具中操作。`;
      }
    }
  }
  if (kind === 'shell') {
    // 插件装在 profile 根上是全局的；守卫只在 story 项目内生效，避免干扰普通代码仓库。
    if (!isInkwellProjectRoot(root)) return null;
    if (exec && exec.agent) return '墨井角色会话禁止直接调用 shell/terminal 工具；请在受控工具中执行，或由作者在终端操作。';
    return guardShellCommand(args.command || args.cmd || args.script || '', root, { proseDir: config && config.proseDir });
  }
  for (const raw of extractTargetPaths(exec)) {
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    const effectiveRoot = isInside(abs, root) ? root : (inferProjectRootFromTarget(abs) || root);
    if (!isInkwellProjectRoot(effectiveRoot)) continue;
    const { realAbs, realRoot } = safeRealTarget(effectiveRoot, abs);
    const clsLex = classifyWriteTarget(effectiveRoot, abs, config || {});
    const clsReal = classifyWriteTarget(realRoot, realAbs, config || {});
    const ctrlLex = classifyControlTarget(effectiveRoot, abs);
    const ctrl = ctrlLex.blocked ? ctrlLex : classifyControlTarget(realRoot, realAbs);
    if (ctrl.blocked) {
      return `${ctrl.reason || '受保护控制文件禁止原始写入'}（仅作者本人可通过 inkwell CLI 或 /inkwell-ack、/inkwell-commit 操作；模型不得 raw 写入）。`;
    }
    if (clsLex.blocked || clsReal.blocked) {
      const rel = clsLex.relative || clsReal.relative || toPosix(path.relative(effectiveRoot, abs));
      return `真相源目录/文件（${rel}）只能经墨井工具写入：`
        + '正文请用 inkwell_submit_chapter，细纲请用 inkwell_submit_outline，设定/角色请用 inkwell_submit_setting。'
        + '请先把草稿写到 .inkwell/staging/。';
    }
    if (isProtectedFileAlias(effectiveRoot, abs, config || {}) || isProtectedFileAlias(realRoot, realAbs, config || {})) {
      return `目标路径 ${toPosix(path.relative(effectiveRoot, abs))} 是受保护文件（真相源/控制文件）的硬链接别名，按 fail-closed 拒绝写入。`;
    }
    if (exec.agent) {
      try { assertRealInside(effectiveRoot, abs, { allowNonExistent: true }); } catch (err) {
        return `目标路径经真实路径解析越出项目根（${err && err.message ? err.message : String(err)}），按 fail-closed 拒绝。`;
      }
    }
  }
  return null;
}

/** 角色 raw fs 写集守卫（read 与非写工具不拦截；真相源/控制文件交给 guardWriteIntent）。 */
export function guardRoleScope(exec, config = {}, projectRoot, ctx = null, presetService = null) {
  if (classifyToolKind(toolNameOf(exec)) !== 'write') return null;
  const root = path.resolve(projectRoot || process.cwd());
  if (!isInkwellProjectRoot(root)) return null;
  const targets = extractTargetPaths(exec);
  if (targets.length === 0) return null;
  const roleId = resolveRoleId(exec, ctx, presetService);
  for (const raw of targets) {
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    const { realAbs, realRoot } = safeRealTarget(root, abs);
    const inLegacyTruth = underAnyDir(abs, root, LEGACY_GUARD_TRUTH_DIRS) || underAnyDir(realAbs, realRoot, LEGACY_GUARD_TRUTH_DIRS);
    if (inLegacyTruth || isProtectedControlFile(root, abs) || classifyControlTarget(root, abs).blocked) continue;
    if (!roleId) {
      if (exec && exec.agent) return `角色 unknown 未能通过会话服务确认，拒绝写入项目路径 ${toPosix(path.relative(root, abs))}（最小权限原则）。`;
      continue;
    }
    let escaped = false;
    if (exec && exec.agent) {
      try { assertRealInside(root, abs, { allowNonExistent: true }); } catch { escaped = true; }
    }
    if (escaped || !canRoleRawFsWrite(root, roleId, abs)) {
      return `角色 ${roleId} 无权写入该路径（${toPosix(path.relative(root, abs))}）；raw fs 仅限本角色专属工作区与草稿暂存区，真相源请用墨井受控工具。`;
    }
    if (roleId) {
      const rel = toPosix(path.relative(root, abs));
      const own = checkStagingOwnership(roleId, rel);
      if (!own.ok) {
        try {
          decisionsLogger(root).write({ kind: 'staging-ownership-denied', at: new Date().toISOString(), roleId, path: rel });
        } catch { /* 审计失败不阻断拒绝 */ }
        return own.reason;
      }
    }
  }
  void config;
  return null;
}

const READ_ONLY_INKWELL_TOOLS = new Set([
  'inkwell_doctor', 'inkwell_structure_report', 'inkwell_gate_check', 'inkwell_memory_search', 'inkwell_context_pack',
]);

/** 统一的钩子访问判定（fail-closed 由调用处捕获异常实现）。 */
function runGuardChecks(exec, config, root, ctx) {
  const toolName = toolNameOf(exec);
  if (exec && exec.agent && config && config.scoutWebEnabled === false
    && resolveSessionRole(exec, ctx) === 'inkwell-scout'
    && /^(web_|browse|fetch|search_web)/i.test(String(toolName || ''))) {
    return '资料考据员联网已关闭（config.scoutWebEnabled=false）；请作者在设置中开启后再联网检索。';
  }
  if (config && config._fileError && classifyToolKind(toolName) !== 'read' && !READ_ONLY_INKWELL_TOOLS.has(toolName)) {
    return `墨井配置文件损坏（${config._fileError}），按 fail-closed 拒绝工具执行；请先修复 墨井/config.json。`;
  }
  return guardWriteIntent(exec, config, root) || guardRoleScope(exec, config, root, ctx)
    || guardReadIntent(exec, config, root, ctx, null, resolveSkillReadPolicy(ctx));
}

/** 从宿主 skills 服务与对齐的技能根集合生成批准根（不可用时回退本机默认技能根），按角色契约生成只读例外策略。 */
function resolveSkillReadPolicy(ctx) {
  const runtime = RUNTIMES.get(ctx);
  const projectRoot = runtime && runtime.lastRoot ? runtime.lastRoot : null;
  if (runtime && runtime.skillPolicy && runtime.skillPolicy.ctx === ctx && runtime.skillPolicy.projectRoot === projectRoot) {
    return runtime.skillPolicy.policy;
  }
  const roots = collectSkillRoots({ ctx, runtime, projectRoot });
  const policy = buildSkillReadPolicy(roots, roleSkillAllowlist());
  if (runtime) runtime.skillPolicy = { ctx, projectRoot, policy };
  return policy;
}

function resolveHookRoot(exec, runtime, ctx) {
  let root = null;
  const key = sessionKeyOf(exec);
  if (key && runtime.sessionBindings.has(key)) root = runtime.sessionBindings.get(key);
  if (!root) {
    const cwd = sessionCwdOf(exec, ctx);
    if (cwd) root = cwd;
    else if (exec && exec.agent) {
      const targets = extractTargetPaths(exec);
      if (targets.length > 0) {
        const abs = path.resolve(targets[0]);
        root = inferProjectRootFromTarget(abs) || path.dirname(abs);
      }
    }
  }
  if (root && runtime) runtime.lastRoot = root;
  return root || path.resolve(process.cwd());
}

async function getStoryCli(root, runtime) {
  const key = canonicalRoot(root);
  if (runtime.storyCliCache.has(key)) {
    const cached = runtime.storyCliCache.get(key);
    runtime.storyCliCache.delete(key);
    runtime.storyCliCache.set(key, cached);
    return cached;
  }
  const promise = StoryCli.create({ projectRoot: key, force: false }).catch((err) => {
    runtime.storyCliCache.delete(key);
    throw err;
  });
  runtime.storyCliCache.set(key, promise);
  while (runtime.storyCliCache.size > 32) runtime.storyCliCache.delete(runtime.storyCliCache.keys().next().value);
  return promise;
}

/** 体检报告（纯查询，不修改任何共享状态）。 */
export async function runDoctor(projectRoot, pluginConfig = {}) {
  return runCoreDoctor(projectRoot, { pluginConfig });
}

const formatDoctor = formatCoreDoctor;

function formatStructure(report) {
  if (!report || !report.exists) {
    return ['结构体检：没有大纲目录。', '先让架构师产出 大纲/细纲_第NNN章.md（front matter 带 hero_journey 阶段卡），再复查。'].join('\n');
  }
  const lines = [
    `结构体检：${report.outlineDir}`,
    `细纲 ${report.total} 份｜有合法阶段卡 ${report.declared} 份｜非法/损坏 ${report.invalidDeclared || 0} 份｜未声明 ${report.undeclared.length} 份｜十二阶段覆盖 ${report.coverage.covered}/12`,
  ];
  if (report.coverage.missing.length > 0) lines.push(`缺阶段：${report.coverage.missing.map((m) => `${m.order}.${m.label}`).join('、')}`);
  if (report.coverage.regressions.length > 0) lines.push(`阶段倒序：${report.coverage.regressions.map((r) => `${r.from}→${r.to}`).join('、')}`);
  for (const item of report.invalidItems || []) {
    lines.push(`- 第 ${item.chapter ?? '?'} 章（${item.relFile || item.file}）：阶段卡非法或不可读（${item.reason}）`);
  }
  for (const c of report.chapters) {
    const blocking = c.findings.filter((f) => f.gate === 'blocking').length;
    lines.push(`- 第 ${c.chapter ?? '?'} 章 ${c.label}（${c.order}/12）：${blocking > 0 ? '阻断' : c.findings.length > 0 ? '提示' : '通过'}`);
    for (const f of c.findings) lines.push(`    · ${f.issue}`);
  }
  if (report.undeclared.length > 0) lines.push(`未声明阶段：${report.undeclared.map((u) => `第 ${u.chapter ?? '?'} 章`).join('、')}`);
  lines.push(report.ready ? '结论：结构层就绪。' : '结论：结构层未就绪，先补阶段卡再开写。');
  return lines.join('\n');
}

function formatGate(result) {
  const lines = [`判定：${result.verdict}`];
  if (result.localFailure) lines.push('本地门禁失败（fail-closed），禁止晋升或落盘。');
  if (!result.findings || result.findings.length === 0) lines.push('无问题。');
  else {
    lines.push(`共 ${result.findings.length} 条：`);
    for (const f of result.findings) {
      lines.push(`- [${f.severity}/${f.gate}] ${f.ruleId} ${f.location || ''}`);
      lines.push(`  问题：${f.issue}`);
      if (f.evidence) lines.push(`  原文：${String(f.evidence).slice(0, 120)}`);
      if (f.fix) lines.push(`  建议：${f.fix}`);
      if (Array.isArray(f.reviewers) && f.reviewers.length > 0) lines.push(`  审校：${f.reviewers.join('+')}`);
      if (f.acked) lines.push(`  已放行：${f.ackReason}`);
    }
  }
  if (result.inputSummary) lines.push(`输入摘要：${JSON.stringify(result.inputSummary)}`);
  return lines.join('\n');
}

function formatFindingsBrief(findings, limit = 12) {
  const list = Array.isArray(findings) ? findings.filter(Boolean) : [];
  const unacked = list.filter((f) => !f.acked && (f.gate === 'blocking' || f.gate === 'review_required'));
  const show = (unacked.length > 0 ? unacked : list).slice(0, limit);
  if (show.length === 0) return '未放行项：无';
  const lines = show.map((f) => `- [${f.gate || f.severity || 'info'}] ${f.ruleId || 'UNKNOWN'}${Array.isArray(f.reviewers) && f.reviewers.length > 0 ? `（审校：${f.reviewers.join('+')}）` : ''}：${f.issue || f.reason || ''}`);
  if (unacked.length > show.length) lines.push(`  …另有 ${unacked.length - show.length} 条未列出`);
  return lines.join('\n');
}

function formatCommitResult(res) {
  if (!res) return '提交未返回结果。';
  if (res.ok && res.status === 'committed') return res.text || `已提交第 ${res.chapter} 章，账本修订号 ${res.revision}。`;
  const lines = [`提交未完成：状态 ${res.status || 'failed'}`];
  if (res.reason) lines.push(`原因：${res.reason}`);
  if (res.findings && res.findings.length > 0) lines.push(formatFindingsBrief(res.findings));
  if (res.status === 'awaiting_author') {
    lines.push('下一步：作者本人审阅后执行 /inkwell-ack --candidate ' + (res.candidateId || '<候选ID>') + ' --all --reason "你的放行理由"，再执行 /inkwell-commit。');
  }
  return lines.join('\n');
}

/** 工具 output 契约：结构化 object schema + 兼容 render(value) 与 render(args, value) 两种签名。 */
function normalizeValueSpec(spec, allowRequired = false) {
  if (!spec || typeof spec !== 'object') return spec;
  const out = {};
  for (const [k, v] of Object.entries(spec)) if (k !== 'required') out[k] = v;
  if (allowRequired && spec.required === true) out.required = true;
  if (out.type === 'object') {
    if (typeof out.additionalProperties !== 'boolean') out.additionalProperties = true;
    if (out.properties) {
      const props = {};
      for (const [pk, pv] of Object.entries(out.properties)) props[pk] = normalizeValueSpec(pv, true);
      out.properties = props;
    }
  } else if (out.type === 'array' && out.items) out.items = normalizeValueSpec(out.items, false);
  else if (Array.isArray(out.oneOf)) out.oneOf = out.oneOf.map((b) => normalizeValueSpec(b, false));
  return out;
}

function normalizeParametersSpec(parameters = {}) {
  const out = {};
  for (const [k, v] of Object.entries(parameters || {})) out[k] = normalizeValueSpec(v, true);
  return out;
}

function toLosslessJson(value, seen = new WeakSet()) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? value : null;
  if (Array.isArray(value)) {
    if (seen.has(value)) return null;
    seen.add(value);
    const arr = value.map((v) => {
      const item = toLosslessJson(v, seen);
      return item === undefined ? null : item;
    });
    seen.delete(value);
    return arr;
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return {};
    seen.add(value);
    const obj = {};
    for (const [k, v] of Object.entries(value)) {
      const item = toLosslessJson(v, seen);
      if (item !== undefined) obj[k] = item;
    }
    seen.delete(value);
    return obj;
  }
  return undefined;
}

function makeToolOutput() {
  return {
    schema: { type: 'object', additionalProperties: true },
    render(a, b) {
      const value = b === undefined ? a : b;
      const text = value && typeof value.text === 'string' && value.text.length > 0
        ? value.text : JSON.stringify(value === undefined ? {} : value, null, 2);
      return [{ type: 'text', text: text || '{}' }];
    },
  };
}

/** 模型调用自鉴权：只认会话 preset 角色查 ROLE_TOOL_ALLOWLIST；非模型调用返回 null。 */
function assertModelToolAccess(toolName, exec, ctx) {
  if (!exec || !exec.agent) return null;
  const roleId = resolveSessionRole(exec, ctx);
  const allow = roleId ? ROLE_TOOL_ALLOWLIST[roleId] : null;
  if (!roleId || !Array.isArray(allow) || !allow.includes(toolName)) {
    throw new InkwellError(
      ErrorCodes.TOOL_ACCESS_DENIED,
      `角色 ${roleId || 'unknown'} 无权调用模型工具 ${toolName}（工具自鉴权按会话角色白名单 fail-closed）。`,
      { tool: toolName, roleId: roleId || 'unknown' },
    );
  }
  return roleId;
}

function controlledWriteTruthFile(root, rel, content, exec, roleId, kindLabel) {
  const abs = path.resolve(root, rel);
  if (!isInside(abs, root) || abs === root) throw new InkwellError(ErrorCodes.PATH_DENIED, `目标路径越出项目根：${rel}`);
  assertRealInside(root, abs, { allowNonExistent: true });
  if (typeof content !== 'string' || content.trim() === '') {
    throw new InkwellError(ErrorCodes.PATH_DENIED, `${kindLabel}内容 content 不能为空（fail-closed）`);
  }
  if (exec && exec.agent) {
    const prop = createProposal(root, {
      title: `${kindLabel}提案：${rel}`,
      reason: `模型经 ${exec.name || '受控工具'} 提交，待作者审阅确认`,
      by: 'model', roleId: roleId || null,
      targets: [{ path: rel, content }],
    });
    return {
      ok: true, status: 'proposed', proposalId: prop.proposalId, proposalSha256: prop.proposalSha256,
      target: null, relPath: rel, sha256: null, snapshot: null,
      text: `已生成${kindLabel}提案（真相源文件未改动）：${prop.proposalId}\n目标：${rel}\n请作者在「方案提案」中审阅并批准。`,
    };
  }
  const snapshot = snapshotBeforeOverwrite(root, abs);
  writeFileAtomic(abs, content, 'utf8');
  const sha = sha256Hex(fs.readFileSync(abs));
  try {
    decisionsLogger(root).write({
      kind: 'controlled-truth-write', toolKind: kindLabel, roleId: roleId || 'unknown',
      by: exec && exec.agent ? 'model' : 'caller', relPath: rel, sha256: sha,
      snapshot: snapshot ? toPosix(path.relative(root, snapshot)) : null, at: new Date().toISOString(),
    });
  } catch { /* 审计写失败不回滚已原子落盘的文件 */ }
  return {
    ok: true, status: 'written', target: abs, relPath: rel, sha256: sha, snapshot: snapshot || null,
    text: `已通过受控工具写入${kindLabel}：${rel}\n`
      + `写入路径：${abs}\n`
      + (snapshot ? `旧版本已留不可变快照：${snapshot}\n` : '首次写入（无旧版本需快照）。\n')
      + `SHA256：${sha}`,
  };
}

function buildTools(runtime, ctx) {
  const defineToolSpec = typeof defineTool === 'function' ? defineTool : null;
  const buildToolWithSpec = (opts) => defineToolSpec({
    ...opts,
    parameters: normalizeParametersSpec(opts.parameters),
    ...(opts.output ? {
      output: {
        ...opts.output,
        presentationMeta: typeof opts.output.presentationMeta === 'function'
          ? opts.output.presentationMeta : (args, value) => presentationMetaForTool(opts.name, args, value),
      },
    } : {}),
    async execute(args, exec) {
      try {
        return toLosslessJson(await opts.execute(args, exec));
      } catch (err) {
        // 宿主 tool/result 仅对 HarnessError 保留 {name,code}；把墨井业务错误包装为宿主错误，
        // 让前端/审计能从 error.info.code 区分 TOOL_ACCESS_DENIED / CONFIG_INVALID 等。
        if (HostHarnessError && err instanceof InkwellError && !(err instanceof HostHarnessError)) {
          const wrapped = new HostHarnessError(err.message, err.code || 'INKWELL_ERROR', { cause: err });
          wrapped.name = err.name || 'InkwellError';
          if (err.details !== undefined) wrapped.details = err.details;
          throw wrapped;
        }
        throw err;
      }
    },
  });
  const output = makeToolOutput();
  const commonProjectParam = { type: 'string', required: false, description: 'story 项目根（会话绑定后不可越出）' };
  const tool = (name, description, parameters, execute) => buildToolWithSpec({ name, description, parameters: { projectRoot: commonProjectParam, ...parameters }, output, execute });
  const roleOrArg = (args, exec, toolName) => (exec && exec.agent
    ? assertModelToolAccess(toolName, exec, ctx)
    : (args.roleId || 'inkwell-chief'));

  return [
    tool('inkwell_doctor', '墨井体检：报告技能状态、story 命令行工具的绝对路径与版本、story-skills 家族完整性、门禁脚本副本清单、角色契约校验与账本状态。只报告不安装。', {}, async (args = {}, exec = {}) => {
      const root = resolveToolProjectRoot(args, exec, runtime, ctx);
      runtime.lastRoot = root;
      const report = await runCoreDoctor(root, { pluginConfig: runtime.pluginConfig, skillRoots: resolveSkillReadPolicy(ctx).roots });
      return { ok: true, report, projectRoot: root, text: formatDoctor(report, '') };
    }),

    tool('inkwell_context_pack', '按依赖图与 token 预算装配单章任务包，返回任务包文本、实际 token 用量与省略项。', {
      chapter: { type: 'number', required: true, description: '章号' },
      budgetTokens: { type: 'number', required: false, description: '任务包 token 上限，默认 12000' },
      roleId: { type: 'string', required: false, description: '目标角色，默认 inkwell-writer（模型调用以会话角色为准）' },
    }, async (args = {}, exec = {}) => {
      const root = resolveToolProjectRoot(args, exec, runtime, ctx);
      const config = loadConfig(root, runtime.pluginConfig);
      const graph = buildDepGraph(root, args.chapter);
      const effectiveRole = resolveEffectiveRoleId(exec, args, ctx) || args.roleId || 'inkwell-writer';
      const packed = packTaskPackage({
        projectRoot: root, depGraph: graph, budgetTokens: args.budgetTokens || config.taskPackBudgetTokens,
        records: listRecords(root), config,
        roleId: exec.agent ? (resolveEffectiveRoleId(exec, {}, ctx) || 'inkwell-writer') : effectiveRole,
      });
      const vaultIndex = buildVaultIndexBlock(vaultDir(runtime.dshHome, runtime.pluginConfig.preferenceVaultDir), { projectId: root, roleId: effectiveRole });
      const text = [
        `任务包（${packed.tokens} / ${packed.budget} tokens${packed.withinBudget ? '' : '，超预算'}）`,
        packed.omissions.length > 0 ? `省略：${packed.omissions.join('；')}` : '省略：无',
        '',
        vaultIndex.count > 0 ? `${vaultIndex.text}\n` : '',
        packed.text,
      ].filter((x) => x !== '').join('\n');
      return {
        ok: true, chapter: Number(args.chapter), roleId: effectiveRole, tokens: packed.tokens, budget: packed.budget,
        withinBudget: Boolean(packed.withinBudget), omissions: packed.omissions || [],
        preferences: vaultIndex.count, packText: text, packedText: packed.text, text,
      };
    }),

    tool('inkwell_gate_check', '只跑判定链并返回结果（不落盘）。用于预检与自检；模型不能据此自行放行。', {
      chapterPath: { type: 'string', required: true, description: '待检查的正文文件路径' },
      outlinePath: { type: 'string', required: false, description: '本章细纲路径' },
      chapter: { type: 'number', required: false, description: '章号' },
      mode: { type: 'string', required: false, description: 'append 或 revision' },
      forCommit: { type: 'boolean', required: false, description: '是否按提交事务口径启用 continuity / clues 步骤（默认 false）' },
    }, async (args = {}, exec = {}) => {
      const root = resolveToolProjectRoot(args, exec, runtime, ctx);
      const config = loadConfig(root, runtime.pluginConfig);
      const cli = await getStoryCli(root, runtime);
      // 安全约束：绝不把 args.stepOverrides 透传给 buildGateInput（防模型注入门禁步骤桩）
      const input = buildGateInput({
        projectRoot: root, chapterPath: resolveUnderRoot(root, args.chapterPath, exec),
        chapter: args.chapter !== undefined ? args.chapter : undefined,
        mode: args.mode === 'revision' ? 'revision' : 'append', forCommit: args.forCommit === true,
        config, storyCli: cli,
        overrides: { outlinePath: args.outlinePath ? resolveUnderRoot(root, args.outlinePath, exec) || undefined : undefined, strict: config.strict },
      });
      const result = await evaluate(input);
      return {
        ok: true, verdict: result.verdict, localFailure: Boolean(result.localFailure), findings: result.findings || [],
        canPromote: result.canPromote, canCommit: result.canCommit, coverageComplete: result.coverageComplete !== false,
        unavailableSteps: result.unavailableSteps || [], stepStatuses: result.stepStatuses || {},
        steps: result.steps || [], inputSummary: result.inputSummary || null,
        contentSha256: result.contentSha256 || null, text: formatGate(result),
      };
    }),

    tool('inkwell_structure_report', '全书结构体检（只读）：十二阶段覆盖度、缺哪些阶段、阶段倒序、逐章阶段卡问题与未声明章节。不改文件，也不放行任何门禁。', {
      required: { type: 'boolean', required: false, description: '按「必须声明」口径判缺失；省略时跟随当前结构档' },
    }, async (args = {}, exec = {}) => {
      const root = resolveToolProjectRoot(args, exec, runtime, ctx);
      const config = loadConfig(root, runtime.pluginConfig);
      const report = inspectStructure({
        projectRoot: root, required: args.required ?? config.heroJourneyRequired, maxStageJump: config.heroMaxStageJump,
      });
      return { ok: true, report, text: formatStructure(report) };
    }),

    tool('inkwell_submit_chapter', '提交正文候选：跑完整判定链，把草稿保存进候选区返回 candidateId 与 awaiting_author；正文落盘与账本推进仅由作者确认后的提交事务完成。', {
      chapter: { type: 'number', required: true, description: '章号' },
      stagingPath: { type: 'string', required: true, description: '草稿文件路径（.inkwell/staging 下）' },
      mode: { type: 'string', required: false, description: 'append（默认）或 revision' },
    }, async (args = {}, exec = {}) => {
      assertModelToolAccess('inkwell_submit_chapter', exec, ctx);
      const root = resolveToolProjectRoot(args, exec, runtime, ctx);
      const config = loadConfig(root, runtime.pluginConfig);
      if (config.collaborationMode === 'author-draft' && exec && exec.agent) {
        throw new InkwellError(ErrorCodes.TOOL_ACCESS_DENIED,
          '当前协作模式为「作者起草」：模型不得代写并提交正文候选，请由作者自行起草后经 /inkwell-review 进入候选区。');
      }
      const cli = await getStoryCli(root, runtime);
      const result = await submitChapter({
        projectRoot: root, chapter: args.chapter, stagingPath: resolveUnderRoot(root, args.stagingPath, exec),
        mode: args.mode === 'revision' ? 'revision' : 'append', config, storyCli: cli,
      });
      const text = result.status === 'awaiting_author'
        ? [
          `候选已保存：${result.candidateId}（${result.verdict === 'pass' ? '门禁通过，待作者确认提交' : '存在待裁决项'}）`,
          (result.findings && result.findings.length > 0)
            ? formatGate({ verdict: result.verdict || 'review', findings: result.findings }) : '',
          '请如实向作者汇报候选编号与待裁决项；正文落盘与账本推进只由作者本人确认提交完成。',
        ].filter(Boolean).join('\n')
        : [
          `候选未生成：${result.reason || result.status}`,
          (result.findings && result.findings.length > 0)
            ? formatGate({ verdict: result.verdict || 'block', findings: result.findings }) : '',
        ].filter(Boolean).join('\n');
      return {
        ok: Boolean(result.ok), status: result.status || (result.ok ? 'submitted' : 'rejected'), verdict: result.verdict,
        target: result.target || null, candidateId: result.candidateId || null, candidateSha256: result.candidateSha256 || null,
        findings: result.findings || [], inputSummary: result.inputSummary || null, reason: result.reason || '', text,
      };
    }),

    tool('inkwell_memory_search', '检索记忆记录（按发起者会话角色投影四视可见性，未知角色只见最小公开视图）。', {
      query: { type: 'string', required: true, description: '检索文本' },
      mode: { type: 'string', required: false, description: 'any / all / none' },
      any: { type: 'array', items: { type: 'string' }, required: false, description: '任一命中词' },
      all: { type: 'array', items: { type: 'string' }, required: false, description: '必须全部命中' },
      none: { type: 'array', items: { type: 'string' }, required: false, description: '命中即排除' },
      limit: { type: 'number', required: false, description: '返回条数上限' },
      roleId: { type: 'string', required: false, description: '按角色可见性过滤（仅非模型直连调用生效）' },
    }, async (args = {}, exec = {}) => {
      const root = resolveToolProjectRoot(args, exec, runtime, ctx);
      const effectiveRole = resolveEffectiveRoleId(exec, args, ctx);
      const records = projectForRole(listRecords(root), effectiveRole);
      const rules = {
        any: Array.isArray(args.any) ? args.any : [],
        all: Array.isArray(args.all) ? args.all : [],
        none: Array.isArray(args.none) ? args.none : [],
      };
      if (!rules.any.length && !rules.all.length && !rules.none.length && args.query) rules.any = [String(args.query)];
      const hits = searchRecords(records, rules, { limit: args.limit || 20 });
      const vaultHits = searchVault(vaultDir(runtime.dshHome, runtime.pluginConfig.preferenceVaultDir), args.query, {
        projectId: root, roleId: resolveEffectiveRoleId(exec, args, ctx), topK: Math.min(8, args.limit || 20),
      });
      const text = [
        ...(hits.length === 0 ? ['无命中记忆。'] : hits.map((h) => `- [${h.record.scope.level}${h.record.scope.value ? `:${h.record.scope.value}` : ''}] ${h.record.assertion}`)),
        ...vaultHits.map((v) => `- [偏好:${v.note.scope}] [[${v.note.id}]] ${v.note.body.trim().slice(0, 240)}（命中：${(v.why.matched || []).join('、') || '索引'}）`),
      ].join('\n');
      return {
        ok: true, count: hits.length,
        hits: hits.map((h) => ({ id: h.record.id, assertion: h.record.assertion, kind: h.record.kind, scope: h.record.scope })),
        preferences: vaultHits.map((v) => ({ id: v.note.id, title: v.note.title, score: v.score, why: v.why, text: v.note.body.trim().slice(0, 400) })),
        text,
      };
    }),

    tool('inkwell_memory_propose', '提出一条记忆提案（写入受保护提案收件箱，绝不直接写正式记忆库；须由作者显式裁决后才可入库）。', {
      record: { type: 'object', required: true, description: '记忆记录对象（符合 fact-record schema，须带来源 source）' },
      chapter: { type: 'number', required: false, description: '关联章号' },
      roleId: { type: 'string', required: false, description: '提案归属角色（仅非模型调用生效）' },
    }, async (args = {}, exec = {}) => {
      const roleId = roleOrArg(args, exec, 'inkwell_memory_propose');
      const root = resolveToolProjectRoot(args, exec, runtime, ctx);
      const record = { ...(args.record || {}) };
      if (!record.id) record.id = newRecordId();
      if (!record.status) record.status = 'active';
      if (!record.valid_from) record.valid_from = new Date().toISOString().slice(0, 10);
      const safeRole = String(roleId || 'unknown').replace(/[^a-z0-9-]/gi, '') || 'unknown';
      const saved = writeProposal(root, {
        record, roleId: safeRole, chapter: args.chapter,
        by: exec && exec.agent ? 'model' : 'caller',
      });
      return {
        ok: true, status: 'proposed', proposalId: saved.proposalId, proposalFile: saved.proposalFile,
        proposalSha256: saved.proposalSha256, recordId: record.id,
        text: `已保存记忆提案（未写入正式记忆库，须由作者显式裁决后入库）：${saved.proposalId}`,
      };
    }),

    tool('inkwell_decision_record', '登记模型对某条待裁决项的建议（仅作模型提案留痕，不代表作者裁决，也不会写入放行凭据）。', {
      decisionId: { type: 'string', required: true, description: '裁决对象标识' },
      accept: { type: 'boolean', required: true, description: '模型建议是否采纳' },
      reason: { type: 'string', required: false, description: '建议理由' },
    }, async (args = {}, exec = {}) => {
      const root = resolveToolProjectRoot(args, exec, runtime, ctx);
      decisionsLogger(root).write({
        kind: 'model-proposal', decisionId: args.decisionId, accept: Boolean(args.accept),
        reason: args.reason || '', by: 'model', at: new Date().toISOString(),
      });
      return {
        ok: true, status: 'recorded', by: 'model', ackWritten: false,
        text: '已记录模型提案（by=model），采纳与放行须由作者裁决（模型永不自批）。',
      };
    }),

    tool('inkwell_chapter_commit', '受控章节账本提交（模型仅限主编/keeper 且目标稿已晋升、哈希一致并通过门禁复核；支持传 runId/candidateId 走两阶段提交）。', {
      chapter: { type: 'number', required: false, description: '章号' },
      candidateId: { type: 'string', required: false, description: '候选稿 ID（两阶段提交）' },
      runId: { type: 'string', required: false, description: '运行 ID（两阶段提交）' },
      expectedRevision: { type: 'number', required: false, description: '期望账本修订号（乐观并发校验）' },
      delta: { type: 'object', required: false, description: 'chapter-delta 对象（缺省时由工具构造并校验）' },
      resultSummary: { type: 'string', required: false, description: '本章结果摘要（构造 delta 时使用）' },
    }, async (args = {}, exec = {}) => {
      assertModelToolAccess('inkwell_chapter_commit', exec, ctx);
      const root = resolveToolProjectRoot(args, exec, runtime, ctx);
      const config = loadConfig(root, runtime.pluginConfig);
      const cli = await getStoryCli(root, runtime);
      if (args.candidateId || args.runId) {
        const res = await commitApprovedRun({
          projectRoot: root, runId: args.runId, candidateId: args.candidateId,
          chapter: args.chapter !== undefined ? Number(args.chapter) : undefined,
          expectedRevision: args.expectedRevision, delta: args.delta,
          resultSummary: args.resultSummary || args.summary, storyCli: cli, config,
        });
        return { ...res, text: res.text || formatCommitResult(res) };
      }
      const chapterNum = Number(args.chapter ?? (args.delta && args.delta.chapter));
      if (!Number.isInteger(chapterNum) || chapterNum < 1) {
        return { ok: false, status: 'failed', reason: '缺少有效章号（chapter）', text: '提交未执行：缺少有效章号（chapter）。' };
      }
      const effFile = path.join(root, config.proseDir || 'chapters', `chapter-${String(chapterNum).padStart(2, '0')}.md`);
      const promoted = getPromotedRecord(root, chapterNum);
      const effSha = fs.existsSync(effFile) ? sha256Hex(fs.readFileSync(effFile)) : null;
      if (!promoted || !promoted.sha256 || !effSha || promoted.sha256 !== effSha) {
        const msg = `第 ${chapterNum} 章生效稿未经晋升记录核验（或晋升后字节被改动），拒绝直接账本提交；请先经候选晋升流程。`;
        return { ok: false, status: 'gate_blocked', verdict: 'block', reason: msg, text: `提交未通过：${msg}` };
      }
      let delta = args.delta || null;
      if (!delta) {
        try {
          delta = buildDelta(root, chapterNum, {
            resultSummary: args.resultSummary || args.summary, expectedStateRevision: args.expectedRevision,
            draftText: fs.readFileSync(effFile, 'utf8'), config,
          });
        } catch (err) {
          return { ok: false, status: 'failed', reason: err.message, text: `构造提交 delta 失败：${err.message}` };
        }
      }
      try {
        const result = await commit({ projectRoot: root, delta, storyCli: cli, config });
        const text = result.ok
          ? [
            `账本已提交：第 ${result.chapter} 章`, `修订号：${result.revision}`,
            `派生镜像：${result.mirrorConsistent ? '与账本一致' : `有 ${result.mirrorDifferences.length} 处偏差`}`,
            `抽取记忆：${result.memory.written.length} 条（冲突 ${result.memory.conflicts.length} 条）`,
          ].join('\n')
          : `账本提交未成功：${result.reason || '未知原因'}`;
        return { ok: Boolean(result.ok), status: result.ok ? 'committed' : 'failed', revision: result.revision, memory: result.memory, committed: result, text };
      } catch (err) {
        if (err && err.code === ErrorCodes.GATE_BLOCKED) {
          const reason = `提交门禁复核未通过：${err.message}`;
          return {
            ok: false, status: 'gate_blocked', verdict: (err.details && err.details.verdict) || 'review',
            errorCode: err.code, findings: (err.details && err.details.findings) || [], reason,
            text: `${reason}\n${formatFindingsBrief((err.details && err.details.findings) || [])}`,
          };
        }
        return { ok: false, status: 'failed', errorCode: err && err.code, reason: err.message, text: `账本提交失败：${err.message}` };
      }
    }),

    tool('inkwell_submit_outline', '受控提交细纲到大纲/ 目录（仅架构师或主编可调；覆盖已有细纲前自动留不可变旧字节快照）。', {
      targetPath: { type: 'string', required: false, description: '相对路径，须以 大纲/ 开头且以 .md 结尾' },
      chapter: { type: 'number', required: false, description: '章号（未给 targetPath 时据此定位 大纲/细纲_第NNN章.md）' },
      content: { type: 'string', required: true, description: '细纲 Markdown 全文（含 front matter 阶段卡）' },
      roleId: { type: 'string', required: false, description: '角色（仅非模型调用生效）' },
    }, async (args = {}, exec = {}) => {
      const roleId = roleOrArg(args, exec, 'inkwell_submit_outline');
      if (!['inkwell-architect', 'inkwell-chief'].includes(roleId)) {
        throw new InkwellError(ErrorCodes.TOOL_ACCESS_DENIED, `角色 ${roleId} 无权提交细纲（仅 inkwell-architect / inkwell-chief 可调）。`, { roleId });
      }
      const root = resolveToolProjectRoot(args, exec, runtime, ctx);
      const chapterNum = Number(args.chapter);
      const defaultRel = Number.isInteger(chapterNum) && chapterNum >= 1 ? `大纲/细纲_第${String(chapterNum).padStart(3, '0')}章.md` : null;
      const rel = normalizeRelPath(args.targetPath || args.path || args.filePath || defaultRel);
      if (!rel || !rel.startsWith('大纲/') || rel === '大纲/' || !rel.toLowerCase().endsWith('.md')) {
        throw new InkwellError(ErrorCodes.PATH_DENIED, `细纲目标路径必须位于 大纲/ 下且为 .md 文件：${args.targetPath || ''}`);
      }
      return controlledWriteTruthFile(root, rel, args.content ?? args.body, exec, roleId, '细纲');
    }),

    tool('inkwell_submit_setting', '受控提交设定/角色卡（架构师写 设定/，角色设计师写 characters/ 或 设定/角色/，主编可写二者；覆盖前自动留旧字节快照）。', {
      targetPath: { type: 'string', required: false, description: '相对路径（按角色限制子目录）' },
      content: { type: 'string', required: true, description: '设定或角色卡 Markdown 全文' },
      roleId: { type: 'string', required: false, description: '角色（仅非模型调用生效）' },
    }, async (args = {}, exec = {}) => {
      const roleId = roleOrArg(args, exec, 'inkwell_submit_setting');
      const allowedPrefixes = {
        'inkwell-architect': ['设定'], 'inkwell-characterizer': ['characters', '设定/角色'], 'inkwell-chief': ['设定', 'characters'],
      }[roleId];
      if (!allowedPrefixes) {
        throw new InkwellError(ErrorCodes.TOOL_ACCESS_DENIED, `角色 ${roleId} 无权提交设定/角色卡（仅架构师、角色设计师、主编可按各自目录提交）。`, { roleId });
      }
      const root = resolveToolProjectRoot(args, exec, runtime, ctx);
      const rel = normalizeRelPath(args.targetPath || args.path || args.filePath);
      if (!rel || !rel.toLowerCase().endsWith('.md') || !allowedPrefixes.some((p) => rel.startsWith(`${p}/`))) {
        throw new InkwellError(
          ErrorCodes.PATH_DENIED,
          `角色 ${roleId} 的设定提交路径越出允许目录（${allowedPrefixes.join('、')}/）：${args.targetPath || ''}`,
          { roleId, allowedPrefixes },
        );
      }
      return controlledWriteTruthFile(root, rel, args.content ?? args.body, exec, roleId, '设定/角色卡');
    }),

    tool('inkwell_run_chapter', '受控编排整章流水线（S0–S10）：经宿主子代理服务按角色派单写作/审校并跑统一门禁，受 maxRevisionRounds / maxRunMinutes / maxDelegationPromptBytes 预算约束；宿主不提供子代理编排能力时返回 SUBAGENT_UNAVAILABLE 并给出自由派单降级指引（绝不绕过门禁）。', {
      chapter: { type: 'number', required: true, description: '章号（≥1）' },
      mode: { type: 'string', required: false, description: 'append（默认）或 revision' },
      revisionRound: { type: 'number', required: false, description: '当前修订轮次（用于 maxRevisionRounds 预算）' },
      outlinePath: { type: 'string', required: false, description: '可选细纲路径（相对项目根或绝对路径）' },
      stagingPath: { type: 'string', required: false, description: '可选既有草稿路径（跳过写手派单）' },
      runId: { type: 'string', required: false, description: '恢复已有运行的提交步骤' },
      roleId: { type: 'string', required: false, description: '非会话调用时的角色标识（默认 inkwell-chief）' },
    }, async (args = {}, exec = {}) => {
      const roleId = roleOrArg(args, exec, 'inkwell_run_chapter');
      if (roleId !== 'inkwell-chief') {
        throw new InkwellError(ErrorCodes.TOOL_ACCESS_DENIED, `角色 ${roleId} 无权调用受控编排（仅主编可用）。`, { roleId });
      }
      const root = resolveToolProjectRoot(args, exec, runtime, ctx);
      runtime.lastRoot = root;
      const chapter = Number(args.chapter);
      if (!Number.isInteger(chapter) || chapter < 1) {
        return { ok: false, code: 'BAD_ARGUMENT', errors: ['chapter 必须是 ≥1 的整数'], text: '受控编排未启动：chapter 必须是 ≥1 的整数。' };
      }
      const subagents = optionalService(ctx, 'subagents') || (ctx && ctx.subagents) || null;
      const parent = exec && exec.agent ? exec.agent : null;
      if (!subagents || typeof subagents.startActivation !== 'function' || !parent) {
        const guidance = '当前宿主无法直接启动受控子代理：请改由主编用宿主子代理工具按角色自由派单（writer / continuity / lint），审校完成后用 inkwell_review_submit 提交回执，再用 inkwell_gate_check 与 inkwell_submit_chapter 走门禁；不要跳过门禁或替作者放行。';
        return { ok: false, code: 'SUBAGENT_UNAVAILABLE', guidance, text: `受控编排不可用（SUBAGENT_UNAVAILABLE）。${guidance}` };
      }
      const config = loadConfig(root, runtime.pluginConfig);
      const auditCtl = (kind, payload) => {
        try { decisionsLogger(root).write({ kind, at: new Date().toISOString(), ...payload }); } catch { /* ignore */ }
      };
      const memoryBlockForRole = (roleId) => {
        try {
          const records = listRecords(root);
          if (!Array.isArray(records) || records.length === 0) return '';
          const triggerBudget = Number.isFinite(config.triggerBlockBytes) ? config.triggerBlockBytes : 2048;
          const totalBudget = Number.isFinite(config.memoryBudgetBytes) ? config.memoryBudgetBytes : 8192;
          const res = buildTriggerBlock(records, {}, {
            roleId,
            topK: Number.isFinite(config.triggerBlockTopK) ? config.triggerBlockTopK : 4,
            budgetBytes: Math.min(triggerBudget, totalBudget),
          });
          return res && res.hitCount > 0 ? res.text : '';
        } catch { return ''; }
      };
      const roleIdForPreset = new Map(Object.entries(DELEGATION_TOOLS).map(([tool, role]) => [role, tool]));
      const blocksToText = (blocks) => (Array.isArray(blocks) ? blocks : []).map((b) => {
        if (typeof b === 'string') return b;
        if (b && typeof b === 'object' && typeof b.text === 'string') return b.text;
        return '';
      }).filter(Boolean).join('\n');
      const controlledSubagents = Object.create(subagents);
      controlledSubagents.startActivation = async (req) => {
        const presetId = String((req && req.agentPreset) || '');
        const toolName = roleIdForPreset.get(presetId) || '';
        const dispatchChapter = chapterFromDispatchPrompt(req && req.label);
        const lease = toolName
          ? runtime.delegation.acquire(root, {
            chapter: toolName === 'inkwell_writer' ? (dispatchChapter ?? chapter) : null,
            toolName,
          })
          : null;
        const nextReq = req && Array.isArray(req.prompt)
          ? { ...req, prompt: req.prompt.map((b) => (b && typeof b === 'object' ? { ...b } : b)) }
          : req;
        if (lease) {
          const roleId = DELEGATION_TOOLS[toolName];
          let memoryBlock = '';
          try { memoryBlock = memoryBlockForRole(roleId); } catch (err) {
            auditCtl('memory-block-failed', { leaseId: lease.id, roleId, message: (err && err.message ? err.message : String(err)) });
          }
          let promptBytes = 0;
          let contractInjected = false;
          let memoryBlockBytes = 0;
          if (nextReq && Array.isArray(nextReq.prompt)) {
            const firstTextIdx = nextReq.prompt.findIndex((b) => b && typeof b === 'object' && typeof b.text === 'string');
            if (firstTextIdx >= 0) {
              const originalText = nextReq.prompt[firstTextIdx].text;
              const merged = [originalText, memoryBlock].filter(Boolean).join('\n\n');
              nextReq.prompt[firstTextIdx].text = merged;
              memoryBlockBytes = Buffer.byteLength(memoryBlock || '', 'utf8');
              promptBytes = Buffer.byteLength(merged, 'utf8');
              contractInjected = originalText.includes('【角色契约与输入要求（派单器自动附加，优先遵守）】');
            }
          }
          runtime.delegation.update(root, lease.id, {
            contractInjected, contractBlockBytes: 0, memoryBlockBytes, genreStyle: resolvedGenreRel(root, config), promptBytes,
          });
        }
        let activation;
        try {
          activation = await subagents.startActivation(nextReq);
        } catch (err) {
          if (lease) lease.release({ reason: 'controlled-start-error', outcome: 'error' });
          throw err;
        }
        if (!lease || !activation || typeof activation !== 'object') return activation;
        const settle = (result) => {
          try {
            const stopReason = result && result.stopReason !== undefined ? result.stopReason : 'completed';
            let outcome = 'ok';
            if (/abort|interrupt|cancel|user/i.test(String(stopReason))) outcome = 'interrupted';
            else if (/timeout|timed/i.test(String(stopReason))) outcome = 'timeout';
            else if (/error|fail|exception/i.test(String(stopReason)) || stopReason !== 'completed') outcome = 'error';
            let receiptValid = null;
            let receiptErrors = [];
            const text = blocksToText(result && (result.output || result.lastAssistantMessage));
            const roleId = lease.roleId || (toolName ? DELEGATION_TOOLS[toolName] : '');
            if (outcome === 'ok' && (roleId === 'inkwell-continuity' || roleId === 'inkwell-lint')) {
              const parsed = parseReviewReceipt(text);
              receiptValid = Boolean(parsed && parsed.ok === true);
              if (!receiptValid) {
                receiptErrors = [String((parsed && (parsed.failureReason || parsed.reason)) || '审校回执解析失败')];
                outcome = 'receipt-invalid';
              }
            } else if (outcome === 'ok' && roleId === 'inkwell-writer' && text) {
              const parsed = parseSubagentResult({ output: result.output, text, stopReason });
              receiptValid = Boolean(parsed && parsed.ok === true && parsed.structured);
              if (!receiptValid) {
                receiptErrors = (parsed && Array.isArray(parsed.errors) && parsed.errors.length > 0) ? parsed.errors : ['写手回执解析失败'];
                outcome = 'receipt-invalid';
              }
            }
            lease.release({ reason: 'subagent-end', outcome, receiptValid, receiptErrors });
          } catch { /* ignore */ }
        };
        return {
          ...activation,
          result: Promise.resolve(activation.result).then(
            (result) => { settle(result); return result; },
            (err) => { lease.release({ reason: 'controlled-error', outcome: 'error' }); throw err; },
          ),
        };
      };
      const dispatcher = new Dispatcher({
        subagents: controlledSubagents, parent, maxParallel: config.maxParallel, timeoutMs: 600000, config,
      });
      let res;
      try {
        res = await runChapterLoop({
          projectRoot: root,
          chapter,
          mode: args.mode === 'revision' ? 'revision' : 'append',
          revisionRound: Number.isInteger(args.revisionRound) ? args.revisionRound : undefined,
          outlinePath: typeof args.outlinePath === 'string' && args.outlinePath.trim() ? args.outlinePath.trim() : undefined,
          stagingPath: typeof args.stagingPath === 'string' && args.stagingPath.trim() ? args.stagingPath.trim() : undefined,
          runId: typeof args.runId === 'string' && args.runId.trim() ? args.runId.trim() : undefined,
          config, dispatcher,
        });
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
        return { ok: false, code: 'ORCHESTRATION_FAILED', error: message, text: `受控编排异常终止：${message}（未写入正文或账本）。` };
      }
      const code = (res && res.code) || (res && res.status === 'NEEDS_HUMAN' ? 'NEEDS_HUMAN' : null);
      const runOut = {
        ok: Boolean(res && res.ok), status: res && res.status, code,
        chapter, runId: res && res.runId, candidateId: res && res.candidateId,
        verdict: res && res.verdict || null,
        findings: (res && Array.isArray(res.findings)) ? res.findings : [],
        reason: res && res.reason || '',
        at: res && res.at || null,
        result: res,
        text: `受控编排第 ${chapter} 章：status=${res && res.status || 'unknown'}${code ? `，code=${code}` : ''}${res && res.reason ? `；${res.reason}` : ''}`,
      };
      return runOut;
    }),

    tool('inkwell_review_submit', '受控收录审校回执：解析 continuity/lint 回执 JSON 并核对证据能在候选稿中逐字命中，合并进候选门禁结论；格式非法返回 RECEIPT_INVALID，证据不接地返回 EVIDENCE_UNGROUNDED（均不写入任何状态）。', {
      chapter: { type: 'number', required: true, description: '章号（≥1）' },
      candidatePath: { type: 'string', required: false, description: '候选稿或草稿路径（相对项目根或绝对路径）' },
      candidateId: { type: 'string', required: false, description: '候选 ID（缺省取该章最新 awaiting_author 候选）' },
      runId: { type: 'string', required: false, description: '可选运行 ID（用于更新运行状态）' },
      reviews: { type: 'array', required: true, description: '审校回执数组：[{reviewer:"continuity"|"lint", receipt: 回执对象或JSON文本}]' },
      roleId: { type: 'string', required: false, description: '非会话调用时的角色标识（默认 inkwell-chief）' },
    }, async (args = {}, exec = {}) => {
      const roleId = roleOrArg(args, exec, 'inkwell_review_submit');
      if (roleId !== 'inkwell-chief') {
        throw new InkwellError(ErrorCodes.TOOL_ACCESS_DENIED, `角色 ${roleId} 无权提交审校回执（仅主编汇总提交）。`, { roleId });
      }
      const root = resolveToolProjectRoot(args, exec, runtime, ctx);
      runtime.lastRoot = root;
      const chapter = Number(args.chapter);
      if (!Number.isInteger(chapter) || chapter < 1) {
        return { ok: false, code: 'BAD_ARGUMENT', errors: ['chapter 必须是 ≥1 的整数'], text: '审校回执未收录：chapter 必须是 ≥1 的整数。' };
      }
      const reviews = Array.isArray(args.reviews) ? args.reviews : null;
      if (!reviews || reviews.length === 0) {
        return { ok: false, code: 'BAD_ARGUMENT', errors: ['reviews 必须是非空数组'], text: '审校回执未收录：reviews 必须是非空数组。' };
      }
      // 先校验回执格式（RECEIPT_INVALID 不依赖候选稿是否存在），再做候选定位与证据 grounding。
      const invalid = [];
      const parsedItems = [];
      for (let i = 0; i < reviews.length; i += 1) {
        const item = reviews[i] && typeof reviews[i] === 'object' ? reviews[i] : {};
        const reviewer = String(item.reviewer || '').trim();
        if (!['continuity', 'lint'].includes(reviewer)) {
          invalid.push({ index: i, reviewer, reason: '审校角色必须是 continuity 或 lint' });
          continue;
        }
        const raw = item.receipt !== undefined ? item.receipt : item;
        const parsedReceipt = parseReviewReceipt(raw);
        if (!parsedReceipt || parsedReceipt.ok !== true) {
          invalid.push({ index: i, reviewer, reason: (parsedReceipt && (parsedReceipt.failureReason || parsedReceipt.reason)) || '回执格式非法' });
          continue;
        }
        parsedItems.push({ index: i, reviewer, receipt: parsedReceipt.receipt });
      }
      if (invalid.length > 0) {
        return {
          ok: false, code: 'RECEIPT_INVALID', errors: invalid,
          text: `审校回执未收录（RECEIPT_INVALID）：${invalid.map((e) => `${e.reviewer || `#${e.index}`}：${e.reason}`).join('；')}`,
        };
      }
      let draftFile = null;
      if (typeof args.candidatePath === 'string' && args.candidatePath.trim()) {
        draftFile = path.resolve(root, args.candidatePath.trim());
      } else {
        const candidates = listCandidates(root, { chapter });
        const picked = (typeof args.candidateId === 'string' && args.candidateId.trim()
          ? candidates.find((c) => c.candidateId === args.candidateId.trim())
          : null) || candidates.find((c) => c.status === 'awaiting_author') || candidates[0] || null;
        if (picked && picked.candidatePath) draftFile = path.resolve(root, picked.candidatePath);
      }
      if (!draftFile || !fs.existsSync(draftFile) || !fs.statSync(draftFile).isFile()) {
        return {
          ok: false, code: 'CANDIDATE_REQUIRED', errors: ['未找到可核验的候选稿或草稿文件'],
          text: '审校回执未收录：请提供 candidatePath，或先提交候选稿使其处于 awaiting_author。',
        };
      }
      let draftText;
      try {
        draftText = fs.readFileSync(draftFile, 'utf8');
      } catch (err) {
        return { ok: false, code: 'CANDIDATE_REQUIRED', errors: [`候选稿读取失败：${err.message}`], text: '审校回执未收录：候选稿读取失败。' };
      }
      const ungrounded = [];
      const normalizedForPipeline = [];
      for (const item of parsedItems) {
        const grounded = groundReviewFindings(draftText, item.receipt.findings || [], {
          defaultRuleId: `INK-REV-${item.reviewer.toUpperCase()}`, reviewer: item.reviewer,
        });
        const bad = grounded.filter((f) => f && f.unverifiedEvidence === true);
        if (bad.length > 0) {
          for (const f of bad) {
            ungrounded.push({
              index: item.index, reviewer: item.reviewer, ruleId: f.ruleId || null,
              issue: f.issue || '', evidence: f.evidence || '',
              reason: f.groundingNote || '证据无法在被审稿中逐字命中',
            });
          }
          continue;
        }
        normalizedForPipeline.push({ reviewer: item.reviewer, receipt: item.receipt });
      }
      if (ungrounded.length > 0) {
        return {
          ok: false, code: 'EVIDENCE_UNGROUNDED', errors: ungrounded,
          text: `审校回执未收录（EVIDENCE_UNGROUNDED）：${ungrounded.map((e) => `${e.reviewer}${e.ruleId ? `/${e.ruleId}` : ''} 的证据未在稿件中逐字命中`).join('；')}`,
        };
      }
      const config = loadConfig(root, runtime.pluginConfig);
      const storyCli = await getStoryCli(root, runtime).catch(() => null);
      const relDraft = path.relative(root, draftFile).replace(/\\/g, '/');
      let res;
      try {
        res = await recordCandidateAndReview({
          projectRoot: root, chapter, stagingPath: relDraft,
          reviews: normalizedForPipeline, requireReviews: true,
          runId: typeof args.runId === 'string' && args.runId.trim() ? args.runId.trim() : undefined,
          config, storyCli,
        });
      } catch (err) {
        return { ok: false, code: 'REVIEW_SUBMIT_FAILED', error: err && err.message ? err.message : String(err), text: `审校回执收录失败：${err && err.message ? err.message : String(err)}` };
      }
      return {
        ok: Boolean(res && res.ok), status: res && res.status, verdict: res && res.verdict,
        chapter, candidateId: res && res.candidateId, findings: (res && res.findings) || [],
        externalFindings: (res && res.externalFindings) || [],
        text: `审校回执已收录第 ${chapter} 章：status=${res && res.status || 'unknown'}，findings=${((res && res.findings) || []).length}${res && res.reason ? `；${res.reason}` : ''}`,
      };
    }),
  ];
}

// ---------------------------------------------------------------------------
// 斜杠命令参数解析与真实业务 handler（仅供人类在宿主命令入口触发）
// ---------------------------------------------------------------------------

const BOOL_FLAGS = new Set(['all', 'json', 'revision', 'force', 'help']);

function parseCommandArgs(raw, cmdName) {
  let s = String(raw || '').trim();
  const escaped = cmdName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  s = s.replace(new RegExp(`^/?${escaped}(?=\\s|$)`, 'i'), '').trim();
  const tokens = [];
  const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = tokenRe.exec(s)) !== null) tokens.push(m[1] ?? m[2] ?? m[3]);
  const out = { _: [] };
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '--') { out._.push(...tokens.slice(i + 1)); break; }
    if (tok.startsWith('--') && tok.length > 2) {
      const body = tok.slice(2);
      const eq = body.indexOf('=');
      let key;
      let val;
      if (eq >= 0) { key = body.slice(0, eq); val = body.slice(eq + 1); } else {
        key = body;
        const next = tokens[i + 1];
        if (!BOOL_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) { val = next; i += 1; } else val = true;
      }
      if (key === 'rule') {
        if (!Array.isArray(out.rule)) out.rule = out.rule !== undefined ? [out.rule] : [];
        out.rule.push(val);
      } else if (out[key] !== undefined) out[key] = [].concat(out[key], val);
      else out[key] = val;
    } else out._.push(tok);
  }
  return out;
}

function resolveCommandRoot(parsed, invocation, runtime, ctx) {
  const baseCwd = (invocation && invocation.cwd)
    || (invocation && invocation.session && invocation.session.header && invocation.session.header.cwd)
    || (invocation && invocation.session && invocation.session.cwd)
    || sessionCwdOf(invocation, ctx) || process.cwd();
  const explicit = parsed.project || parsed.projectRoot || invocation.projectRoot || (invocation.args && invocation.args.project);
  if (explicit && typeof explicit === 'string') return path.isAbsolute(explicit) ? path.resolve(explicit) : path.resolve(baseCwd, explicit);
  const key = sessionKeyOf(invocation);
  if (key && runtime.sessionBindings.has(key)) return runtime.sessionBindings.get(key);
  return path.resolve(baseCwd);
}

function loadCommandConfig(root, runtime) {
  try { return loadConfig(root, runtime.pluginConfig); } catch { return loadConfig(root, {}); }
}

function commandChapterOf(parsed, fallback = null) {
  const raw = parsed.chapter ?? parsed._?.[0];
  if (raw === undefined || raw === null || raw === true) return fallback;
  const str = String(raw);
  const n = chapterNumberFromName(str) ?? Number(str.replace(/[^\d]/g, ''));
  return Number.isInteger(n) && n >= 1 ? n : null;
}

function buildCommands(runtime, ctx) {
  const handlers = {
    async inkwell(invocation, parsed, root) {
      const config = loadCommandConfig(root, runtime);
      const storyOk = isStoryProject(root);
      let title = '未命名作品';
      try {
        const fmMatch = /^title:\s*(.+)$/m.exec(fs.readFileSync(path.join(root, 'story.md'), 'utf8'));
        if (fmMatch) title = fmMatch[1].trim();
      } catch { /* 尚无 story.md */ }
      const chapters = storyOk ? listChapters(root) : [];
      let revisionText = '0';
      try { revisionText = String(readState(root).revision); } catch (err) { revisionText = `读取失败（${err.message}）`; }
      const awaiting = listCandidates(root, { status: 'awaiting_author' });
      const recentRuns = listRuns(root, { limit: 5 });
      const lines = [
        `墨井总览｜${title}`,
        `项目根：${root}${storyOk ? '' : '（尚未开书，可用 /inkwell-init --dir <目录> --title <书名>）'}`,
        `协作模式：${config.collaborationMode}｜门禁严格度：${config.strict ? '严格' : '宽松'}｜结构档：${PROFILE_LABELS[config._profile] || config._profile}`,
        `已落盘正文章数：${chapters.length}｜账本修订号：${revisionText}`,
        `待作者裁决候选稿：${awaiting.length} 个`,
      ];
      for (const c of awaiting.slice(0, 5)) lines.push(`  - ${c.candidateId}（第 ${c.chapter} 章）`);
      if (recentRuns.length > 0) {
        lines.push('最近写作运行：');
        for (const r of recentRuns) lines.push(`  - ${r.runId}｜第 ${r.chapter} 章｜${r.state}`);
      }
      lines.push('下一步提示：写作用 /inkwell-write <章号>；审草稿用 /inkwell-review --file <路径>；放行与提交由作者本人用 /inkwell-ack、/inkwell-commit。');
      return { kind: 'success', text: lines.join('\n') };
    },

    async 'inkwell-doctor'(invocation, parsed, root) {
      const report = await runDoctor(root, runtime.pluginConfig);
      return { kind: 'success', text: formatDoctor(report, typeof parsed._?.[0] === 'string' ? parsed._[0] : '') };
    },

    async 'inkwell-structure'(invocation, parsed, root) {
      const config = loadCommandConfig(root, runtime);
      const report = inspectStructure({
        projectRoot: root,
        required: parsed.required !== undefined ? parsed.required !== 'false' && parsed.required !== false : config.heroJourneyRequired,
        maxStageJump: config.heroMaxStageJump,
      });
      return { kind: 'success', text: formatStructure(report) };
    },

    async 'inkwell-init'(invocation, parsed, root) {
      const rawDir = parsed.dir || (typeof parsed._?.[0] === 'string' ? parsed._[0] : null) || root;
      const absDir = path.isAbsolute(rawDir) ? path.resolve(rawDir) : path.resolve(root, rawDir);
      const title = (typeof parsed.title === 'string' && parsed.title.trim()) || '未命名作品';
      const res = await initProject({ projectRoot: absDir, dir: absDir, title, pluginConfig: runtime.pluginConfig });
      return { kind: res.ok ? 'success' : 'error', text: `墨井开书\n${res.text}` };
    },

    async 'inkwell-write'(invocation, parsed, root) {
      const chapter = commandChapterOf(parsed, null);
      if (!chapter) return { kind: 'error', text: '请指定章号（例如：/inkwell-write 3 或 /inkwell-write --chapter 3）。斜杠命令本身不替模型写正文。' };
      const config = loadCommandConfig(root, runtime);
      const prep = await prepareChapterRun({
        projectRoot: root, chapter, outlinePath: typeof parsed.outline === 'string' ? parsed.outline : undefined,
        mode: parsed.revision === true || parsed.mode === 'revision' ? 'revision' : 'append',
        allowOverBudget: parsed['allow-over-budget'] === true, config,
      });
      const lines = [`墨井写作准备（第 ${chapter} 章）`, `状态：${prep.status}${prep.runId ? `｜runId：${prep.runId}` : ''}`];
      if (prep.reason) lines.push(`说明：${prep.reason}`);
      if (prep.taskPackagePath) lines.push(`任务包路径：${prep.taskPackagePath}`);
      if (prep.taskPackage) lines.push(`预算：${prep.taskPackage.tokens}/${prep.taskPackage.budget} tokens｜省略项：${(prep.taskPackage.omissions || []).join('；') || '无'}`);
      if (prep.warnings && prep.warnings.length > 0) lines.push(`警告：${prep.warnings.join('；')}`);
      if (prep.findings && prep.findings.length > 0) lines.push(formatFindingsBrief(prep.findings));
      lines.push('下一步：斜杠命令不会自动把任务发给模型。请把上述任务包路径发给墨井主编会话派写手起草，或将草稿写到 .inkwell/staging/ 后用 /inkwell-review 送审。');
      return { kind: prep.ok || prep.status === 'budget_exceeded' ? 'success' : 'error', text: lines.join('\n') };
    },

    async 'inkwell-review'(invocation, parsed, root) {
      const config = loadCommandConfig(root, runtime);
      const run = parsed.run && typeof parsed.run === 'string' ? loadRun(root, parsed.run) : null;
      const chapter = commandChapterOf(parsed, run ? Number(run.chapter) : null);
      const fileArg = parsed.file || parsed.stagingPath || (run && run.draftPath);
      if (!fileArg) return { kind: 'error', text: '请提供草稿路径（--file <路径>）或带草稿的运行 ID（--run <runId>）。' };
      const chapterPath = path.isAbsolute(fileArg) ? path.resolve(fileArg) : path.resolve(root, fileArg);
      if (!fs.existsSync(chapterPath) || !fs.statSync(chapterPath).isFile()) {
        return { kind: 'error', text: `草稿文件不存在或不是普通文件：${fileArg}` };
      }
      const draftChapter = chapter || chapterNumberFromName(path.basename(chapterPath));
      if (!draftChapter) return { kind: 'error', text: `无法从文件名推断章号，请显式提供 --chapter：${fileArg}` };
      const externalReviews = Array.isArray(invocation.reviews) ? invocation.reviews
        : (parsed.reviewsJson && typeof parsed.reviewsJson === 'string' ? JSON.parse(parsed.reviewsJson) : []);
      const requireReviews = invocation.requireReviews === true || Array.isArray(invocation.reviews) || Boolean(parsed.reviewsJson);
      const storyCli = await getStoryCli(root, runtime).catch(() => null);
      const rec = await recordCandidateAndReview({
        projectRoot: root, runId: run ? run.runId : undefined, chapter: draftChapter, stagingPath: chapterPath,
        mode: parsed.mode === 'revision' || parsed.revision === true ? 'revision' : (run && run.mode) || 'append',
        reviews: externalReviews, requireReviews, config, storyCli,
      });
      const lines = [
        `墨井审校报告（第 ${draftChapter} 章）`,
        `结论：${rec.status}｜门禁判定：${rec.verdict || 'unknown'}`,
        rec.candidateId ? `候选编号：${rec.candidateId}（SHA256 ${rec.candidateSha256 || ''}）` : null,
        rec.reason ? `说明：${rec.reason}` : null,
        requireReviews ? '外部审校回执：已按随命令提供的回执逐条核验引文。' : '外部审校回执：未随命令提供，仅跑本地门禁与已附结果（未附的审校结论不代表已通过模型审校）。',
        formatFindingsBrief(rec.findings || []),
        rec.candidateId
          ? `作者处理：修改后重新送审，或本人确认后执行 /inkwell-ack --candidate ${rec.candidateId} --all --reason "你的放行理由"，再执行 /inkwell-commit --candidate ${rec.candidateId}。`
          : '处理建议：按上述阻断原因修订草稿后重新送审。',
      ].filter(Boolean);
      return { kind: rec.status === 'rejected' ? 'error' : 'success', text: lines.join('\n') };
    },

    async 'inkwell-ledger'(invocation, parsed, root) {
      const lines = [];
      let revision = '读取失败';
      let stateError = null;
      try { revision = readState(root).revision; } catch (err) { stateError = err.message; }
      lines.push(`墨井账本：修订号 ${revision}`);
      if (stateError) lines.push(`账本状态异常：${stateError}`);
      const mirror = diffMirror(root);
      lines.push(`派生镜像：${mirror.ok ? '与账本一致' : `存在 ${(mirror.differences || []).length} 处差异（${mirror.reason || '见详情'}）`}`);
      if (!mirror.ok && Array.isArray(mirror.differences) && mirror.differences.length > 0) {
        lines.push(`差异摘要：${mirror.differences.slice(0, 5).map((d) => (typeof d === 'string' ? d : JSON.stringify(d))).join('；')}`);
      }
      const dir = path.join(inkwellPaths(root).ledgerMirror, 'deltas');
      const filterChapter = parsed.chapter !== undefined ? commandChapterOf({ chapter: parsed.chapter }, null) : null;
      const deltaFiles = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^chapter-\d+\.json$/.test(n)).sort() : [];
      const rows = [];
      for (const name of deltaFiles) {
        const ch = Number(/^chapter-(\d+)\.json$/.exec(name)[1]);
        if (filterChapter && ch !== filterChapter) continue;
        const d = readDeltaDraft(root, ch);
        if (d && d.delta) rows.push(`- 第 ${ch} 章（mode=${d.mode || 'append'}，expected_revision=${d.expected_state_revision}）：${d.delta.result || '（无摘要）'}`);
      }
      lines.push(rows.length > 0 ? `已记录章节 delta（${rows.length} 条）：\n${rows.slice(0, 30).join('\n')}` : '尚未有已提交的章节 delta 记录。');
      return { kind: 'success', text: lines.join('\n') };
    },

    async 'inkwell-clues'(invocation, parsed, root) {
      const chapters = listChapters(root);
      const maxCh = chapters.reduce((acc, c) => Math.max(acc, Number(c.fileNumber) || 0), 0);
      const chapter = commandChapterOf(parsed, Math.max(1, maxCh + 1));
      const graph = buildDepGraph(root, chapter);
      const clues = Array.isArray(graph.clues) ? graph.clues : [];
      const lines = [`墨井伏笔看板（第 ${chapter} 章）`, `当前关联伏笔/线索 ${clues.length} 条：`];
      if (clues.length === 0) lines.push('  （当前细纲或上下文未声明关联线索；可补充细纲 front matter 的 clues 字段）');
      for (const c of clues.slice(0, 40)) {
        if (typeof c === 'string') lines.push(`  - ${c}`);
        else lines.push(`  - ${c.id || c.clue_id || '未命名线索'}${c.status ? `［${c.status}］` : ''}${c.summary || c.text ? `：${c.summary || c.text}` : ''}`);
      }
      if (graph.requiredScenes && graph.requiredScenes.length > 0) lines.push(`本章必写场景提示：${graph.requiredScenes.length} 项`);
      return { kind: 'success', text: lines.join('\n') };
    },

    async 'inkwell-memory'(invocation, parsed, root) {
      const posQuery = Array.isArray(parsed._) ? parsed._.filter((x) => typeof x === 'string').join(' ') : '';
      const query = (typeof parsed.query === 'string' ? parsed.query : '') || posQuery;
      if (!query.trim()) {
        return { kind: 'error', text: '请提供检索词（例如：/inkwell-memory 钟楼）。本命令只读检索，写入记忆请随章节提交事务或显式记录提案。' };
      }
      const limit = Number.isFinite(Number(parsed.limit)) && Number(parsed.limit) > 0 ? Number(parsed.limit) : 20;
      const roleId = invocation.agent ? (resolveSessionRole(invocation, ctx) || null) : 'inkwell-chief';
      const records = projectForRole(listRecords(root), roleId);
      const hits = searchRecords(records, { any: [query.trim()] }, { limit });
      const lines = [`墨井记忆检索：关键词「${query.trim()}」命中 ${hits.length} 条（当前视角可见 ${records.length} 条）`];
      if (hits.length === 0) lines.push('无命中记忆。');
      for (const h of hits) lines.push(`- [${h.record.kind}/${h.record.scope.level}] ${h.record.assertion}`);
      return { kind: 'success', text: lines.join('\n') };
    },

    async 'inkwell-resume'(invocation, parsed, root) {
      let revision = '读取失败';
      try { revision = readState(root).revision; } catch { /* ignore */ }
      const runs = listRuns(root, { limit: 5 });
      const awaiting = listCandidates(root, { status: 'awaiting_author' }).slice(0, 10);
      const lines = ['墨井恢复简报（跨会话工作集重建）', `当前账本修订号：${revision}`, `最近运行（${runs.length}）：`];
      for (const r of runs) lines.push(`  - runId=${r.runId}｜第 ${r.chapter} 章｜状态 ${r.state}${r.candidateId ? `｜候选 ${r.candidateId}` : ''}`);
      if (runs.length === 0) lines.push('  （暂无运行记录）');
      lines.push(`待作者裁决候选稿（${awaiting.length}）：`);
      for (const c of awaiting) lines.push(`  - ${c.candidateId}｜第 ${c.chapter} 章`);
      if (awaiting.length === 0) lines.push('  （无待裁决候选稿）');
      lines.push('可复制的下一步指令：');
      const target = awaiting[0];
      if (target) {
        lines.push(`  /inkwell-review --chapter ${target.chapter} --file ${target.candidatePath}`);
        lines.push(`  /inkwell-ack --candidate ${target.candidateId} --all --reason "我已审阅并同意放行"`);
        lines.push(`  /inkwell-commit --candidate ${target.candidateId}`);
      } else if (runs[0]) {
        lines.push(`  /inkwell-review --run ${runs[0].runId} --file ${runs[0].draftPath || '<草稿路径>'}`);
      } else lines.push('  /inkwell-write 1');
      return { kind: 'success', text: lines.join('\n') };
    },

    async 'inkwell-ack'(invocation, parsed, root) {
      const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : '';
      if (!reason) return { kind: 'error', text: '必须提供放行理由（--reason "你的放行理由"）。墨井不代作者编造理由。' };
      const config = loadCommandConfig(root, runtime);
      let targetFile = null;
      let chapter = null;
      let manifest = null;
      if (typeof parsed.candidate === 'string' && parsed.candidate.trim()) {
        try { manifest = loadCandidate(root, parsed.candidate.trim()); } catch (err) { return { kind: 'error', text: `读取候选失败：${err.message}` }; }
        if (!manifest) return { kind: 'error', text: `未找到候选稿：${parsed.candidate}` };
        targetFile = manifest.candidatePath;
        if (typeof targetFile !== 'string' || !isInside(targetFile, root)) {
          return { kind: 'error', text: `候选清单指向的候选稿路径越出当前项目根，已拒绝：${String(targetFile || '')}` };
        }
        chapter = Number(manifest.chapter);
      } else if (typeof parsed.file === 'string' && parsed.file.trim()) {
        targetFile = path.isAbsolute(parsed.file) ? path.resolve(parsed.file) : path.resolve(root, parsed.file);
        if (!isInside(targetFile, root)) return { kind: 'error', text: '目标文件越出当前项目根，已拒绝。' };
        chapter = commandChapterOf(parsed, chapterNumberFromName(path.basename(targetFile)));
      } else {
        chapter = commandChapterOf(parsed, null);
        if (chapter) {
          const list = listCandidates(root, { chapter });
          if (list.length > 0) {
            manifest = list[0];
            targetFile = manifest.candidatePath;
          } else {
            targetFile = path.join(root, config.proseDir || 'chapters', `chapter-${String(chapter).padStart(2, '0')}.md`);
          }
        }
      }
      if (!targetFile || !chapter || !fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
        return { kind: 'error', text: '未找到待放行目标文件或候选稿，请提供有效的 --candidate、--chapter 或 --file。' };
      }
      const sha = sha256Hex(fs.readFileSync(targetFile));
      const scope = parsed.scope === 'finding' ? 'finding' : 'chapter';
      const mode = parsed.mode === 'revision' || (manifest && manifest.mode === 'revision') ? 'revision' : 'append';
      let gateFindings = [];
      try {
        const storyCli = await getStoryCli(root, runtime).catch(() => null);
        const gateRes = await evaluate(buildGateInput({ projectRoot: root, chapterPath: targetFile, chapter, mode, forCommit: true, config, storyCli }));
        gateFindings = gateRes.findings || [];
      } catch (err) {
        gateFindings = [{ ruleId: 'INK-GATE-INTERNAL', gate: 'blocking', issue: `本地门禁执行异常（fail-closed）：${err.message}` }];
      }
      let commitGateFindings = null;
      try {
        const cfgFile = path.join(inkwellPaths(root).work, 'commit-gate-findings.json');
        if (fs.existsSync(cfgFile)) {
          const parsedCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
          if (parsedCfg && Number(parsedCfg.chapter) === chapter
            && (!manifest || !parsedCfg.candidateId || parsedCfg.candidateId === manifest.candidateId)) {
            commitGateFindings = Array.isArray(parsedCfg.findings) ? parsedCfg.findings : null;
          }
        }
      } catch { /* 上次提交失败缓存不可读时忽略 */ }
      const rawPool = [
        ...gateFindings,
        ...((manifest && manifest.findings) || []),
        ...((manifest && manifest.externalFindings) || []),
        ...(commitGateFindings || []),
      ];
      const acks = loadAcks(root);
      const ackCtx = { chapter, contentSha256: sha };
      const pool = rawPool.map((f) => applyAck(f && typeof f === 'object' ? { ...f } : f, acks, ackCtx))
        .filter((f) => f && (f.gate === 'blocking' || f.gate === 'review_required'));
      const unacked = pool.filter((f) => !f.acked && f.ruleId);
      const explicitRules = [];
      if (parsed.rule !== undefined) {
        for (const r of [].concat(parsed.rule)) for (const part of String(r).split(',')) if (part.trim()) explicitRules.push(part.trim());
      }
      let ruleIds = [...new Set(explicitRules)];
      if (ruleIds.length === 0 && parsed.all === true) {
        ruleIds = [...new Set(unacked.map((f) => String(f.ruleId)))];
        if (ruleIds.length === 0) {
          return {
            kind: 'success',
            text: `当前目标（${targetFile}）没有未放行的阻断或待裁决项，无需签发新凭据。`,
            data: { issued: [], targetFile, chapter, sha, scope, noUnacked: true, remainingUnacked: 0 },
          };
        }
      }
      if (ruleIds.length === 0) return { kind: 'error', text: '请指定 --rule <规则ID>（可重复或逗号分隔）或 --all（放行全部当前未放行项）。' };
      const candidateRuleIds = ruleIds.filter((r) => unacked.some((f) => String(f.ruleId) === r));
      if (candidateRuleIds.length === 0) {
        return {
          kind: 'success',
          text: `指定规则均已有有效放行凭据，无需重复签发（剩余未放行 ${unacked.length} 条）。`,
          data: { issued: [], targetFile, chapter, sha, scope, noUnacked: true, remainingUnacked: unacked.length },
        };
      }
      const issued = [];
      for (const ruleId of candidateRuleIds) {
        const input = { ruleId, scope, chapter, candidateSha256: sha, reason, ttlHours: config.ackTtlHours };
        if (scope === 'finding') {
          const explicitFp = parsed.fp || parsed.fingerprint;
          const match = pool.find((f) => f && f.ruleId === ruleId);
          const fp = explicitFp || (match ? findingFingerprint(match, chapter) : null);
          if (!fp) return { kind: 'error', text: `scope=finding 下未能确定规则 ${ruleId} 的指纹，请用 --fp 提供指纹或改用默认 scope=chapter。` };
          input.fingerprint = fp;
        }
        issued.push(issueAuthorAck(root, input, { channel: 'slash', ttlHours: config.ackTtlHours }));
      }
      const remainingUnacked = unacked.filter((f) => !issued.some((e) => e.ruleId === f.ruleId)).length;
      return {
        kind: 'success',
        text: [
          '已签发作者放行凭据（by=author, channel=slash）', `目标文件：${targetFile}`,
          `绑定章号：${chapter}｜候选稿 SHA256：${sha}`, `签发条数：${issued.length}`,
          ...issued.map((e) => `  - ${e.ruleId}（scope=${e.scope}，有效期至 ${e.expiresAt}）`),
          `剩余未放行：${remainingUnacked} 条`,
        ].join('\n'),
        data: { issued, targetFile, chapter, sha, scope, remainingUnacked },
      };
    },

    async 'inkwell-commit'(invocation, parsed, root) {
      const config = loadCommandConfig(root, runtime);
      const chapter = commandChapterOf(parsed, null);
      const rawRev = parsed['expected-revision'] !== undefined && parsed['expected-revision'] !== true
        ? parsed['expected-revision']
        : (parsed.expectedRevision !== undefined && parsed.expectedRevision !== true ? parsed.expectedRevision : undefined);
      const expectedRevision = rawRev === undefined ? undefined : Number(rawRev);
      const storyCli = await getStoryCli(root, runtime).catch(() => null);
      let res;
      if (parsed.run || parsed.candidate || (!parsed.delta && chapter)) {
        const candidateId = parsed.candidate ? String(parsed.candidate)
          : (parsed.run ? undefined : (listCandidates(root, { chapter })[0] || {}).candidateId);
        res = await commitApprovedRun({
          projectRoot: root, runId: typeof parsed.run === 'string' ? parsed.run : undefined,
          candidateId, chapter: chapter || undefined,
          resultSummary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
          expectedRevision, storyCli, config,
        });
      } else {
        return { kind: 'error', text: '请指定要提交的候选（--candidate <id> 或 --run <runId> 或 --chapter <章号>）。' };
      }
      return {
        kind: res.ok ? 'success' : 'error',
        text: `墨井提交结果\n状态：${res.status || (res.ok ? 'committed' : 'failed')}\n${formatCommitResult(res)}`,
        data: res,
      };
    },

    async 'inkwell-cancel'(invocation, parsed, root) {
      const wantAll = parsed.all === true;
      const chapterRaw = parsed._ && parsed._[0] !== undefined ? parsed._[0] : (parsed.chapter !== undefined && parsed.chapter !== true ? parsed.chapter : null);
      let chapter = null;
      if (chapterRaw !== null && chapterRaw !== undefined && String(chapterRaw).trim() !== '' && String(chapterRaw).trim() !== 'all') {
        chapter = Number(chapterRaw);
        if (!Number.isInteger(chapter) || chapter < 1) {
          return { kind: 'error', text: '用法：/inkwell-cancel <章号> | --chapter <章号> | --run <runId> | --all' };
        }
      }
      const runId = typeof parsed.run === 'string' ? parsed.run.trim() : null;
      if (!wantAll && chapter === null && !runId) {
        return { kind: 'error', text: '请指定章号、--run <runId> 或 --all。用法：/inkwell-cancel <章号> | --all' };
      }
      const released = runtime.delegation.cancel(root, { chapter, runId, all: wantAll });
      if (released.length === 0) {
        return { kind: 'success', text: '当前没有匹配的活跃派单租约。', data: { released: [] } };
      }
      return {
        kind: 'success',
        text: [
          `已取消 ${released.length} 个活跃派单租约（releaseReason=user-interrupt，并尝试中断对应子代理）：`,
          ...released.map((id) => `  - ${id}`),
        ].join('\n'),
        data: { released },
      };
    },

    async 'inkwell-runs'(invocation, parsed, root) {
      const config = loadCommandConfig(root, runtime);
      const active = runtime.delegation.list(root);
      const recent = listDelegationRuns(root, { limit: 20 });
      const lines = [`墨井运行态（maxParallel=${config.maxParallel}，maxDelegationsPerChapter=${config.maxDelegationsPerChapter}，leaseTimeout=${runtime.delegation.leaseMs}ms）`];
      lines.push(`活跃租约：${active.length}`);
      for (const l of active) {
        lines.push(`  - ${l.id}｜${l.roleId || l.toolName}｜第 ${l.chapter ?? '-'} 章｜state=${l.state}｜runId=${l.runId || '-'}｜contractInjected=${l.contractInjected}`);
      }
      lines.push(`最近留痕：${recent.length}`);
      for (const r of recent.slice(0, 10)) {
        lines.push(`  - ${r.id}｜${r.roleId || r.toolName || '-'}｜第 ${r.chapter ?? '-'} 章｜state=${r.state}｜reason=${r.releaseReason || '-'}｜outcome=${r.outcome || '-'}｜receipt=${r.receiptValid === null ? '-' : r.receiptValid}`);
      }
      return {
        kind: 'success',
        text: lines.join('\n'),
        data: { active, recent, maxParallel: config.maxParallel, maxDelegationsPerChapter: config.maxDelegationsPerChapter, leaseMs: runtime.delegation.leaseMs },
      };
    },
  };

  return COMMANDS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    input: { hint: '参数支持 --key value、--key=value 与位置参数；作者放行须带 --reason' },
    async handler(invocation = {}) {
      try {
        const raw = invocation && typeof invocation.rawInput === 'string' ? invocation.rawInput : '';
        // 工作台内部桥接：挂在既有 /inkwell 命令的 --ui 模式，不改变 COMMANDS 注册数量（14）。
        if (spec.name === 'inkwell' && /^--ui(\s|$)/.test(raw.trim())) {
          const requestText = raw.trim().slice(4).trim();
          let request;
          try { request = JSON.parse(requestText); } catch {
            return { kind: 'error', text: JSON.stringify({ ok: false, error: { code: 'UI_REQUEST_INVALID', message: '工作台请求不是合法 JSON' } }) };
          }
          const root = resolveCommandRoot({}, invocation, runtime, ctx);
          const response = await runUiBridge(request, {
            root, invocation, ctx, runtime,
            getStoryCli: (r) => getStoryCli(r, runtime),
            callCommand: (name, parsed, inv, r) => handlers[name](inv, parsed, r),
          });
          return { kind: response.ok ? 'success' : 'error', text: JSON.stringify(response) };
        }
        const parsed = parseCommandArgs(raw, spec.name);
        const root = resolveCommandRoot(parsed, invocation, runtime, ctx);
        return await handlers[spec.name](invocation || {}, parsed, root);
      } catch (err) {
        return { kind: 'error', text: `墨井命令执行失败：${toErrorPayload(err).message}` };
      }
    },
  }));
}

export function apply(ctx, config = {}) {
  const initialConfig = validatePluginConfig(config || {});
  const runtime = {
    pluginConfig: initialConfig,
    dshHome: process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh'),
    lastRoot: null,
    storyCliCache: new Map(),
    sessionBindings: new Map(),
    delegation: new DelegationCoordinator({
      maxParallel: initialConfig.maxParallel || 2,
      graceMs: 5000,
      maxDelegationsPerChapter: initialConfig.maxDelegationsPerChapter || 8,
    }),
    pendingCallLeases: new Map(),
    pointerText: '墨井已就绪。工具：体检 / 结构体检 / 装配任务包 / 门禁自检 / 提交正文 / 受控章节提交 / 受控整章编排 / 审校回执提交 / 细纲与设定提交 / 记忆检索 / 记忆提案 / 模型建议登记。作者放行请用 /inkwell-ack 或 CLI ack；运行态与取消用 /inkwell-runs、/inkwell-cancel。',
  };
  if (ctx && typeof ctx === 'object') RUNTIMES.set(ctx, runtime);

  ctx?.systemPrompt?.section?.({
    name: 'inkwell:constitution', order: 900, text: CONSTITUTION_TEXT, interpolate: false,
    replacement: '墨井铁律已更新。', retirement: '墨井铁律不再适用。',
  });
  ctx?.systemPrompt?.section?.({
    name: 'inkwell:preferences', order: 910,
    text: () => buildVaultIndexBlock(vaultDir(runtime.dshHome, runtime.pluginConfig.preferenceVaultDir), { projectId: runtime.lastRoot }).text,
    interpolate: false,
  });
  ctx?.systemPrompt?.section?.({
    name: 'inkwell:pointer', order: 950, text: () => runtime.pointerText, interpolate: false,
    replacement: '墨井状态指针已更新。', retirement: '墨井状态指针不再适用。',
  });
  for (const tool of buildTools(runtime, ctx)) ctx?.tools?.register?.(tool);
  for (const command of buildCommands(runtime, ctx)) ctx?.commands?.register?.(command);

  const guardWith = (exec) => {
    const root = resolveHookRoot(exec, runtime, ctx);
    const denial = runGuardChecks(exec, loadConfig(root, runtime.pluginConfig), root, ctx);
    return denial ? { reason: denial, root } : { reason: null, root };
  };

  const errMsg = (err) => (err && err.message ? err.message : String(err));
  const auditInject = (root, kind, payload) => {
    try { decisionsLogger(root).write({ kind, at: new Date().toISOString(), ...payload }); } catch { /* ignore */ }
  };
  const callIdOf = (exec) => (exec && exec.callId !== undefined && exec.callId !== null ? String(exec.callId) : '');
  const attachLease = (exec, lease, root) => {
    try {
      exec._inkwellDelegationLease = lease;
      exec._inkwellDelegationRoot = root;
    } catch { /* 宿主冻结 exec 时退回 callId 映射 */ }
    const callId = callIdOf(exec);
    if (callId) runtime.pendingCallLeases.set(callId, { lease, root });
  };
  const detachLease = (exec) => {
    let entry = null;
    try {
      if (exec && exec._inkwellDelegationLease) entry = { lease: exec._inkwellDelegationLease, root: exec._inkwellDelegationRoot || null };
    } catch { entry = null; }
    const callId = callIdOf(exec);
    if (callId && runtime.pendingCallLeases.has(callId)) {
      entry = runtime.pendingCallLeases.get(callId);
      runtime.pendingCallLeases.delete(callId);
    }
    try {
      if (exec && exec._inkwellDelegationLease) {
        exec._inkwellDelegationLease = null;
        exec._inkwellDelegationRoot = null;
      }
    } catch { /* ignore */ }
    return entry;
  };
  /** 委派触发记忆：复用记忆层 buildTriggerBlock（与任务包同源），预算取 triggerBlockBytes 与 memoryBudgetBytes 较小值。 */
  const buildDispatchMemoryBlock = (root, roleId, cfg) => {
    const records = listRecords(root);
    if (!Array.isArray(records) || records.length === 0) return '';
    const triggerBudget = Number.isFinite(cfg.triggerBlockBytes) ? cfg.triggerBlockBytes : 2048;
    const totalBudget = Number.isFinite(cfg.memoryBudgetBytes) ? cfg.memoryBudgetBytes : 8192;
    const res = buildTriggerBlock(records, {}, {
      roleId,
      topK: Number.isFinite(cfg.triggerBlockTopK) ? cfg.triggerBlockTopK : 4,
      budgetBytes: Math.min(triggerBudget, totalBudget),
    });
    return res && res.hitCount > 0 ? res.text : '';
  };

  ctx?.on?.('tools/post-execute', async (exec, result, next) => {
    let decision = { kind: 'accept' };
    let thrown = null;
    try {
      decision = typeof next === 'function' ? await next() : decision;
    } catch (err) {
      thrown = err;
    }
    const entry = detachLease(exec);
    if (entry && entry.lease && entry.root) {
      try {
        const failed = Boolean(thrown) || Boolean(result && result.isError) || (decision && decision.kind === 'block');
        if (failed) {
          runtime.delegation.release(entry.root, entry.lease.id, {
            reason: thrown ? 'tool-error' : 'tool-failed', outcome: 'error',
          });
        } else {
          runtime.delegation.markPending(entry.root, entry.lease.id);
        }
      } catch { /* 租约状态更新失败不阻断工具结果 */ }
    }
    if (thrown) throw thrown;
    return decision;
  });

  ctx?.on?.('subagent/start', (info) => {
    try { runtime.delegation.bindStart(info || {}); } catch { /* 绑定失败由宽限超时兜底 */ }
  });

  runtime.delegation.setInterrupter((lease) => {
    const target = lease && (lease.childRunId || lease.runId);
    if (!target) return false;
    const subagents = (ctx && ctx.subagents) || optionalService(ctx, 'subagents');
    if (!subagents) return false;
    try {
      if (typeof subagents.interruptByUser === 'function') { subagents.interruptByUser(String(target)); return true; }
      if (typeof subagents.interrupt === 'function') { subagents.interrupt(String(target), { kind: 'user' }); return true; }
      return false;
    } catch { return false; }
  });

  const blocksText = (blocks) => (Array.isArray(blocks) ? blocks : []).map((b) => {
    if (typeof b === 'string') return b;
    if (b && typeof b === 'object') return typeof b.text === 'string' ? b.text : (typeof b.content === 'string' ? b.content : '');
    return '';
  }).filter(Boolean).join('\n');
  const classifySubagentOutcome = (stopReason) => {
    const s = String(stopReason || '').toLowerCase();
    if (/abort|interrupt|cancel|user/.test(s)) return 'interrupted';
    if (/timeout|timed/.test(s)) return 'timeout';
    if (/error|fail|exception/.test(s)) return 'error';
    return 'ok';
  };

  ctx?.on?.('subagent/end', (info) => {
    try {
      const runId = info && (info.runId || info.id);
      if (!runId) return;
      const lease = runtime.delegation.findByRun(String(runId));
      const lastMsg = info && Array.isArray(info.lastAssistantMessage) ? info.lastAssistantMessage : [];
      const text = blocksText(lastMsg);
      let outcome = classifySubagentOutcome(info && info.stopReason);
      let receiptValid = null;
      let receiptErrors = [];
      if (lease) {
        if (lease.roleId === 'inkwell-continuity' || lease.roleId === 'inkwell-lint') {
          const parsed = parseReviewReceipt(text);
          receiptValid = Boolean(parsed && parsed.ok === true);
          if (!receiptValid) {
            receiptErrors = [String((parsed && (parsed.failureReason || parsed.reason)) || '审校回执解析失败')];
            if (outcome === 'ok') outcome = 'receipt-invalid';
          }
        } else if (lease.roleId === 'inkwell-writer') {
          if (text) {
            try {
              const parsed = parseSubagentResult({ output: lastMsg, text, stopReason: (info && info.stopReason) || 'completed' });
              receiptValid = Boolean(parsed && parsed.ok === true && parsed.structured);
              if (!receiptValid) {
                receiptErrors = (parsed && Array.isArray(parsed.errors) && parsed.errors.length > 0)
                  ? parsed.errors : ['写手回执 JSON 解析失败或缺少结构'];
                if (outcome === 'ok') outcome = 'receipt-invalid';
              }
            } catch {
              receiptValid = false;
              receiptErrors = ['写手回执解析异常'];
              if (outcome === 'ok') outcome = 'receipt-invalid';
            }
          }
        }
      }
      runtime.delegation.releaseByRun(String(runId), {
        outcome,
        receiptValid,
        receiptErrors,
        extra: { stopReason: (info && info.stopReason) || null, hasOutput: lastMsg.length > 0, receiptChecked: Boolean(lease) },
      });
    } catch { /* 子代理结束事件处理失败不阻断宿主 */ }
  });

  ctx?.on?.('tools/pre-execute', async (exec, next) => {
    let root = null;
    let lease = null;
    try {
      root = resolveHookRoot(exec, runtime, ctx);
      const cfg = loadConfig(root, runtime.pluginConfig);
      if (Number.isInteger(cfg.maxParallel) && cfg.maxParallel >= 1) runtime.delegation.maxParallel = cfg.maxParallel;
      if (Number.isInteger(cfg.maxDelegationsPerChapter) && cfg.maxDelegationsPerChapter >= 1) {
        runtime.delegation.maxDelegationsPerChapter = cfg.maxDelegationsPerChapter;
      }
      const denial = runGuardChecks(exec, cfg, root, ctx);
      if (denial) return { kind: 'deny', reason: denial, info: guardInfo() };
      const toolName = toolNameOf(exec);
      if (DELEGATION_TOOLS[toolName]) {
        const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
        const chapter = chapterFromDispatchPrompt(args.prompt || args.description);
        lease = runtime.delegation.acquire(root, { chapter, toolName });
        attachLease(exec, lease, root);
        const roleId = DELEGATION_TOOLS[toolName];
        const genreStyle = resolvedGenreRel(root, cfg);
        let contractInjected = false;
        let contractBlockBytes = 0;
        let memoryBlockBytes = 0;
        try {
          if (typeof args.prompt === 'string') {
            let memoryBlock = '';
            try {
              memoryBlock = buildDispatchMemoryBlock(root, roleId, cfg);
            } catch (err) {
              auditInject(root, 'memory-block-failed', { leaseId: lease.id, roleId, message: errMsg(err) });
            }
            memoryBlockBytes = Buffer.byteLength(memoryBlock || '', 'utf8');
            const original = args.prompt;
            const prompt = buildDelegatedPrompt({
              toolName, prompt: original, projectRoot: root,
              skillsRoots: resolveSkillReadPolicy(ctx).roots, genre: genreStyle, memoryBlock,
            });
            const promptBytes = Buffer.byteLength(prompt, 'utf8');
            const maxPromptBytes = Number.isFinite(cfg.maxDelegationPromptBytes) ? cfg.maxDelegationPromptBytes : 24000;
            if (promptBytes > maxPromptBytes) {
              auditInject(root, 'delegation-prompt-too-large', {
                leaseId: lease.id, roleId, chapter, bytes: promptBytes, max: maxPromptBytes,
              });
              runtime.delegation.update(root, lease.id, { contractInjected: false, contractBlockBytes: 0, memoryBlockBytes, genreStyle, promptBytes });
              lease.release({ reason: 'prompt-too-large', outcome: 'rejected' });
              lease = null;
              return {
                kind: 'deny',
                reason: `委派提示词 ${promptBytes} 字节超过上限 ${maxPromptBytes}（DELEGATION_PROMPT_TOO_LARGE）；请缩减 prompt 或先调用 inkwell_context_pack 按预算装配任务包。`,
                info: guardInfo('DELEGATION_PROMPT_TOO_LARGE'),
              };
            }
            contractBlockBytes = Math.max(0, promptBytes - Buffer.byteLength(original, 'utf8'));
            try {
              Object.defineProperty(exec, 'arguments', { value: { ...args, prompt }, writable: true, configurable: true });
              contractInjected = prompt !== original;
            } catch (err) {
              auditInject(root, 'contract-inject-failed', {
                leaseId: lease.id, roleId, reason: 'arguments-not-writable', message: errMsg(err),
              });
            }
            runtime.delegation.update(root, lease.id, {
              contractInjected, contractBlockBytes, memoryBlockBytes, genreStyle, promptBytes,
            });
          } else {
            runtime.delegation.update(root, lease.id, { contractInjected, contractBlockBytes, memoryBlockBytes, genreStyle });
          }
        } catch (err) {
          auditInject(root, 'contract-inject-failed', { leaseId: lease.id, roleId, message: errMsg(err) });
          runtime.delegation.update(root, lease.id, { contractInjected, contractBlockBytes, memoryBlockBytes, genreStyle });
        }
      }
      return await next();
    } catch (err) {
      if (lease) {
        try { lease.release({ reason: 'pre-execute-error', outcome: 'error' }); } catch { /* ignore */ }
      }
      if (root) {
        try {
          decisionsLogger(root).write({ kind: 'guard-internal-error', message: err && err.message ? err.message : String(err), at: new Date().toISOString() });
        } catch { /* 日志失败不阻塞 fail-closed */ }
      }
      return {
        kind: 'deny',
        reason: '墨井安全护栏内部异常，已按 fail-closed 默认拒绝处理（未放行本次调用）。',
        info: guardInfo('INKWELL_GUARD_INTERNAL'),
      };
    }
  });

  if (ctx?.tools && typeof ctx.tools.guard === 'function') {
    ctx.tools.guard((exec) => {
      try {
        const { reason } = guardWith(exec);
        return reason ? { reason, info: guardInfo() } : undefined;
      } catch {
        return '墨井安全护栏内部异常，已按 fail-closed 默认拒绝处理。';
      }
    });
  }

  return runtime;
}

export { CONSTITUTION_TEXT, loadAcks };
