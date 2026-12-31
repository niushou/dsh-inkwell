/**
 * 单章循环 S0–S10 薄驱动（业务状态机收敛在 pipeline.js）。
 *
 * 每一步都是「调用 → 判定 → 前进 / 回退」的显式分支，不把流程交给模型自由发挥。
 * 铁律：
 *  - ctx.onDecision 仅作「通知作者有待裁决项」的回调，返回值完全忽略，绝不据其放行；
 *  - 放行只认 墨井/audit/acks.json 中由作者签发的有效凭据；
 *  - 不直接拼装 evaluate 散参、不直接调 commit，统一走 prepareChapterRun / recordCandidateAndReview / commitApprovedRun。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { loadConfig } from '../core/config.js';
import { renderSceneRequirement } from '../context/packer.js';
import { buildDepGraph } from '../context/dep-graph.js';
import { loadContractForRole } from './contracts.js';
import { buildOutputSchema } from './dispatcher.js';
import { buildHandoffNote } from './delegate.js';
import { REVIEW_RECEIPT_SCHEMA, buildReviewReturnNote } from '../plugin/review-protocol.js';
import {
  prepareChapterRun,
  recordCandidateAndReview,
  commitApprovedRun,
  loadRun,
} from './pipeline.js';

function pickDraftFile(files, root) {
  for (const rel of Array.isArray(files) ? files : []) {
    if (!rel || typeof rel !== 'string') continue;
    const abs = path.isAbsolute(rel) ? rel : path.resolve(root, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
  }
  return null;
}

function buildReviewTaskPackage(root, draftFile, taskPackageText) {
  let body = '';
  try { body = fs.readFileSync(draftFile, 'utf8'); } catch { body = ''; }
  return [
    '【审校任务（只读，不改稿、不落盘）】',
    `正文草稿文件：${draftFile}`,
    '请按审校回执契约输出 verdict / findings / unknowns；每条 finding 的 evidence 必须逐字摘自下方原稿。',
    '',
    '【被审原稿】',
    body.slice(0, 60000),
    '',
    '【背景任务包摘要（供核对上下文，前 3000 字）】',
    String(taskPackageText || '').slice(0, 3000),
  ].join('\n');
}

function fromCommitResult(com, extra) {
  return {
    ok: Boolean(com && com.ok),
    status: (com && com.status) || (com && com.ok ? 'committed' : 'failed'),
    state: (com && com.status) || 'failed',
    at: com && com.ok ? 'S10' : (com && com.status === 'awaiting_author' ? 'S8' : 'S9'),
    chapter: (com && com.chapter) || (extra && extra.chapter) || null,
    runId: (com && com.runId) || (extra && extra.runId) || null,
    candidateId: (com && com.candidateId) || (extra && extra.candidateId) || null,
    revision: com ? com.revision : undefined,
    committed: (com && com.committed) || null,
    memory: (com && com.memory) || undefined,
    mirrorConsistent: com && com.mirrorConsistent !== undefined ? com.mirrorConsistent : undefined,
    reason: (com && com.reason) || '',
    findings: (com && com.findings) || (extra && extra.findings) || [],
    ...(extra || {}),
  };
}

/**
 * 单章循环。
 * @param {object} ctx
 * @param {string} ctx.projectRoot
 * @param {number} [ctx.chapter]
 * @param {string} [ctx.runId] 传已有 runId 且已有候选稿时走恢复提交
 * @param {string} [ctx.stagingPath] 外部已写好的草稿路径（跳过 S5 派单写作）
 * @param {string} [ctx.externalDraft] 兼容别名，同 stagingPath
 * @param {object[]} [ctx.reviews] 外部审校结果（不派发审校子代理时使用）
 * @param {object} [ctx.dispatcher] 宿主 subagents 派发器
 */
