/**
 * 外部审校回执协议（continuity / lint 等只读审校角色）。
 *
 * 契约要点：
 *  1. 回执必须是结构化 JSON（verdict + findings），非 JSON / 非 completed 一律按 review_failed 处理（绝不当作 0 findings 放行）；
 *  2. verdict 允许 `Unknown`（或携带非空 unknowns）——证据不足不是通过，统一映射为 `review`（待作者裁决）；
 *  3. grounding：非 omission 类 finding 的 evidence 必须逐字出现在被审稿中，否则降为 advisory 并标 unverifiedEvidence（留痕不删除）；
 *     omission（遗漏类）无法引原文，必须有 location/position 位置说明才保留 review_required（最高不超过 review_required）。
 */
import { validateJsonSchema } from '../subagent/json-schema.js';
import { contentBlocksToText, extractJsonObject } from '../orchestrator/dispatcher.js';

export const REVIEW_RECEIPT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['verdict', 'findings'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'review', 'block', 'Unknown'] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['issue'],
        properties: {
          ruleId: { type: 'string' },
          category: { type: 'string' },
          severity: { type: 'string' },
          evidence: { type: 'string' },
          location: { type: 'string' },
          issue: { type: 'string' },
          alternativeExplanation: { type: 'string' },
          fix: { type: 'string' },
          confidence: { type: 'number' },
        },
        additionalProperties: true,
      },
    },
    unknowns: { type: 'array', items: { type: 'string' } },
  },
  additionalProperties: true,
});

const VALID_GATES = new Set(['blocking', 'review_required', 'advisory']);

function failure(reason, extra = {}) {
  return { ok: false, errorCode: 'REVIEW_FAILED', failureReason: reason, reason };
}

function collectCandidateObjects(input) {
  const out = [];
  const pushObj = (v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) out.push(v);
  };
  if (typeof input === 'string') {
    pushObj(extractJsonObject(input));
    return out;
  }
  if (Array.isArray(input)) {
    pushObj(extractJsonObject(contentBlocksToText(input)));
    return out;
  }
  if (input && typeof input === 'object') {
    if (input.stopReason !== undefined && input.stopReason !== 'completed') {
      return [];
    }
    pushObj(input.structured);
    if ('verdict' in input || 'findings' in input) pushObj(input);
    const text = (typeof input.text === 'string' && input.text)
      || contentBlocksToText(input.output)
      || contentBlocksToText(input.content)
      || '';
    if (text) pushObj(extractJsonObject(text));
  }
  return out;
}

/** 解析并规范化一份审校回执（纯函数，不读写文件）。 */
export function parseReviewReceipt(input, options = {}) {
  void options;
  if (input === null || input === undefined) return failure('审校回执为空');
  if (typeof input === 'object' && !Array.isArray(input) && input.ok === false && !('verdict' in input) && !('findings' in input)) {
    const msg = (input.error && input.error.message) || input.errorMessage || input.reason || input.message || '审校调用失败';
    return failure(`审校回执标记失败：${msg}`);
  }
  if (typeof input === 'object' && !Array.isArray(input) && input.error && typeof input.error === 'object' && input.error.message && !('verdict' in input)) {
    return failure(`审校回执包含错误：${input.error.message}`);
  }
  if (typeof input === 'object' && !Array.isArray(input) && input.stopReason !== undefined && input.stopReason !== 'completed') {
    return failure(`审校回执未正常完成（stopReason=${String(input.stopReason)}）`);
  }

  const candidates = collectCandidateObjects(input);
  if (candidates.length === 0) return failure('审校回执不是可解析的 JSON 对象（或非 completed 回执）');

  let lastErrors = null;
  let receiptObj = null;
  for (const cand of candidates) {
    const errs = validateJsonSchema(cand, REVIEW_RECEIPT_SCHEMA);
    if (errs.length === 0) {
      receiptObj = cand;
      break;
    }
    lastErrors = errs;
  }
  if (!receiptObj) return failure(`审校回执不符合契约：${(lastErrors || []).join('；')}`);

  const unknowns = Array.isArray(receiptObj.unknowns) ? receiptObj.unknowns.map((u) => String(u)).filter(Boolean) : [];
  const findings = receiptObj.findings.map((f) => ({ ...f }));
  const confidence = typeof receiptObj.confidence === 'number' ? receiptObj.confidence : 0.5;
  const rawVerdict = receiptObj.verdict;
  const mappedFromUnknown = rawVerdict === 'Unknown' || unknowns.length > 0;
  const effectiveVerdict = mappedFromUnknown ? 'review' : rawVerdict;

  const receipt = {
    ...receiptObj,
    verdict: rawVerdict,
    confidence,
    unknowns,
    findings,
  };
  return { ok: true, receipt, effectiveVerdict, mappedFromUnknown };
}

