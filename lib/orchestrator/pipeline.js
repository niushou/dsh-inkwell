/**
 * 编排器统一门禁与章节流水线状态机。
 *
 * 状态流：prepared/drafting →（写前阻断 blocked / 预算待确认 budget_exceeded）
 *   → recordCandidateAndReview（写候选区，不改 chapters/、不推进 revision）
 *   → ready_to_commit | awaiting_author | unavailable → commitApprovedRun → committed。
 * 铁律：门禁一律经 buildGateInput + evaluate；放行凭据只来自作者；任何待裁决/不可用/审校失败都 fail-closed。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from '../core/paths.js';
import { loadConfig } from '../core/config.js';
import { writeFileAtomic } from '../core/fs-atomic.js';
import { isInside, assertRealInside, toPosix } from '../core/fs-safe.js';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { decisionsLogger, gatesLogger } from '../core/logger.js';
import { sha256Hex } from '../core/ack-store.js';
import { splitFrontMatter } from '../core/yaml-lite.js';
import { buildGateInput } from '../gates/gate-input.js';
import { evaluate, applyAck, loadAcks } from '../gates/chain.js';
import { evaluateOutlineContract, resolveOutlineFile } from '../gates/outline-contract.js';
import { checkStructureGate } from '../gates/structure-gate.js';
import { buildDepGraph } from '../context/dep-graph.js';
import { packTaskPackage } from '../context/packer.js';
import { isStoryProject, listChapters } from '../ledger/story-project.js';
import {
  saveCandidate, loadCandidate, promoteCandidate, getPromotedRecord,
  promotedRegistryFile, candidateManifestFile, markCandidateCommitted,
} from '../ledger/candidates.js';
import { commit } from '../ledger/commit.js';
import { readState, validateDelta } from '../ledger/delta.js';
import { listRecords, validateRecord, newRecordId } from '../memory/store.js';
import { parseReviewReceipt, groundReviewFindings } from '../plugin/review-protocol.js';

const RUN_ID_RE = /^[a-z0-9][a-z0-9-]{2,80}$/;
const GATE_ORDER = { advisory: 0, review_required: 1, blocking: 2 };
const REVIEW_ROLES = ['continuity', 'lint'];
const REVIEW_FAIL_VERDICT = { failed: 'block', rejected: 'block', unavailable: 'unavailable' };

/** 流水线内部门禁：永远走 buildGateInput + evaluate。 */
export async function runPipelineGate(ctx = {}) {
  return evaluate(buildGateInput(ctx));
}