export async function runChapterLoop(ctx = {}) {
  const root = path.resolve(String(ctx.projectRoot || ''));
  const trace = [];
  const step = (id, status, detail) => {
    trace.push({ id, status, detail: detail === undefined ? null : detail });
  };

  let config;
  try {
    config = ctx.config || loadConfig(root, {});
  } catch (err) {
    return { ok: false, status: 'unavailable', at: 'S0', reason: `配置加载失败：${err.message}`, trace };
  }
  const startedAt = Date.now();
  const maxRunMinutes = Number(config.maxRunMinutes) > 0 ? Number(config.maxRunMinutes) : 15;
  const maxPromptBytes = Number(config.maxDelegationPromptBytes) > 0 ? Number(config.maxDelegationPromptBytes) : 24000;
  const deadline = startedAt + maxRunMinutes * 60000;
  const needsHuman = (at, reason, extra = {}) => ({
    ok: false, status: 'NEEDS_HUMAN', state: 'NEEDS_HUMAN', at, chapter: ctx && ctx.chapter ? ctx.chapter : null,
    runId: (extra && extra.runId) || null, reason, trace, ...extra,
  });
  const checkPromptBudget = (text) => Buffer.byteLength(String(text || ''), 'utf8');

  // 恢复路径：已有候选稿时凭作者放行凭据恢复提交
  if (ctx.runId) {
    let existingRun = null;
    try { existingRun = loadRun(root, ctx.runId); } catch (err) {
      return { ok: false, status: 'failed', at: 'S8', reason: `run 读取失败：${err.message}`, trace };
    }
    if (existingRun && existingRun.candidateId && !ctx.stagingPath && !ctx.externalDraft) {
      step('S8', 'resume', `凭候选 ${existingRun.candidateId} 与当前作者放行凭据恢复提交`);
      const com = await commitApprovedRun({
        projectRoot: root,
        runId: ctx.runId,
        expectedRevision: ctx.expectedRevision,
        delta: ctx.delta,
        resultSummary: ctx.resultSummary,
        storyCli: ctx.storyCli !== undefined ? ctx.storyCli : null,
        config,
      });
      step('S9', com.ok ? 'ok' : com.status, com.ok ? { revision: com.revision } : com.reason);
      if (com.ok) step('S10', 'ok', { revision: com.revision });
      return { ...fromCommitResult(com, { chapter: existingRun.chapter, trace }), trace };
    }
  }

  // S0–S4：预检 / 承接 / 依赖图 / 上下文装配 / 写前闸（统一由 prepareChapterRun 完成）
  const prep = await prepareChapterRun({
    projectRoot: root,
    chapter: ctx.chapter,
    outlinePath: ctx.outlinePath,
    mode: ctx.mode === 'revision' ? 'revision' : 'append',
    allowOverBudget: ctx.allowOverBudget === true,
    config,
    deps: ctx.deps,
  });
  step('S0', prep.outlinePath ? 'ok' : 'blocked', prep.outlinePath ? { outline: prep.outlinePath } : prep.reason);
  step('S3', prep.withinBudget === false ? 'over-budget' : 'ok', prep.taskPackage || null);
  step('S4', prep.ok ? 'ok' : 'blocked', prep.ok ? { state: prep.state, warnings: prep.warnings || [] } : prep.reason);
  if (!prep.ok) {
    return {
      ok: false,
      status: prep.status,
      state: prep.state,
      at: 'S4',
      runId: prep.runId || null,
      reason: prep.reason,
      findings: prep.findings || [],
      taskPackage: prep.taskPackage || null,
      warnings: prep.warnings || [],
      trace,
    };
  }

  const chapter = prep.chapter;
  const mode = prep.mode;

  // 预算门：修订轮数 / 单次编排时长（超限转作者裁决，不再继续消耗子代理）
  const revisionRounds = Number.isInteger(ctx.revisionRound) ? ctx.revisionRound : (ctx.mode === 'revision' || mode === 'revision' ? 1 : 0);
  if (revisionRounds > config.maxRevisionRounds) {
    return { ...needsHuman('S5', `修订轮数 ${revisionRounds} 超过上限 ${config.maxRevisionRounds}，转作者裁决（NEEDS_HUMAN）`, { chapter, runId: prep.runId }), chapter, runId: prep.runId };
  }
  if (Date.now() > deadline) {
    return { ...needsHuman('S5', `单次编排超过 ${maxRunMinutes} 分钟上限，转作者裁决（NEEDS_HUMAN）`, { chapter, runId: prep.runId }), chapter, runId: prep.runId };
  }

  // S5：写作（外部草稿优先；其次宿主 dispatcher 派 writer）
  let draftFile = ctx.stagingPath || ctx.externalDraft || null;
  let writerSummary = ctx.resultSummary || '';
  let writerStructured = null;

  if (!draftFile && ctx.dispatcher && ctx.dispatcher.available) {
    try {
      const writerBytes = checkPromptBudget(prep.taskPackageText);
      if (writerBytes > maxPromptBytes) {
        return { ...needsHuman('S5', `写手提示词 ${writerBytes} 字节超过上限 ${maxPromptBytes}（DELEGATION_PROMPT_TOO_LARGE），请缩减任务包后重试`, { chapter, runId: prep.runId, code: 'DELEGATION_PROMPT_TOO_LARGE' }), chapter, runId: prep.runId };
      }
      const writerContract = (ctx.contracts && ctx.contracts.writer) || loadContractForRole('writer') || { output_contract: {} };
      const wRes = await ctx.dispatcher.dispatch({
        role: 'writer',
        preset: 'inkwell-writer',
        label: `写第 ${chapter} 章`,
        taskPackage: prep.taskPackageText,
        cwd: root,
        chapter,
        outputSchema: buildOutputSchema(writerContract),
        handoffNote: buildHandoffNote('inkwell-writer', writerContract),
      });
      writerStructured = (wRes && wRes.structured) || null;
      writerSummary = (writerStructured && writerStructured.summary) || '';
      draftFile = pickDraftFile(writerStructured && writerStructured.files, root);
    } catch (err) {
      step('S5', 'blocked', err.message);
      return { ok: false, status: 'draft_failed', at: 'S5', runId: prep.runId, chapter, reason: `写手派单失败：${err.message}`, trace };
    }
  }
  if (!draftFile && ctx.dispatcher && ctx.dispatcher.available) {
    const stagingFallback = path.join(root, '.inkwell', 'staging');
    if (fs.existsSync(stagingFallback)) {
      const recent = fs.readdirSync(stagingFallback)
        .filter((n) => n.endsWith('.md'))
        .map((n) => path.join(stagingFallback, n))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      if (recent.length > 0) draftFile = recent[0];
    }
  }

  if (!draftFile) {
    step('S5', 'blocked', '宿主不可用且未提供外部稿件，或写手未产出正文文件');
    return { ok: false, status: 'draft_failed', at: 'S5', runId: prep.runId, chapter, reason: '无写作产出（宿主 subagents 不可用且未提供草稿路径，或写手未产出可定位的正文文件）', trace };
  }
  step('S5', 'ok', { draftFile, writerSummary: Boolean(writerSummary) });

  // S7：评审（外部传入 reviews 优先；否则有 dispatcher 时派 continuity + lint）
  let reviews = Array.isArray(ctx.reviews) ? ctx.reviews : null;
  if (!reviews && ctx.dispatcher && ctx.dispatcher.available) {
    const graph = buildDepGraph(root, chapter);
    const reviewTaskPackage = [
      buildReviewTaskPackage(root, draftFile, prep.taskPackageText),
      graph.requiredScenes.length > 0 ? `必写场景：${graph.requiredScenes.map((s) => renderSceneRequirement(s)).join('；')}` : '',
    ].filter(Boolean).join('\n');
    if (Date.now() > deadline) {
      return { ...needsHuman('S7', `单次编排超过 ${maxRunMinutes} 分钟上限，转作者裁决（NEEDS_HUMAN）`, { chapter, runId: prep.runId }), chapter, runId: prep.runId };
    }
    const reviewBytes = checkPromptBudget(reviewTaskPackage);
    if (reviewBytes > maxPromptBytes) {
      return { ...needsHuman('S7', `审校提示词 ${reviewBytes} 字节超过上限 ${maxPromptBytes}（DELEGATION_PROMPT_TOO_LARGE），请缩减原稿摘录后重试`, { chapter, runId: prep.runId, code: 'DELEGATION_PROMPT_TOO_LARGE' }), chapter, runId: prep.runId };
    }
    const reviewJobs = ['continuity', 'lint'].map((role) => ({
      role,
      preset: `inkwell-${role}`,
      label: `审校第 ${chapter} 章`,
      taskPackage: reviewTaskPackage,
      cwd: root,
      chapter,
      outputSchema: REVIEW_RECEIPT_SCHEMA,
      handoffNote: buildReviewReturnNote(),
    }));
    reviews = await ctx.dispatcher.dispatchParallel(reviewJobs);
  }
  if (!reviews) reviews = [];
  step('S7', 'ok', { reviewersProvided: reviews.length });

  const rec = await recordCandidateAndReview({
    projectRoot: root,
    runId: prep.runId,
    chapter,
    stagingPath: draftFile,
    reviews,
    mode,
    config,
    storyCli: ctx.storyCli !== undefined ? ctx.storyCli : null,
    resultSummary: writerSummary || undefined,
    deps: ctx.deps,
  });

  if (rec.status !== 'ready_to_commit') {
    if (typeof ctx.onDecision === 'function') {
      // 仅通知作者/上层 UI；返回值绝不用于签发 ack 或改变放行状态
      try {
        await ctx.onDecision({
          chapter,
          runId: prep.runId,
          candidateId: rec.candidateId,
          status: rec.status,
          verdict: rec.verdict,
          findings: rec.findings,
          trace,
        });
      } catch { /* 通知回调异常不影响 fail-closed 状态 */ }
    }
    step('S8', rec.status === 'awaiting_author' ? 'awaiting_author' : rec.status, rec.reason);
    return {
      ok: false,
      status: rec.status,
      state: rec.status,
      at: rec.status === 'awaiting_author' ? 'S8' : (rec.status === 'rejected' ? 'S6' : 'S7'),
      chapter,
      runId: prep.runId,
      candidateId: rec.candidateId || null,
      candidateSha256: rec.candidateSha256 || null,
      reason: rec.reason,
      findings: rec.findings || [],
      verdict: rec.verdict,
      gate: { verdict: rec.verdict, findings: rec.findings || [], inputSummary: rec.inputSummary || null },
      inputSummary: rec.inputSummary || null,
      taskPackage: prep.taskPackage,
      trace,
    };
  }

  step('S8', 'skipped', '无未放行的待裁决项');
  if (Date.now() > deadline) {
    return { ...needsHuman('S9', `单次编排超过 ${maxRunMinutes} 分钟上限，转作者裁决（NEEDS_HUMAN）`, { chapter, runId: prep.runId }), chapter, runId: prep.runId, candidateId: rec.candidateId || null };
  }
  const com = await commitApprovedRun({
    projectRoot: root,
    runId: prep.runId,
    candidateId: rec.candidateId,
    expectedRevision: prep.expectedRevision,
    delta: ctx.delta,
    resultSummary: writerSummary || undefined,
    storyCli: ctx.storyCli !== undefined ? ctx.storyCli : null,
    config,
  });
  step('S9', com.ok ? 'ok' : com.status, com.ok ? { revision: com.revision, mirrorConsistent: com.mirrorConsistent } : com.reason);
  if (com.ok) step('S10', 'ok', { revision: com.revision });

  return {
    ...fromCommitResult(com, { chapter, trace }),
    gate: { verdict: rec.verdict, findings: rec.findings, inputSummary: rec.inputSummary },
    findings: rec.findings,
    inputSummary: rec.inputSummary || null,
    taskPackage: prep.taskPackage,
    writerStructured,
    trace,
  };
}

export { ErrorCodes, InkwellError };