function severityToGate(severity) {
  const s = String(severity || '').toLowerCase();
  // 与 chain.js 的 GATE_TO_SEVERITY 对齐：S1=blocking、S2=review_required、S3=advisory
  if (['critical', 's0', 's1', 'blocker', 'blocking'].includes(s)) return 'blocking';
  if (['advisory', 'info', 'low', 'hint', 's3'].includes(s)) return 'advisory';
  return 'review_required';
}

/** 对审校 findings 做证据逐字核验与 gate 分级（返回新数组，不改入参）。 */
export function groundReviewFindings(draftText, findings, { defaultRuleId, reviewer } = {}) {
  const text = String(draftText || '');
  const list = Array.isArray(findings) ? findings : [];
  return list.map((raw) => {
    const f = raw && typeof raw === 'object' ? { ...raw } : { issue: String(raw || '') };
    f.ruleId = typeof f.ruleId === 'string' && f.ruleId.trim() ? f.ruleId.trim() : (defaultRuleId || 'INK-REVIEW-FINDING');
    if (reviewer) f.reviewer = reviewer;
    if (!f.issue || typeof f.issue !== 'string') f.issue = String(f.issue || '未说明问题');

    if (f.category === 'omission') {
      const pos = (typeof f.location === 'string' && f.location.trim()) || (typeof f.position === 'string' && f.position.trim());
      if (pos) {
        f.gate = f.gate === 'advisory' ? 'advisory' : 'review_required';
      } else {
        f.originalGate = f.gate || null;
        f.gate = 'advisory';
        f.unverifiedEvidence = true;
        f.groundingNote = '遗漏类问题未给出位置说明，已降为参考意见';
      }
      return f;
    }

    const evidence = typeof f.evidence === 'string' ? f.evidence.trim() : '';
    if (evidence && text.includes(evidence)) {
      f.verifiedEvidence = true;
      f.evidence = evidence;
      if (VALID_GATES.has(f.gate)) {
        // 保留合法 gate，但 severity 为明确提示级时尊重原 gate
      } else {
        f.gate = severityToGate(f.severity);
      }
      if (!f.severity) f.severity = f.gate === 'blocking' ? 'S0' : f.gate === 'review_required' ? 'S2' : 'S3';
      return f;
    }

    f.originalGate = f.gate || null;
    f.gate = 'advisory';
    f.unverifiedEvidence = true;
    f.groundingNote = evidence ? '引文未在当前稿中逐字命中，已降为参考意见' : '未提供逐字证据摘录，已降为参考意见';
    if (!f.severity) f.severity = 'S3';
    return f;
  });
}

/** 给审校子代理的回执格式说明（与 REVIEW_RECEIPT_SCHEMA 对齐）。 */
export function buildReviewReturnNote() {
  return [
    '【审校回执契约】完成只读审校后，最后一条消息只输出一个 JSON 对象（可放在 ```json 代码块内），不要输出其它文字：',
    '- verdict（string，必填）："pass" | "review" | "block" | "Unknown"。证据不足、上下文缺失或无法确认时必须填 "Unknown"，严禁猜通过。',
    '- findings（array，必填）：每条含 issue（string，必填，问题说明）、ruleId（string，可选）、category（string，如 consistency/style/omission）、severity（string，可选）、evidence（**必须是单个 string，禁止写成数组或对象**；当前稿逐字原文摘录，必须能在原稿中一字不差找到；若有多段引文，请拆成多条 finding，每条只放最关键的连续一段原文）、location（string，位置说明）、alternativeExplanation（string，可选，替代解释）、fix（string，可选，只写事实统一方向，文学判断归作者）、confidence（number，0–1 可选）。',
    '- unknowns（string[]，选填）：无法确认的疑点清单；非空时整体按待作者裁决处理。',
    '- omission（遗漏类）无法引原文时，必须写明 location 位置说明；其余 finding 无逐字证据将被自动降为参考意见。',
  ].join('\n');
}