function makeRunId() {
  return `run-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function runsRoot(root) {
  return path.join(inkwellPaths(root).work, 'runs');
}

function runDirOf(root, runId) {
  if (!RUN_ID_RE.test(String(runId || ''))) throw new InkwellError(ErrorCodes.PATH_ESCAPE, `非法 runId：${String(runId)}`);
  const dir = path.join(runsRoot(root), runId);
  if (!isInside(dir, runsRoot(root))) throw new InkwellError(ErrorCodes.PATH_ESCAPE, `runId 越出运行目录：${String(runId)}`);
  return dir;
}

/** 读取 run.json（不存在返回 null；损坏抛错 fail-closed）。 */
export function loadRun(projectRoot, runId) {
  const root = path.resolve(String(projectRoot || ''));
  const file = path.join(runDirOf(root, runId), 'run.json');
  if (!fs.existsSync(file)) return null;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `run.json 结构损坏：${file}`);
  }
  return data;
}

/** 原子保存 run.json 并返回写入对象。 */
export function saveRun(projectRoot, run) {
  const root = path.resolve(String(projectRoot || ''));
  if (!run || typeof run !== 'object' || !run.runId) throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, 'saveRun 需要带 runId 的对象');
  const dir = runDirOf(root, run.runId);
  fs.mkdirSync(dir, { recursive: true });
  const next = { ...run, updatedAt: new Date().toISOString() };
  writeFileAtomic(path.join(dir, 'run.json'), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

/** 列出最近运行记录（按 updatedAt 倒序）。 */
export function listRuns(projectRoot, { limit = 20 } = {}) {
  const root = path.resolve(String(projectRoot || ''));
  const dir = runsRoot(root);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !RUN_ID_RE.test(entry.name)) continue;
    try {
      const r = loadRun(root, entry.name);
      if (r) out.push(r);
    } catch { /* 跳过损坏项 */ }
  }
  return out.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))).slice(0, limit);
}

function safeRevision(root) {
  try { return readState(root).revision; } catch { return 0; }
}

function effectiveChapterFile(root, chapter, config) {
  const pad2 = path.join(root, (config && config.proseDir) || 'chapters', `chapter-${String(chapter).padStart(2, '0')}.md`);
  if (fs.existsSync(pad2)) return pad2;
  const hit = listChapters(root).find((c) => c.fileNumber === Number(chapter));
  return hit && hit.file && fs.existsSync(hit.file) ? hit.file : (hit ? hit.file : pad2);
}

const relOf = (root, abs) => toPosix(path.relative(root, abs));
const strictestGate = (a, b) => ((GATE_ORDER[b] ?? 0) > (GATE_ORDER[a] ?? 0) ? b : a);

/**
 * 写前准备：细纲定位 → 依赖图 → 任务包装配 → 写前闸（隐藏人物 / 结构层 / 细纲契约严格模式）→ 预算闸。
 * 不派发模型、不写正文目录。
 */
export async function prepareChapterRun(opts = {}) {
  const root = path.resolve(String(opts.projectRoot || ''));
  const chapter = Number(opts.chapter);
  const blocked = (extra) => ({ ok: false, status: 'blocked', state: 'blocked', runId: null, findings: [], ...extra });
  if (!opts.projectRoot || !fs.existsSync(root) || !isStoryProject(root)) {
    return blocked({ chapter: Number.isInteger(chapter) ? chapter : null, reason: `不是有效的 story 项目根（缺少 story.md）：${root}` });
  }
  if (!Number.isInteger(chapter) || chapter < 1) {
    return blocked({ chapter: null, reason: `章号必须是 ≥1 的整数：${opts.chapter}` });
  }
  let cfg;
  try { cfg = opts.config || loadConfig(root, {}); } catch (err) {
    return blocked({ chapter, reason: `配置加载失败（fail-closed）：${err && err.message ? err.message : String(err)}` });
  }

  const deps = opts.deps || {};
  const mode = opts.mode === 'revision' ? 'revision' : 'append';
  const runId = makeRunId();
  const runDir = runDirOf(root, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const taskPackagePath = path.join(runDir, 'task.md');
  const nowIso = () => new Date().toISOString();
  const failBlocked = (reason, patch = {}) => {
    saveRun(root, { schema_version: 1, runId, chapter, mode, state: 'blocked', expectedRevision: safeRevision(root), reason, createdAt: nowIso(), ...patch });
    return blocked({ runId, chapter, reason });
  };

  const resolvedOutline = resolveOutlineFile(root, chapter, opts.outlinePath);
  if (!resolvedOutline || !resolvedOutline.file) {
    return failBlocked('缺少本章细纲（resolveOutlineFile 未找到），需先由架构师经 inkwell_submit_outline 提交细纲', { outlinePath: null, taskPackagePath: null });
  }

  let graph;
  let packed;
  try {
    graph = buildDepGraph(root, chapter);
    packed = await (deps.packTaskPackage || packTaskPackage)({
      projectRoot: root,
      depGraph: graph,
      budgetTokens: opts.budgetTokens || cfg.taskPackBudgetTokens || 12000,
      records: listRecords(root),
      config: cfg,
      roleId: 'inkwell-writer',
    });
  } catch (err) {
    return failBlocked(`任务包装配失败：${err && err.message ? err.message : String(err)}`, { outlinePath: resolvedOutline.file });
  }

  writeFileAtomic(taskPackagePath, String(packed.text || ''), 'utf8');
  const contractStrict = cfg.outlineContractStrict === true;
  const outlineGate = await (deps.evaluateOutlineContract || evaluateOutlineContract)({
    projectRoot: root, chapter, outlinePath: resolvedOutline.file, strict: contractStrict,
  });
  const structureGate = await (deps.checkStructureGate || checkStructureGate)({
    projectRoot: root, chapter, outlinePath: resolvedOutline.file,
    required: cfg.heroJourneyRequired === true, maxStageJump: cfg.heroMaxStageJump,
  });

  const findings = [...((outlineGate && outlineGate.findings) || []), ...((structureGate && structureGate.findings) || [])];
  const blockReasons = [];
  if (Array.isArray(graph.hidden) && graph.hidden.length > 0) {
    blockReasons.push(`细纲声明了隐藏人物（未在角色库登记）：${graph.hidden.join('、')}`);
  }
  const blockingStructure = ((structureGate && structureGate.findings) || []).filter((f) => f.gate === 'blocking');
  if (blockingStructure.length > 0) {
    blockReasons.push(`结构层阻断（英雄之旅阶段卡不合法）：${blockingStructure.map((f) => f.ruleId).join('、')}`);
  }
  if (contractStrict) {
    if (!outlineGate || outlineGate.ran !== true) {
      findings.push({
        ruleId: 'INK-OUTLINE-PRECHECK', gate: 'blocking', severity: 'S1', category: 'structure',
        location: relOf(root, resolvedOutline.file), evidence: '',
        issue: `细纲契约预检未实际运行（ran=${outlineGate ? String(outlineGate.ran) : 'null'}，outlineContractStrict=true），按 fail-closed 阻断写前闸`,
        fix: '恢复 vendor check-outline-contract 脚本运行环境后重跑写前准备',
      });
      blockReasons.push('细纲契约脚本不可用（ran=false，fail-closed）');
    } else {
      const blockingOutline = (outlineGate.findings || []).filter((f) => f.gate === 'blocking');
      if (blockingOutline.length > 0) {
        blockReasons.push(`细纲契约阻断（outlineContractStrict=true）：${blockingOutline.map((f) => f.ruleId).join('、')}`);
      }
    }
  }

  const omissions = Array.isArray(packed.omissions) ? packed.omissions : [];
  const baseRun = {
    schema_version: 1, runId, chapter, track: (graph.hero && graph.hero.track) || 'main', mode,
    expectedRevision: safeRevision(root), outlinePath: resolvedOutline.file, taskPackagePath,
    tokens: packed.tokens, budget: packed.budget, withinBudget: Boolean(packed.withinBudget),
    omissions, findings, createdAt: nowIso(),
  };
  const taskPackage = { tokens: packed.tokens, budget: packed.budget, omissions };
  if (blockReasons.length > 0) {
    const reason = blockReasons.join('；');
    saveRun(root, { ...baseRun, state: 'blocked', reason });
    return { ok: false, status: 'blocked', state: 'blocked', runId, chapter, reason, findings, outlinePath: resolvedOutline.file, taskPackagePath, taskPackage };
  }

  const warnings = [];
  const state = 'drafting';
  if (!packed.withinBudget) {
    const budgetMsg = `任务包超出 token 预算（${packed.tokens}/${packed.budget}，省略项：${omissions.join('；') || '无'}）`;
    if (cfg.strict !== false && opts.allowOverBudget !== true) {
      warnings.push(budgetMsg);
      saveRun(root, { ...baseRun, state: 'budget_exceeded', warnings, reason: budgetMsg });
      return {
        ok: false, status: 'budget_exceeded', state: 'budget_exceeded', runId, chapter,
        reason: `${budgetMsg}。任务包已写盘，须作者确认超预算后继续（allowOverBudget=true）或调高预算`,
        warnings, outlinePath: resolvedOutline.file, taskPackagePath, taskPackageText: packed.text,
        taskPackage, withinBudget: false, expectedRevision: baseRun.expectedRevision,
      };
    }
    warnings.push(`${budgetMsg}（已按非严格档或作者显式确认放行进入起草，省略项如上明示）`);
  }
  saveRun(root, { ...baseRun, state, warnings });
  return {
    ok: true, status: state, state, runId, chapter, track: baseRun.track, mode,
    outlinePath: resolvedOutline.file, taskPackagePath, taskPackageText: packed.text,
    taskPackage, withinBudget: Boolean(packed.withinBudget), warnings, expectedRevision: baseRun.expectedRevision,
  };
}

function reviewRoleOf(item) {
  if (!item || typeof item !== 'object') return null;
  const raw = typeof item.role === 'string' ? item.role
    : (typeof item.reviewer === 'string' ? item.reviewer
      : (item.job && typeof item.job.role === 'string' ? item.job.role
        : (item.value && typeof item.value === 'object' && typeof item.value.role === 'string' ? item.value.role : null)));
  return raw ? raw.replace(/^inkwell-/, '') : null;
}

function unwrapReviewItem(item) {
  if (!item || typeof item !== 'object') return { failed: true, reason: '审校回执为空或非对象' };
  if (item.ok === false || item.error) {
    const msg = (item.error && typeof item.error === 'object' && item.error.message)
      || item.reason || (typeof item.error === 'string' ? item.error : null) || '审校子代理派发失败';
    return { failed: true, reason: String(msg) };
  }
  if (item.value !== undefined && item.value !== null && !('verdict' in item) && !('findings' in item)) return { raw: item.value };
  if (item.receipt !== undefined && item.receipt !== null) return { raw: item.receipt };
  return { raw: item };
}

function reviewFailedFinding(role, reason, locationBase) {
  return {
    ruleId: 'INK-REVIEW-FAILED', category: 'review_protocol', gate: 'blocking', severity: 'S1',
    location: `${locationBase}#${role}`, evidence: '',
    issue: `审校角色 ${role} 回执失败（review_failed）：${reason}`,
    fix: '重新派发该角色审校，或由作者核实后显式签发放行凭据',
    reviewer: role, reviewFailed: true, failureReason: reason,
  };
}

