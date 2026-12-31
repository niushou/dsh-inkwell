/**
 * 墨井模型工具的安全展示摘要，供宿主 tool/result.meta 持久化与 Web 工具卡片读取。
 * 只包含状态/计数/短标识；不包含正文、任务包全文、完整报告、记忆全文或任何凭据。
 */
function countByGate(findings) {
  const list = Array.isArray(findings) ? findings : [];
  return {
    total: list.length,
    blocking: list.filter((f) => f && f.gate === 'blocking').length,
    review: list.filter((f) => f && f.gate === 'review_required').length,
    advisory: list.filter((f) => f && f.gate === 'advisory').length,
    acked: list.filter((f) => f && f.acked === true).length,
  };
}

function shortText(value, max = 240) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/**
 * @param {string} toolName wire 工具名
 * @param {object} args 已校验入参
 * @param {object} value 工具 canonical 返回值
 * @returns {object} JSON-safe 摘要（tool/version 标记）
 */
export function presentationMetaForTool(toolName, args, value) {
  const v = value && typeof value === 'object' ? value : {};
  const base = { v: 1, tool: toolName };
  switch (toolName) {
    case 'inkwell_doctor': {
      const report = v.report || {};
      return {
        ...base,
        healthy: Boolean(report.healthy),
        storyOk: Boolean(report.isStoryProject),
        profileLabel: report.config?.profileLabel || null,
        revision: report.ledger?.revision ?? null,
        ledgerCorrupt: Boolean(report.ledger?.corrupt || report.ledger?.stateCorrupt),
        acksCorrupt: Boolean(report.acksCorrupt),
        warnings: Array.isArray(report.warnings) ? report.warnings.length : 0,
        contractsPassed: report.contracts?.passed ?? null,
        contractsTotal: report.contracts?.total ?? null,
      };
    }
    case 'inkwell_context_pack':
      return {
        ...base,
        chapter: v.chapter ?? args?.chapter ?? null,
        tokens: v.tokens ?? null,
        budget: v.budget ?? null,
        withinBudget: Boolean(v.withinBudget),
        omissions: Array.isArray(v.omissions) ? v.omissions.length : 0,
        roleId: v.roleId || null,
      };
    case 'inkwell_gate_check': {
      const gates = countByGate(v.findings);
      return {
        ...base,
        verdict: v.verdict || 'unknown',
        localFailure: Boolean(v.localFailure),
        canPromote: Boolean(v.canPromote),
        canCommit: Boolean(v.canCommit),
        findings: gates,
        contentSha256: v.contentSha256 || null,
      };
    }
    case 'inkwell_structure_report': {
      const report = v.report || {};
      return {
        ...base,
        ready: Boolean(report.ready),
        total: report.total ?? 0,
        declared: report.declared ?? 0,
        covered: report.coverage?.covered ?? null,
        missingStages: Array.isArray(report.coverage?.missing) ? report.coverage.missing.length : null,
        blocking: Array.isArray(report.findings) ? report.findings.filter((f) => f && f.gate === 'blocking').length : 0,
      };
    }
    case 'inkwell_submit_chapter':
      return {
        ...base,
        ok: Boolean(v.ok),
        status: v.status || null,
        verdict: v.verdict || null,
        candidateId: v.candidateId || null,
        candidateSha256: v.candidateSha256 || null,
        target: v.target || null,
        findings: countByGate(v.findings),
        reason: shortText(v.reason),
      };
    case 'inkwell_memory_search':
      return {
        ...base,
        count: typeof v.count === 'number' ? v.count : (Array.isArray(v.hits) ? v.hits.length : 0),
        query: shortText(args?.query, 80),
      };
    case 'inkwell_memory_propose':
      return {
        ...base,
        status: v.status || null,
        recordId: v.recordId || null,
      };
    case 'inkwell_decision_record':
      return {
        ...base,
        status: v.status || null,
        by: v.by || null,
        ackWritten: Boolean(v.ackWritten),
        decisionId: shortText(args?.decisionId, 120),
        accept: args?.accept === true,
      };
    case 'inkwell_chapter_commit':
      return {
        ...base,
        ok: Boolean(v.ok),
        status: v.status || null,
        revision: Number.isInteger(Number(v.revision)) ? Number(v.revision) : null,
        candidateId: v.candidateId || null,
        chapter: v.chapter ?? null,
        alreadyCommitted: v.alreadyCommitted === true,
        errorCode: v.errorCode || null,
        findings: countByGate(v.findings),
        reason: shortText(v.reason),
        ...(v.rolledBack === true ? { rolledBack: true } : {}),
      };
    case 'inkwell_submit_outline':
    case 'inkwell_submit_setting':
      return {
        ...base,
        ok: Boolean(v.ok),
        status: v.status || null,
        target: v.target || null,
        relPath: v.relPath || null,
        snapshot: Boolean(v.snapshot),
      };
    case 'inkwell_run_chapter':
      return {
        ...base,
        ok: Boolean(v.ok),
        status: v.status || null,
        chapter: v.chapter ?? args?.chapter ?? null,
        runId: v.runId || null,
        candidateId: v.candidateId || null,
        code: shortText(v.code, 120) || null,
        reason: shortText(v.reason),
      };
    case 'inkwell_review_submit': {
      const gates = countByGate(v.findings);
      return {
        ...base,
        ok: Boolean(v.ok),
        status: v.status || null,
        verdict: v.verdict || null,
        chapter: v.chapter ?? args?.chapter ?? null,
        candidateId: v.candidateId || null,
        findings: gates,
        externalFindings: Array.isArray(v.externalFindings) ? v.externalFindings.length : 0,
        code: shortText(v.code, 120) || null,
      };
    }
    default:
      return {
        ...base,
        ...(typeof v.ok === 'boolean' ? { ok: v.ok } : {}),
        ...(typeof v.status === 'string' ? { status: v.status } : {}),
      };
  }
}

export function readInkwellToolMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || meta.v !== 1 || typeof meta.tool !== 'string') return null;
  return meta;
}
