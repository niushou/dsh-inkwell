/**
 * 记忆提案的作者裁决（工作台专用受控后端）。
 *
 * 提案文件由 `inkwell_memory_propose` 经 proposal-inbox 写入受保护目录 `.inkwell/memory-inbox/`；
 * 作者裁决记录只写入受保护审计目录的 `墨井/audit/decisions.log`（raw fs 工具不可写），
 * 绝不写 `acks.json`：acks 只用于门禁/候选放行（issueAuthorAck）。
 *
 * 批准调用既有 `extractMemory`（与章节提交完全同源的 validateRecord / 冲突策略 / 幂等写入）；
 * 驳回只记审计、不写正式记忆。裁决在收件箱文件锁 + proposalSha256 CAS 下完成，
 * 且先写审计再回写提案状态，避免重复批准。
 */
import path from 'node:path';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { decisionsLogger, readAudit } from '../core/logger.js';
import { validateRecord } from './store.js';
import { extractMemory } from '../ledger/commit.js';
import {
  inboxProposalFiles, assertProposalIntegrity, migrateLegacyProposals, updateProposalStatus,
} from './proposal-inbox.js';

const DECISION_KIND = 'memory-proposal-decision';
const PROPOSAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

function normalizeProposalId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id || !PROPOSAL_ID_RE.test(id) || id.includes('..')) {
    throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, `非法的记忆提案编号：${String(value)}`);
  }
  return id;
}

function normalizeDecision(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'approve' || v === 'approved') return 'approve';
  if (v === 'reject' || v === 'rejected') return 'reject';
  throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, 'decision 只能是 approve 或 reject');
}

/** 读取作者对提案的最近一次裁决（proposalId → 最后一条记录）。 */
export function readProposalDecisions(root) {
  const map = new Map();
  for (const entry of readAudit(root, 'decisions.log')) {
    if (!entry || typeof entry !== 'object' || entry.kind !== DECISION_KIND) continue;
    const id = typeof entry.proposalId === 'string' ? entry.proposalId : null;
    if (!id) continue;
    map.set(id, entry);
  }
  return map;
}

/** 已裁决（批准或驳回）的 proposalId 集合。 */
export function decidedProposalIds(root) {
  return new Set(readProposalDecisions(root).keys());
}

/**
 * 列出所有提案及其裁决状态。不修改正式记忆库。
 * @returns {Array<object>}
 */
export function listMemoryProposals(root) {
  const projectRoot = path.resolve(String(root || ''));
  try { migrateLegacyProposals(projectRoot); } catch { /* 迁移失败不掩盖读取错误 */ }
  const decisions = readProposalDecisions(projectRoot);
  const out = [];
  for (const item of inboxProposalFiles(projectRoot)) {
    const parsed = item.parsed;
    if (!parsed || !parsed.record || typeof parsed.record !== 'object') {
      out.push({
        proposalId: item.name.replace(/\.json$/, ''),
        roleId: null,
        proposalFile: item.file,
        status: 'invalid',
        parseError: parsed ? '不是合法的 memory-proposal（缺少 record）' : 'JSON 解析失败',
        record: null,
        validationErrors: [],
      });
      continue;
    }
    const record = parsed.record;
    const proposalId = typeof parsed.proposalId === 'string' && parsed.proposalId ? parsed.proposalId : item.name.replace(/\.json$/, '');
    const decision = decisions.get(proposalId) || null;
    const status = decision
      ? (decision.decision === 'approve' ? 'approved' : 'rejected')
      : (parsed.status === 'approved' || parsed.status === 'rejected' ? parsed.status : 'pending');
    const validationErrors = validateRecord(record);
    out.push({
      proposalId,
      roleId: typeof parsed.roleId === 'string' && parsed.roleId ? parsed.roleId : null,
      proposalFile: item.file,
      proposalSha256: parsed.proposalSha256 || null,
      by: parsed.by || null,
      chapter: Number.isInteger(Number(parsed.chapter)) ? Number(parsed.chapter) : null,
      createdAt: parsed.createdAt || null,
      record,
      validationErrors,
      status,
      decision: decision ? {
        decision: decision.decision,
        reason: decision.reason || '',
        by: decision.by || 'author',
        channel: decision.channel || 'slash',
        at: decision.at || null,
      } : null,
    });
  }
  return out;
}