/**
 * 合并门禁与外部审校 findings：跨 reviewer 按 (ruleId, location, 归一化 evidence) 去重，
 * 同一问题保留最严 gate 并记录 reviewers[]（证据空白折叠，避免两审校同一引文重复计项）。
 */
export function mergeFindings(lists) {
  const out = [];
  const indexByKey = new Map();
  for (const list of lists) {
    for (const f0 of list || []) {
      if (!f0 || typeof f0 !== 'object') continue;
      const f = { ...f0 };
      const evidence = String(f.evidence || '').replace(/\s+/g, ' ').trim();
      const location = String(f.location || '').trim();
      const reviewer = typeof f.reviewer === 'string' && f.reviewer.trim() ? f.reviewer.trim() : '';
      delete f.reviewer;
      const key = `${f.ruleId || ''}\u0000${location}\u0000${evidence}`;
      if (!indexByKey.has(key)) {
        indexByKey.set(key, out.length);
        out.push({ ...f, evidence, location, reviewers: reviewer ? [reviewer] : [] });
        continue;
      }
      const i = indexByKey.get(key);
      const prev = out[i];
      const reviewers = [...(Array.isArray(prev.reviewers) ? prev.reviewers : [])];
      if (reviewer && !reviewers.includes(reviewer)) reviewers.push(reviewer);
      const sevRank = (s) => { const k = String(s || '').toUpperCase(); return { S0: 4, S1: 3, S2: 2, S3: 1 }[k] || 0; };
      const prevGate = prev.gate || 'advisory';
      const nextGate = f.gate || 'advisory';
      const gate = strictestGate(prevGate, nextGate);
      const stronger = (GATE_ORDER[nextGate] ?? 0) > (GATE_ORDER[prevGate] ?? 0)
        || ((GATE_ORDER[nextGate] ?? 0) === (GATE_ORDER[prevGate] ?? 0) && sevRank(f.severity) > sevRank(prev.severity));
      const reviewFailed = Boolean(prev.reviewFailed || f.reviewFailed);
      const merged = {
        ...prev,
        ...(stronger ? { issue: f.issue, fix: f.fix, severity: f.severity, category: f.category } : {}),
        gate,
        acked: Boolean(prev.acked && f.acked),
        ackReason: prev.acked && f.acked ? (prev.ackReason || f.ackReason) : undefined,
        reviewers,
        reviewFailed,
        ...(reviewFailed ? { failureReason: prev.reviewFailed ? prev.failureReason : f.failureReason } : {}),
      };
      if (!merged.acked) delete merged.ackReason;
      out[i] = merged;
    }
  }
  return out;
}

/**
 * 草稿落候选 + 本地统一门禁 + 外部审校回执契约/证据落地（grounding）。
 * 绝不修改 chapters/、不推进账本 revision。
 */
