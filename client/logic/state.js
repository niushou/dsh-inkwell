/** 流水线/门禁/记忆状态的纯展示逻辑（不访问宿主，便于零依赖测试）。 */

export const ROLE_LABELS = Object.freeze({
  'inkwell-chief': '主编',
  'inkwell-writer': '叙事写手',
  'inkwell-architect': '架构师',
  'inkwell-characterizer': '人物设计师',
  'inkwell-scout': '资料考据员',
  'inkwell-continuity': '连续性审校',
  'inkwell-lint': '文风审校',
  'inkwell-keeper': '账本核对',
});

/** 角色 ID 的界面显示名；未登记的角色回退为原 ID。 */
export function roleLabel(roleId) {
  return ROLE_LABELS[roleId] || roleId || '';
}

export const GATE_VERDICTS = Object.freeze({
  pass: { label: '通过', tone: 'success' },
  review: { label: '需作者裁决', tone: 'warning' },
  block: { label: '阻断', tone: 'danger' },
  unavailable: { label: '门禁不可用', tone: 'danger' },
});

export function verdictInfo(verdict) {
  return GATE_VERDICTS[verdict] || { label: verdict ? String(verdict) : '未检查', tone: 'neutral' };
}

const STATUSES = Object.freeze({
  submitted: { label: '已落盘生效', tone: 'success' },
  awaiting_author: { label: '待作者放行', tone: 'warning' },
  promoted: { label: '已晋升', tone: 'success' },
  committed: { label: '已提交', tone: 'success' },
  already_committed: { label: '此前已提交', tone: 'info' },
  rejected: { label: '被拒绝', tone: 'danger' },
  blocked: { label: '已阻断', tone: 'danger' },
  budget_exceeded: { label: '超预算', tone: 'warning' },
  unavailable: { label: '不可用', tone: 'danger' },
  failed: { label: '失败', tone: 'danger' },
  conflict: { label: 'revision 冲突', tone: 'danger' },
  rolled_back: { label: '已回滚', tone: 'warning' },
  prepared: { label: '已准备', tone: 'info' },
  drafting: { label: '起草中', tone: 'info' },
  ready_to_commit: { label: '可提交', tone: 'success' },
  pending: { label: '待裁决', tone: 'warning' },
  approved: { label: '已批准', tone: 'success' },
  invalid: { label: '无效提案', tone: 'danger' },
  pass: { label: '通过', tone: 'success' },
  review: { label: '需作者裁决', tone: 'warning' },
  block: { label: '阻断', tone: 'danger' },
  ok: { label: '通过', tone: 'success' },
  skipped: { label: '跳过', tone: 'neutral' },
});

export function statusInfo(status) {
  const key = String(status == null ? '' : status).toLowerCase();
  return STATUSES[key] || { label: status ? String(status) : '未知', tone: 'neutral' };
}

export function proposalStatusInfo(status) {
  return statusInfo(status || 'pending');
}

export function stepStatusInfo(status) {
  const key = String(status == null ? '' : status).toLowerCase();
  if (key === 'pass' || key === 'ok' || key === 'done') return { label: '通过', tone: 'success' };
  if (key === 'pending') return { label: '未运行', tone: 'neutral' };
  if (key === 'block' || key === 'blocking') return { label: '阻断', tone: 'danger' };
  if (key === 'review' || key === 'review_required') return { label: '提醒', tone: 'warning' };
  if (key === 'unavailable') return { label: '不可用', tone: 'danger' };
  if (key === 'skipped') return { label: '跳过', tone: 'neutral' };
  if (key === 'fail' || key === 'failed' || key === 'error') return { label: '失败', tone: 'danger' };
  return { label: key || '未运行', tone: 'neutral' };
}

export function findingGateInfo(gate) {
  if (gate === 'blocking') return { label: '阻断', tone: 'danger' };
  if (gate === 'review_required') return { label: '需裁决', tone: 'warning' };
  if (gate === 'advisory') return { label: '建议', tone: 'neutral' };
  return { label: gate ? String(gate) : '发现', tone: 'neutral' };
}

export function countFindings(findings) {
  const list = Array.isArray(findings) ? findings : [];
  let blocking = 0; let review = 0; let advisory = 0; let acked = 0;
  for (const f of list) {
    if (!f || typeof f !== 'object') continue;
    if (f.gate === 'blocking') blocking += 1;
    else if (f.gate === 'review_required') review += 1;
    else if (f.gate === 'advisory') advisory += 1;
    if (f.acked === true) acked += 1;
  }
  return { total: list.length, blocking, review, advisory, acked, unacked: list.length - acked };
}