/**
 * 作者裁决单条记忆提案。只有作者通道调用本函数；by 固定为 author。
 * approve 复用 extractMemory（与章节提交同一记忆写入链）；reject 只写审计。
 * @param {string} root
 * @param {{proposalId:string, decision:'approve'|'reject', reason:string, by?:string, channel?:string}} input
 */
export function decideMemoryProposal(root, input = {}) {
  const projectRoot = path.resolve(String(root || ''));
  const proposalId = normalizeProposalId(input.proposalId);
  const decision = normalizeDecision(input.decision);
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason) throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, '作者裁决必须填写理由（reason）');
  const by = input.by || 'author';
  if (by !== 'author') {
    throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, '记忆提案只能由作者本人裁决（by 必须是 author）', { by });
  }
  const channel = input.channel || 'slash';
  if (channel !== 'slash' && channel !== 'cli') {
    throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, `非法裁决通道：${String(channel)}`);
  }
  const proposals = listMemoryProposals(projectRoot);
  const item = inboxProposalFiles(projectRoot).find((p) => p.parsed && p.parsed.proposalId === proposalId);
  if (!item) {
    throw new InkwellError(ErrorCodes.MEMORY_PROPOSAL_NOT_FOUND, `未找到记忆提案：${proposalId}`, { proposalId });
  }
  assertProposalIntegrity(item);
  const hit = proposals.find((p) => p.proposalId === proposalId);
  if (hit.status !== 'pending') {
    throw new InkwellError(ErrorCodes.MEMORY_PROPOSAL_DECIDED, `记忆提案已有裁决（${hit.status}）：${proposalId}`, {
      proposalId,
      status: hit.status,
      decision: hit.decision,
    });
  }
  if (hit.validationErrors && hit.validationErrors.length > 0) {
    throw new InkwellError(
      ErrorCodes.MEMORY_SCHEMA_INVALID,
      `记忆提案不合规，无法裁决：${hit.validationErrors.join('；')}`,
      { proposalId, errors: hit.validationErrors },
    );
  }

  let memory = null;
  if (decision === 'approve') {
    memory = extractMemory(projectRoot, {
      chapter: hit.chapter === null ? 0 : hit.chapter,
      extract: { facts: [hit.record], lessons: [] },
    });
    if (memory.skipped && memory.skipped.length > 0) {
      throw new InkwellError(ErrorCodes.MEMORY_SCHEMA_INVALID, `记忆提案未能写入：${JSON.stringify(memory.skipped)}`, {
        proposalId,
        memory,
      });
    }
    if ((!memory.written || memory.written.length === 0)
      && (!memory.duplicates || memory.duplicates.length === 0)) {
      throw new InkwellError(ErrorCodes.MEMORY_SCHEMA_INVALID, '记忆提案未产生任何写入或幂等命中，已拒绝标记批准', {
        proposalId,
        memory,
      });
    }
  }

  const decisionRecord = decisionsLogger(projectRoot).write({
    kind: DECISION_KIND,
    proposalId,
    recordId: hit.record.id,
    roleId: hit.roleId,
    chapter: hit.chapter,
    proposalSha256: item.parsed.proposalSha256,
    decision,
    reason,
    by: 'author',
    channel,
  });

  updateProposalStatus(projectRoot, proposalId, { status: decision === 'approve' ? 'approved' : 'rejected', decisionReason: reason });

  return {
    proposalId,
    decision,
    status: decision === 'approve' ? 'approved' : 'rejected',
    audit: decisionRecord,
    memory,
  };
}

export { DECISION_KIND };