export async function recordCandidateAndReview(opts = {}) {
  const root = path.resolve(String(opts.projectRoot || ''));
  const fail = (status, reason, extra = {}) => ({
    ok: false, status, state: status, verdict: REVIEW_FAIL_VERDICT[status], reason, findings: [], runId: opts.runId || null, ...extra,
  });
  let run = null;
  if (opts.runId) {
    try { run = loadRun(root, opts.runId); } catch (err) { return fail('failed', `run 读取失败：${err.message}`); }
    if (!run) return fail('failed', `run 不存在：${opts.runId}`);
  }
  const updateRun = (patch) => {
    if (!run) return;
    try { run = saveRun(root, { ...run, ...patch }); } catch { /* 审计状态写失败由后续门禁兜底 */ }
  };

  let cfg = opts.config;
  if (!cfg) {
    try { cfg = loadConfig(root, {}); } catch (err) { return fail('unavailable', `配置加载失败（fail-closed）：${err.message}`); }
  }
  const chapterNum = Number(opts.chapter || (run && run.chapter) || 0);
  const modeArg = (opts.mode || (run && run.mode)) === 'revision' ? 'revision' : 'append';
  if (!Number.isInteger(chapterNum) || chapterNum < 1) return fail('failed', '缺少有效章号（chapter）');
  const rawDraft = opts.stagingPath || (run && run.draftPath) || null;
  if (!rawDraft || typeof rawDraft !== 'string') return fail('failed', '未提供草稿路径（stagingPath）');

  const paths = inkwellPaths(root);
  const absDraft = path.resolve(root, rawDraft);
  let draftFile = absDraft;
  try {
    if (!isInside(absDraft, root) || absDraft === root) throw new Error('草稿路径越出项目根目录');
    assertRealInside(root, absDraft, { allowNonExistent: false });
    const st = fs.lstatSync(absDraft);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error('草稿必须是普通文件（不接受符号链接）');
    const inStaging = isInside(absDraft, paths.staging) && absDraft !== paths.staging;
    if (!inStaging) {
      fs.mkdirSync(paths.staging, { recursive: true });
      const bytes0 = fs.readFileSync(absDraft);
      draftFile = path.join(paths.staging, `chapter-${String(chapterNum).padStart(2, '0')}-${sha256Hex(bytes0).slice(0, 8)}.md`);
      writeFileAtomic(draftFile, bytes0);
    } else {
      const nums = (path.basename(absDraft).match(/\d+/g) || []).map((d) => Number(d));
      if (!nums.includes(chapterNum)) {
        throw new Error(`草稿文件名须包含本章章号（如 chapter-${String(chapterNum).padStart(3, '0')}.md）：${path.basename(absDraft)}`);
      }
    }
    assertRealInside(root, draftFile, { allowNonExistent: false });
  } catch (err) {
    const reason = `草稿路径校验未通过：${err && err.message ? err.message : String(err)}`;
    updateRun({ state: 'rejected', reason });
    return fail('rejected', reason);
  }

  const bytes = fs.readFileSync(draftFile);
  const candidateSha256 = sha256Hex(bytes);
  const draftText = bytes.toString('utf8');
  const relDraft = relOf(root, draftFile);
  const target = path.join(root, cfg.proseDir || 'chapters', `chapter-${String(chapterNum).padStart(2, '0')}.md`);
  if (fs.existsSync(target)) {
    if (fs.readFileSync(target).equals(bytes)) {
      const f = {
        ruleId: 'INK-DUP-001', gate: 'blocking', severity: 'S1', category: 'consistency',
        location: relOf(root, target), evidence: '', issue: '本章已存在内容完全相同的版本，判定为真重复。',
        fix: '若是合法修订请改用 revision 模式', reason: '与已有版本完全相同（真重复）',
      };
      updateRun({ state: 'rejected', draftPath: draftFile, candidateSha256, reason: f.reason });
      return fail('rejected', '与已有版本完全相同（真重复）', { duplicate: true, findings: [f], candidateSha256 });
    }
    if (modeArg !== 'revision') {
      const reason = '正文已有版本，且本次不是修订模式。旧版本永不覆盖。';
      updateRun({ state: 'rejected', draftPath: draftFile, candidateSha256, reason });
      return fail('rejected', reason, { nonRevisionOverwrite: true, candidateSha256 });
    }
  }

  const reviews = Array.isArray(opts.reviews) ? opts.reviews : [];
  const requireReviews = opts.requireReviews !== false;
  const externalRaw = [];
  const reviewFailures = [];
  const rolesToCollect = requireReviews ? REVIEW_ROLES : [...new Set(reviews.map(reviewRoleOf).filter(Boolean))];
  for (const role of rolesToCollect) {
    const matches = reviews.filter((item) => reviewRoleOf(item) === role);
    const locationBase = relDraft;
    const pushFail = (reason) => {
      const f = reviewFailedFinding(role, reason, locationBase);
      reviewFailures.push(f);
      externalRaw.push(f);
    };
    if (matches.length === 0) {
      if (requireReviews) pushFail('未收到该角色审校回执（reviews 缺失或角色标识不符）');
      continue;
    }
    for (const item of matches) {
      const unwrapped = unwrapReviewItem(item);
      if (unwrapped.failed) { pushFail(unwrapped.reason); continue; }
      const parsed = parseReviewReceipt(unwrapped.raw);
      if (!parsed.ok) { pushFail(parsed.failureReason); continue; }
      const grounded = groundReviewFindings(draftText, parsed.receipt.findings, {
        defaultRuleId: `INK-REV-${role.toUpperCase()}`, reviewer: role,
      });
      for (const g of grounded) {
        if (!g.location) g.location = relDraft;
        externalRaw.push(g);
      }
      const hasDecisionGrade = grounded.some((g) => g.gate === 'blocking' || g.gate === 'review_required');
      if (parsed.effectiveVerdict === 'review' && !hasDecisionGrade) {
        externalRaw.push({
          ruleId: parsed.mappedFromUnknown ? 'INK-REVIEW-UNKNOWN' : 'INK-REVIEW-VERDICT',
          category: 'review_protocol', gate: 'review_required', severity: 'S2', location: relDraft, evidence: '',
          issue: parsed.mappedFromUnknown
            ? `审校角色 ${role} 证据不足或返回 Unknown（unknowns：${parsed.receipt.unknowns.join('；') || '未列明'}），须作者裁决`
            : `审校角色 ${role} 裁决为 review，须作者裁决`,
          fix: '作者审阅后决定修改草稿或签发放行凭据', reviewer: role,
        });
      } else if (parsed.effectiveVerdict === 'block' && !grounded.some((g) => g.gate === 'blocking')) {
        externalRaw.push({
          ruleId: 'INK-REVIEW-BLOCK', category: 'review_protocol', gate: 'blocking', severity: 'S0',
          location: relDraft, evidence: '',
          issue: `审校角色 ${role} 裁决为 block（未给出可定位阻断项明细），须作者裁决`,
          fix: '作者审阅阻断理由后决定退回修改或签发放行凭据', reviewer: role,
        });
      }
    }
  }

  let gate;
  try {
    gate = await ((opts.deps && opts.deps.runPipelineGate) || runPipelineGate)({
      projectRoot: root, chapterPath: draftFile, chapter: chapterNum, mode: modeArg, forCommit: true,
      config: cfg, storyCli: opts.storyCli !== undefined ? opts.storyCli : null,
      overrides: { outlinePath: (run && run.outlinePath) || undefined },
    });
  } catch (err) {
    const reason = `本地门禁执行异常（fail-closed）：${err && err.message ? err.message : String(err)}`;
    updateRun({ state: 'unavailable', draftPath: draftFile, candidateSha256, reason });
    return fail('unavailable', reason, { candidateSha256 });
  }
  if (!gate || gate.localFailure || gate.verdict === 'unavailable') {
    const reason = gate && gate.localFailure ? '本地核心门禁失败（fail-closed），候选稿不晋升' : '门禁不可用（unavailable，fail-closed），候选稿不晋升';
    updateRun({ state: 'unavailable', draftPath: draftFile, candidateSha256, reason });
    return fail('unavailable', reason, {
      findings: (gate && gate.findings) || [], inputSummary: (gate && gate.inputSummary) || null, candidateSha256,
    });
  }

  let acks;
  try { acks = loadAcks(root); } catch (err) {
    const reason = `放行凭据存储不可用（fail-closed）：${err.message}`;
    updateRun({ state: 'unavailable', draftPath: draftFile, candidateSha256, reason });
    return fail('unavailable', reason, { candidateSha256 });
  }
  const ackCtx = { chapter: chapterNum, contentSha256: candidateSha256, mode: modeArg };
  const externalFindings = externalRaw.map((f) => applyAck({ ...f }, acks, ackCtx));
  const merged = mergeFindings([gate.findings || [], externalFindings]).map((f) => applyAck({ ...f }, acks, ackCtx));

  const unacked = merged.filter((f) => !f.acked && (f.gate === 'blocking' || f.gate === 'review_required'));
  const verdict = unacked.length === 0 ? 'pass' : (unacked.some((f) => f.gate === 'blocking') ? 'block' : 'review');
  const ready = unacked.length === 0 && gate.canPromote !== false;
  const status = ready ? 'ready_to_commit' : 'awaiting_author';
  const reason = ready
    ? '本地门禁与外部审校无未放行项，候选稿已就绪，待受控提交'
    : '存在未获作者放行的门禁或审校项，候选稿保留待作者裁决';

  const manifest = saveCandidate({
    projectRoot: root, chapter: chapterNum, filePath: draftFile, stagingPath: draftFile, mode: modeArg,
    verdict, findings: merged, externalFindings, inputSummary: gate.inputSummary,
    gateContentSha256: candidateSha256, runId: opts.runId || null, reason,
  });
  try {
    gatesLogger(root).write({
      kind: 'review-grounding', chapter: chapterNum, candidateSha256,
      externalFindings: externalFindings.length,
      unverifiedEvidence: externalFindings.filter((f) => f.unverifiedEvidence).length,
      reviewFailed: reviewFailures.length, verdict, status,
    });
  } catch { /* 审计写失败不影响状态判定 */ }
  updateRun({
    draftPath: draftFile, candidateId: manifest.candidateId, candidateSha256,
    resultSummary: opts.resultSummary || (run && run.resultSummary) || null,
    externalFindings, verdict, state: status,
  });
  return {
    ok: ready, status, state: status, runId: opts.runId || null, candidateId: manifest.candidateId,
    candidatePath: manifest.candidatePath, candidateSha256, verdict, findings: merged, externalFindings,
    inputSummary: gate.inputSummary || null, reason,
  };
}