/** 未放行的阻断/需裁决项（用于提示“还需作者放行”）。 */
export function unackedActionable(findings) {
  const list = Array.isArray(findings) ? findings : [];
  return list.filter((f) => f && f.acked !== true && (f.gate === 'blocking' || f.gate === 'review_required'));
}

export function sortedFindings(findings) {
  const weight = { blocking: 0, review_required: 1, advisory: 2 };
  return (Array.isArray(findings) ? findings : []).slice().sort((a, b) => (weight[a && a.gate] ?? 9) - (weight[b && b.gate] ?? 9));
}

export function findingLocation(f) {
  if (!f || typeof f !== 'object') return '';
  return [f.location, f.evidence].filter((x) => typeof x === 'string' && x !== '').join(' · ');
}

/** 合并 GATE_STEPS 定义与后端 stepStatuses（后端 steps 可能为空）。 */
export function mergeGateSteps(gate) {
  if (!gate || typeof gate !== 'object') return [];
  const defs = Array.isArray(gate.stepDefinitions) ? gate.stepDefinitions : [];
  const statuses = gate.stepStatuses && typeof gate.stepStatuses === 'object' ? gate.stepStatuses : {};
  const actual = Array.isArray(gate.steps) ? gate.steps : [];
  return defs.map((d) => {
    const hit = actual.find((s) => s && s.id === d.id);
    const status = statuses[d.id] || (hit && (hit.status || (hit.ok === true ? 'pass' : 'block'))) || 'pending';
    return { ...d, status, info: stepStatusInfo(status) };
  });
}

export function parseChapter(value) {
  const s = String(value == null ? '' : value).trim();
  if (s === '' || !/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export function nextChapterNumber(chapters) {
  const list = Array.isArray(chapters) ? chapters : [];
  let max = 0;
  for (const c of list) {
    const n = Number(c && (c.fileNumber ?? c.number));
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max + 1;
}

export function chapterLabel(c) {
  if (!c || typeof c !== 'object') return '未知章节';
  const n = Number(c.fileNumber ?? c.number);
  const title = typeof c.title === 'string' && c.title.trim() ? c.title.trim() : (c.name || '未命名');
  return `第 ${Number.isFinite(n) ? n : '?'} 章 · ${title}`;
}

export function candidateLabel(c) {
  if (!c || typeof c !== 'object') return '未知候选';
  const id = c.candidateId || c.candidate || '未知';
  const ch = c.chapter != null ? `第 ${c.chapter} 章` : '章号未知';
  const status = statusInfo(c.status).label;
  return `${ch} · ${id} · ${status}`;
}

export function isCommitAccepted(res) {
  return Boolean(res && res.ok === true && (res.status === 'committed' || res.status === 'already_committed' || res.committed === true || res.alreadyCommitted === true));
}

export function isRevisionConflict(res) {
  if (!res || typeof res !== 'object') return false;
  const code = String(res.errorCode || '');
  const status = String(res.status || '');
  return code === 'LEDGER_REVISION_CONFLICT' || /conflict/i.test(status) || /revision/i.test(code) && /conflict/i.test(code);
}

/** 提交失败的人话提示（不掩盖门禁/冲突事实）。 */
export function commitHint(res) {
  if (!res) return '';
  if (isCommitAccepted(res)) {
    return res.alreadyCommitted || res.status === 'already_committed'
      ? '该候选此前已经提交过，账本不会重复推进。'
      : `已受控提交，新 revision：${res.revision ?? '—'}。`;
  }
  if (isRevisionConflict(res)) {
    return '账本 revision 在操作期间被改变（并发提交）。请刷新账本并核对候选后重试；本次没有静默覆盖。';
  }
  if (res.errorCode === 'ACK_REQUIRED' || /放行|ack/i.test(String(res.reason || ''))) {
    return '候选仍有未放行的阻断/待裁决项：请先由作者签发凭据，再提交。';
  }
  if (res.rolledBack) return '提交后复核失败，已自动回滚到提交前状态；请查看 findings 与回滚信息。';
  return res.reason || '提交未成功；请查看失败原因与 findings。';
}

export function parseRuleList(text) {
  return String(text == null ? '' : text).split(/[,\s，、]+/).map((s) => s.trim()).filter(Boolean);
}