/**
 * 构造合法 chapter-delta（严格只用 schema 允许字段；delta.result 非空 fail-closed）。
 * 未裁决记忆提案绝不随章节提交自动入库，只能由作者显式裁决后写入。
 */
export function buildDelta(projectRoot, chapter, opts = {}) {
  const root = path.resolve(String(projectRoot || ''));
  const chapterNum = Number(chapter);
  if (!Number.isInteger(chapterNum) || chapterNum < 1) {
    throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `buildDelta 章号必须是 ≥1 的整数：${chapter}`);
  }
  const firstBodyLine = (text) => {
    const { body } = splitFrontMatter(String(text));
    const lines = String(body || '').split(/\r?\n/).map((l) => l.replace(/^#+\s*/, '').trim()).filter(Boolean);
    return lines.length > 0 ? lines[0].slice(0, 180) : '';
  };
  let result = String(opts.resultSummary || '').trim();
  if (!result && opts.draftText) result = firstBodyLine(opts.draftText);
  if (!result) {
    const eff = effectiveChapterFile(root, chapterNum, opts.config || {});
    if (fs.existsSync(eff)) result = firstBodyLine(fs.readFileSync(eff, 'utf8'));
  }
  if (!result) {
    throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, '无法构造非空 delta.delta.result（缺少本章结果摘要且正文为空），已中止提交（fail-closed）');
  }
  const expectedRevision = opts.expectedStateRevision !== undefined && opts.expectedStateRevision !== null
    ? Number(opts.expectedStateRevision)
    : readState(root).revision;
  const delta = {
    schema_version: 1, chapter: chapterNum, expected_state_revision: expectedRevision,
    mode: opts.mode === 'revision' ? 'revision' : 'append', delta: { result },
  };
  if (opts.chapterTitle) delta.chapter_title = String(opts.chapterTitle);
  if (opts.context && typeof opts.context === 'object' && !Array.isArray(opts.context) && Object.keys(opts.context).length > 0) {
    delta.context = structuredClone(opts.context);
  }
  const facts = Array.isArray(opts.extractFacts) ? opts.extractFacts : [];
  if (Array.isArray(facts) && facts.length > 0) {
    delta.extract = { facts, lessons: Array.isArray(opts.extractLessons) ? opts.extractLessons : [] };
  }
  const errors = validateDelta(delta);
  if (errors.length > 0) {
    throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `delta 构造不合规，已中止提交：${errors.join('；')}`, { errors });
  }
  return delta;
}

const isHashMismatchReason = (reason) => /SHA256|不一致|哈希变化|已被改动|内容在门禁执行期间被修改|哈希与晋升记录不一致/.test(String(reason || ''));

function readBytesIfExists(file) {
  try { return fs.readFileSync(file); } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/** 晋升前快照：用于提交失败时恢复旧正文、promoted 注册表、候选清单、staging 与 submitted 新归档。 */
function capturePromotionSnapshot(root, manifest, chapterNum, config, stateRevision) {
  const targetFile = path.join(root, (config && config.proseDir) || 'chapters', `chapter-${String(chapterNum).padStart(2, '0')}.md`);
  const registryFile = promotedRegistryFile(root);
  const manifestFile = candidateManifestFile(manifest);
  if (!manifestFile) throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, '候选清单路径无法定位，拒绝晋升');
  const manifestBytes = readBytesIfExists(manifestFile);
  if (manifestBytes === null) throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `候选清单不存在：${manifestFile}`);
  const paths = inkwellPaths(root);
  const stagingRaw = manifest.sourceStagingPath || manifest.stagingPath || null;
  const stagingAbs = typeof stagingRaw === 'string' && stagingRaw.trim()
    ? (path.isAbsolute(stagingRaw) ? path.resolve(stagingRaw) : path.resolve(root, stagingRaw)) : null;
  const stagingPath = stagingAbs && isInside(stagingAbs, paths.staging) && stagingAbs !== path.resolve(paths.staging) ? stagingAbs : null;
  const priorSubmitted = fs.existsSync(paths.submitted)
    ? fs.readdirSync(paths.submitted, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name) : [];
  return {
    root, candidateId: manifest.candidateId, chapter: Number(chapterNum), stateRevision, targetFile,
    chapterBytes: readBytesIfExists(targetFile), registryFile, registryBytes: readBytesIfExists(registryFile),
    manifestFile, manifestBytes, stagingPath, stagingBytes: stagingPath ? readBytesIfExists(stagingPath) : null,
    submittedDir: paths.submitted, priorSubmitted,
  };
}

function newlySubmittedArchives(snapshot) {
  if (!fs.existsSync(snapshot.submittedDir)) return [];
  const before = new Set(snapshot.priorSubmitted);
  return fs.readdirSync(snapshot.submittedDir, { withFileTypes: true })
    .filter((e) => e.isFile() && !before.has(e.name))
    .map((e) => path.join(snapshot.submittedDir, e.name));
}

function restorePromotionFile(file, priorBytes, errors, label) {
  try {
    if (priorBytes === null) { if (fs.existsSync(file)) fs.unlinkSync(file); } else writeFileAtomic(file, priorBytes);
    return true;
  } catch (err) {
    errors.push(`${label}:${err && err.message ? err.message : String(err)}`);
    return false;
  }
}

/**
 * 提交失败后的补偿回滚：只恢复晋升前快照所覆盖的产物，不删除不可变版本快照。
 * 恢复失败会写入 recovery 日志并返回 errors，由调用方以 failed 明示，绝不掩盖半提交。
 */
function rollbackPromotion(root, snapshot, { reason = '', archivedTo = null, promotionSnapshotFile = null } = {}) {
  const errors = [];
  const restored = {
    chapter: restorePromotionFile(snapshot.targetFile, snapshot.chapterBytes, errors, 'chapter'),
    promotedRegistry: restorePromotionFile(snapshot.registryFile, snapshot.registryBytes, errors, 'promotedRegistry'),
    manifest: restorePromotionFile(snapshot.manifestFile, snapshot.manifestBytes, errors, 'manifest'),
    staging: false,
    submittedArchiveRemoved: false,
  };
  if (snapshot.stagingPath && snapshot.stagingBytes !== null) {
    try { writeFileAtomic(snapshot.stagingPath, snapshot.stagingBytes); restored.staging = true; } catch (err) {
      errors.push(`staging:${err && err.message ? err.message : String(err)}`);
    }
  } else if (!snapshot.stagingPath) restored.staging = true;

  const candidates = [];
  if (typeof archivedTo === 'string' && archivedTo.trim()) {
    const abs = path.resolve(archivedTo);
    if (isInside(abs, snapshot.submittedDir)) candidates.push(abs);
  }
  for (const file of newlySubmittedArchives(snapshot)) {
    const abs = path.resolve(file);
    if (!candidates.includes(abs) && isInside(abs, snapshot.submittedDir)) candidates.push(abs);
  }
  const newArchive = candidates.find((p) => !snapshot.priorSubmitted.includes(path.basename(p))) || null;
  if (newArchive && restored.staging) {
    try {
      if (fs.existsSync(newArchive)) fs.unlinkSync(newArchive);
      restored.submittedArchiveRemoved = true;
    } catch (err) {
      errors.push(`submittedArchive:${err && err.message ? err.message : String(err)}`);
    }
  }

  let stateRevisionAfter = null;
  try { stateRevisionAfter = readState(root).revision; } catch (err) { stateRevisionAfter = `unreadable:${err && err.message ? err.message : String(err)}`; }
  const payload = {
    kind: 'promotion-commit-rollback', at: new Date().toISOString(),
    candidateId: snapshot.candidateId, chapter: snapshot.chapter, reason,
    stateRevisionBefore: snapshot.stateRevision, stateRevisionAfter, restored, errors,
    retainedPromotionSnapshot: promotionSnapshotFile,
    backups: {
      chapterBase64: snapshot.chapterBytes ? snapshot.chapterBytes.toString('base64') : null,
      promotedRegistryBase64: snapshot.registryBytes ? snapshot.registryBytes.toString('base64') : null,
      manifestBase64: snapshot.manifestBytes ? snapshot.manifestBytes.toString('base64') : null,
      stagingBase64: snapshot.stagingBytes ? snapshot.stagingBytes.toString('base64') : null,
    },
  };
  let recoveryFile = null;
  let logError = null;
  try {
    recoveryFile = path.join(inkwellPaths(root).work, 'recovery', `promotion-rollback-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`);
    writeFileAtomic(recoveryFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  } catch (err) {
    recoveryFile = null;
    logError = err && err.message ? err.message : String(err);
  }
  try {
    decisionsLogger(root).write({
      kind: 'commit-rollback', candidateId: snapshot.candidateId, chapter: snapshot.chapter,
      reason, restored, errors, recoveryFile, at: new Date().toISOString(),
    });
  } catch { /* 审计写失败不覆盖 rollback 结果 */ }
  return { ok: errors.length === 0, restored, errors, recoveryFile, logError, retainedPromotionSnapshot: promotionSnapshotFile };
}

/**
 * 作者放行后的两阶段受控提交：promoteCandidate → commit（账本事务+门禁复核+记忆抽取）。
 * 全程不接受 skipGate；未放行/门禁不可用不调用 commit。
 */
export async function commitApprovedRun(opts = {}) {
  const root = path.resolve(String(opts.projectRoot || ''));
  const base = (extra) => ({ runId: opts.runId || null, ...extra });
  let cfg = opts.config;
  if (!cfg) {
    try { cfg = loadConfig(root, {}); } catch (err) { return base({ ok: false, status: 'unavailable', reason: `配置加载失败：${err.message}` }); }
  }
  let run = null;
  if (opts.runId) {
    try { run = loadRun(root, opts.runId); } catch (err) { return base({ ok: false, status: 'failed', reason: `run 读取失败：${err.message}` }); }
    if (!run) return base({ ok: false, status: 'failed', reason: `run 不存在：${opts.runId}` });
  }
  const updateRun = (patch) => {
    if (!run) return;
    try { run = saveRun(root, { ...run, ...patch }); } catch { /* ignore */ }
  };
  const committedReturn = (chapter, candidateId, revision, committed, text) => ({
    ok: true, status: 'committed', alreadyCommitted: true, runId: opts.runId || null, chapter,
    candidateId, revision, committed, text,
  });

  if (run && run.state === 'committed') {
    const rev = run.revision !== undefined ? run.revision : safeRevision(root);
    return committedReturn(run.chapter, run.candidateId || opts.candidateId || null, rev, run.committed || null,
      `该运行此前已完成提交（第 ${run.chapter} 章，提交时修订号 ${run.revision}），本次幂等返回未重复写入。`);
  }
  const cid = opts.candidateId || (run && run.candidateId);
  if (!cid) return base({ ok: false, status: 'failed', reason: '缺少 candidateId（候选稿未生成或 run 记录不完整）' });
  let manifest;
  try { manifest = loadCandidate(root, cid); } catch (err) {
    return base({ ok: false, status: 'failed', candidateId: cid, reason: `候选清单读取失败：${err.message}` });
  }
  if (!manifest) return base({ ok: false, status: 'failed', candidateId: cid, reason: `候选稿不存在：${cid}` });
  const withManifest = (extra) => base({ candidateId: manifest.candidateId, ...extra });

  if (manifest.committed === true || manifest.status === 'committed') {
    const storedRevision = Number(manifest.committedRevision);
    const committedRevision = Number.isInteger(storedRevision) && storedRevision >= 1
      ? storedRevision : (run && Number.isInteger(Number(run.revision)) ? Number(run.revision) : safeRevision(root));
    const committedSummary = { revision: committedRevision, postOpsOk: true, warnings: [], target: manifest.target || null };
    updateRun({
      state: 'committed', committedAt: manifest.committedAt || new Date().toISOString(),
      revision: committedRevision, candidateId: manifest.candidateId, committed: committedSummary,
    });
    return committedReturn(manifest.chapter, manifest.candidateId, committedRevision, committedSummary,
      `该候选稿此前已完成提交（第 ${manifest.chapter} 章，提交时修订号 ${committedRevision}），本次幂等返回未重复写入。`);
  }

  const chapterNum = Number(opts.chapter || manifest.chapter || (run && run.chapter));
  if (!Number.isInteger(chapterNum) || chapterNum < 1) {
    return withManifest({ ok: false, status: 'failed', reason: `提交章号非法：${opts.chapter || manifest.chapter || (run && run.chapter)}` });
  }
  if (Number(manifest.chapter) !== chapterNum) {
    return withManifest({ ok: false, status: 'failed', reason: `提交章号（${chapterNum}）与候选稿章号（${manifest.chapter}）不一致，拒绝提交` });
  }
  if (run && run.chapter !== undefined && Number(run.chapter) !== chapterNum) {
    return withManifest({ ok: false, status: 'failed', reason: `运行章号（${run.chapter}）与候选稿章号（${manifest.chapter}）不一致，拒绝提交` });
  }
  const mode = manifest.mode === 'revision' ? 'revision' : 'append';
  const storyCli = opts.storyCli !== undefined ? opts.storyCli : null;
  const promoteFn = (opts.deps && opts.deps.promoteCandidate) || promoteCandidate;

  const hasExpectedRevision = opts.expectedRevision !== undefined && opts.expectedRevision !== null && opts.expectedRevision !== '';
  const expectedRevision = hasExpectedRevision ? Number(opts.expectedRevision) : null;
  if (hasExpectedRevision && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
    return withManifest({ ok: false, status: 'failed', errorCode: ErrorCodes.LEDGER_PROJECT_INVALID, reason: `expectedRevision 必须是非负整数：${opts.expectedRevision}` });
  }

  let currentState;
  try { currentState = readState(root); } catch (err) {
    const reason = `账本状态不可用（fail-closed），未晋升候选：${err && err.message ? err.message : String(err)}`;
    updateRun({ state: 'unavailable', reason });
    return withManifest({ ok: false, status: 'unavailable', verdict: 'unavailable', errorCode: err && err.code, reason });
  }
  if (hasExpectedRevision && expectedRevision !== currentState.revision) {
    const reason = `账本修订号不一致：提交方以为 ${expectedRevision}，当前是 ${currentState.revision}。请重读账本后再提交。`;
    updateRun({ state: 'failed', reason });
    return withManifest({ ok: false, status: 'failed', errorCode: ErrorCodes.LEDGER_REVISION_CONFLICT, reason });
  }
  try { loadAcks(root); } catch (err) {
    const reason = `放行凭据存储不可用（fail-closed），未晋升候选：${err && err.message ? err.message : String(err)}`;
    updateRun({ state: 'unavailable', reason });
    return withManifest({ ok: false, status: 'unavailable', verdict: 'unavailable', errorCode: err && err.code, reason });
  }

  // 提交 delta 必须在晋升前构造并校验，避免“正文已晋升、随后 delta 构造失败”。
  let deltaToCommit = opts.delta || null;
  try {
    if (deltaToCommit) {
      const deltaErrors = validateDelta(deltaToCommit);
      if (Number(deltaToCommit.chapter) !== chapterNum) deltaErrors.push(`delta.chapter（${deltaToCommit.chapter}）与候选章号（${chapterNum}）不一致`);
      const deltaMode = deltaToCommit.mode === undefined ? mode : deltaToCommit.mode;
      if (deltaMode !== mode) deltaErrors.push(`delta.mode（${deltaMode}）与候选晋升模式（${mode}）不一致`);
      if (deltaErrors.length > 0) throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `提供的 chapter-delta 不合法：${deltaErrors.join('；')}`);
      if (deltaToCommit.expected_state_revision !== currentState.revision) {
        throw new InkwellError(ErrorCodes.LEDGER_REVISION_CONFLICT,
          `chapter-delta 的 expected_state_revision（${deltaToCommit.expected_state_revision}）与当前账本修订号（${currentState.revision}）不一致，请重读账本后提交`);
      }
    } else {
      let candidateBytes;
      try { candidateBytes = fs.readFileSync(manifest.candidatePath); } catch (err) {
        throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `候选稿读取失败：${err && err.message ? err.message : String(err)}`);
      }
      deltaToCommit = buildDelta(root, chapterNum, {
        mode, resultSummary: opts.resultSummary || opts.summary || (run && run.resultSummary) || null,
        expectedStateRevision: currentState.revision, draftText: candidateBytes.toString('utf8'), config: cfg,
      });
    }
  } catch (err) {
    const label = opts.delta ? '提交 delta 预检失败' : '构造提交 delta 失败';
    const reason = `${label}：${err && err.message ? err.message : String(err)}`;
    updateRun({ state: 'failed', reason });
    return withManifest({ ok: false, status: 'failed', errorCode: err && err.code, reason });
  }

  let snapshot;
  try { snapshot = capturePromotionSnapshot(root, manifest, chapterNum, cfg, currentState.revision); } catch (err) {
    const reason = `晋升前快照失败（fail-closed，未修改正文）：${err && err.message ? err.message : String(err)}`;
    updateRun({ state: 'failed', reason });
    return withManifest({ ok: false, status: 'failed', errorCode: err && err.code, reason });
  }

  const promoteOpts = { projectRoot: root, candidateId: manifest.candidateId, mode, config: cfg, storyCli };
  if (hasExpectedRevision) promoteOpts.expectedRevision = expectedRevision;
  const rollbackOf = (reason, promoteRes) => rollbackPromotion(root, snapshot, {
    reason,
    archivedTo: promoteRes && promoteRes.archivedTo ? promoteRes.archivedTo : null,
    promotionSnapshotFile: promoteRes && promoteRes.snapshot ? promoteRes.snapshot.file : null,
  });

  let promoteRes;
  try { promoteRes = await promoteFn(promoteOpts); } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    const rollback = rollbackOf(`晋升异常：${msg}`);
    const reason = `晋升异常：${msg}${rollback.ok ? '（已回滚晋升前状态）' : '（补偿回滚不完整，见 rollback）'}`;
    updateRun({ state: 'failed', reason });
    return withManifest({ ok: false, status: 'failed', errorCode: err && err.code, reason, rolledBack: rollback.ok, rollback });
  }

  if (!promoteRes || !promoteRes.ok) {
    const st = (promoteRes && promoteRes.status) || 'failed';
    const reason = (promoteRes && promoteRes.reason) || '晋升被拒绝';
    const findings = (promoteRes && promoteRes.findings) || [];
    if (st === 'already-promoted') {
      const effFile = effectiveChapterFile(root, chapterNum, cfg);
      const effSha = fs.existsSync(effFile) ? sha256Hex(fs.readFileSync(effFile)) : null;
      const rec = getPromotedRecord(root, chapterNum);
      if (rec && effSha && rec.sha256 === effSha) {
        promoteRes = { ok: true, status: 'already-promoted', target: effFile, resumed: true };
      } else {
        updateRun({ state: 'failed', reason: '候选已标记晋升但当前生效稿哈希与晋升记录不一致' });
        return withManifest({ ok: false, status: 'failed', reason: '候选已标记晋升但当前生效稿哈希与晋升记录不一致，请重新走审校提交流程' });
      }
    } else if (st === 'unavailable' || (promoteRes && promoteRes.verdict === 'unavailable')) {
      updateRun({ state: 'unavailable', reason });
      return withManifest({ ok: false, status: 'unavailable', reason, findings, inputSummary: (promoteRes && promoteRes.inputSummary) || null });
    } else {
      const unackedF = findings.filter((f) => f && !f.acked && (f.gate === 'blocking' || f.gate === 'review_required'));
      const hardReject = Boolean(promoteRes && (promoteRes.duplicate || promoteRes.nonRevisionOverwrite || st === 'not-found' || isHashMismatchReason(reason)));
      const canAckAndRetry = st === 'awaiting_author'
        || (!hardReject && unackedF.length > 0 && (st === 'rejected' || (promoteRes && promoteRes.verdict) === 'block'));
      const nextStatus = canAckAndRetry ? 'awaiting_author' : 'failed';
      updateRun({ state: nextStatus, reason });
      return withManifest({ ok: false, status: nextStatus, reason, findings });
    }
  }

  let res;
  try {
    res = await commit({ projectRoot: root, delta: deltaToCommit, storyCli, config: cfg });
  } catch (err) {
    const code = err && err.code;
    const msg = (err && err.message) || String(err);
    const rollback = rollbackOf(`账本提交异常：${msg}`, promoteRes);
    const unackedFindings = (err && err.details && Array.isArray(err.details.findings)) ? err.details.findings : [];
    const gateRefusal = code === ErrorCodes.GATE_BLOCKED || Boolean(err && err.details && err.details.verdict);
    const localFailure = Boolean(err && err.details && err.details.localFailure);
    const desiredStatus = gateRefusal ? (localFailure ? 'unavailable' : 'awaiting_author') : 'failed';
    const status = rollback.ok ? desiredStatus : 'failed';
    const reason = `${gateRefusal ? '账本提交前门禁未通过' : '账本提交失败'}${rollback.ok ? '，已回滚候选晋升并恢复正文/候选/staging' : '，且补偿回滚不完整（见 rollback）'}：${msg}`;
    updateRun({ state: status, reason });
    const findings = gateRefusal
      ? (unackedFindings.length > 0 ? unackedFindings : [{
        ruleId: 'INK-COMMIT-GATE', gate: localFailure ? 'blocking' : 'review_required', issue: msg,
      }])
      : undefined;
    if (gateRefusal && findings) {
      try {
        writeFileAtomic(path.join(inkwellPaths(root).work, 'commit-gate-findings.json'), `${JSON.stringify({
          chapter: chapterNum, candidateId: manifest.candidateId, findings, reason: msg, at: new Date().toISOString(),
        }, null, 2)}\n`, 'utf8');
      } catch { /* 审计缓存失败不阻断主流程 */ }
    }
    return withManifest({
      ok: false, status, verdict: status === 'awaiting_author' ? 'review' : (status === 'unavailable' ? 'unavailable' : 'failed'),
      chapter: chapterNum, errorCode: code, reason, ...(findings ? { findings } : {}),
      rolledBack: rollback.ok, rollback,
    });
  }

  if (!res || !res.ok) {
    const msg = (res && res.reason) || '账本提交未成功';
    const rollback = rollbackOf(`账本提交未成功：${msg}`, promoteRes);
    const reason = `${msg}${rollback.ok ? '（已回滚候选晋升并恢复正文/候选/staging）' : '（补偿回滚不完整，见 rollback）'}`;
    updateRun({ state: 'failed', reason });
    return withManifest({ ok: false, status: 'failed', reason, committed: res || null, rolledBack: rollback.ok, rollback });
  }

  try {
    const findingsFile = path.join(inkwellPaths(root).work, 'commit-gate-findings.json');
    if (fs.existsSync(findingsFile)) fs.unlinkSync(findingsFile);
  } catch { /* 清理失败不阻断已提交事务 */ }
  let committedManifest = null;
  let markerWarning = null;
  try {
    committedManifest = markCandidateCommitted(root, manifest.candidateId, { revision: res.revision, runId: opts.runId || null });
  } catch (err) {
    markerWarning = `提交已成功，但候选 committed 幂等标记写入失败：${err && err.message ? err.message : String(err)}`;
  }
  const warnings = [...(Array.isArray(res.warnings) ? res.warnings : []), ...(markerWarning ? [markerWarning] : [])];
  const committedSummary = {
    revision: res.revision, postOpsOk: res.postOpsOk, warnings,
    target: (res.applied && res.applied.file) || effectiveChapterFile(root, chapterNum, cfg),
  };
  updateRun({
    state: 'committed', committedAt: (committedManifest && committedManifest.committedAt) || new Date().toISOString(),
    revision: res.revision, candidateId: manifest.candidateId, committed: committedSummary,
  });
  try {
    decisionsLogger(root).write({
      kind: 'chapter-commit-approved', chapter: chapterNum, candidateId: manifest.candidateId,
      revision: res.revision, runId: opts.runId || null,
    });
  } catch { /* 审计写失败不回滚已提交事务 */ }
  const memoryWritten = (res.memory && Array.isArray(res.memory.written)) ? res.memory.written.length : 0;
  const memoryConflicts = (res.memory && Array.isArray(res.memory.conflicts)) ? res.memory.conflicts.length : 0;
  return {
    ok: true, status: 'committed', runId: opts.runId || null, chapter: chapterNum, candidateId: manifest.candidateId,
    revision: res.revision, postOpsOk: res.postOpsOk, warnings, memory: res.memory,
    mirrorConsistent: res.mirrorConsistent, committed: res, inputSummary: res.inputSummary || null,
    text: `已提交第 ${chapterNum} 章，账本修订号推进到 ${res.revision}，写入记忆 ${memoryWritten} 条（冲突 ${memoryConflicts} 条）。`,
  };
}
