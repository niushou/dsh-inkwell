/** 客户端工具摘要校验与展示（与 lib/ui/tool-meta.js 同构；不信任任何外部数据）。 */

export const INKWELL_TOOL_NAMES = Object.freeze([
  'inkwell_doctor', 'inkwell_context_pack', 'inkwell_gate_check', 'inkwell_structure_report',
  'inkwell_submit_chapter', 'inkwell_memory_search', 'inkwell_memory_propose',
  'inkwell_decision_record', 'inkwell_chapter_commit', 'inkwell_submit_outline', 'inkwell_submit_setting',
  'inkwell_run_chapter', 'inkwell_review_submit',
]);

const TOOL_TITLES = Object.freeze({
  inkwell_doctor: '墨井体检',
  inkwell_context_pack: '装配任务包',
  inkwell_gate_check: '门禁自检',
  inkwell_structure_report: '结构与阶段卡体检',
  inkwell_submit_chapter: '提交正文候选',
  inkwell_memory_search: '记忆检索',
  inkwell_memory_propose: '记忆提案',
  inkwell_decision_record: '模型建议登记',
  inkwell_chapter_commit: '受控章节提交',
  inkwell_submit_outline: '提交细纲',
  inkwell_submit_setting: '提交设定',
  inkwell_run_chapter: '受控编排章节',
  inkwell_review_submit: '提交审校回执',
});

const TOOL_TABS = Object.freeze({
  inkwell_doctor: 'overview',
  inkwell_context_pack: 'pipeline',
  inkwell_gate_check: 'pipeline',
  inkwell_submit_chapter: 'pipeline',
  inkwell_chapter_commit: 'pipeline',
  inkwell_structure_report: 'structure',
  inkwell_submit_outline: 'structure',
  inkwell_submit_setting: 'structure',
  inkwell_memory_search: 'ledger',
  inkwell_memory_propose: 'ledger',
  inkwell_decision_record: 'ledger',
  inkwell_run_chapter: 'pipeline',
  inkwell_review_submit: 'pipeline',
});

export function toolTitle(toolName) {
  return TOOL_TITLES[toolName] || String(toolName || '墨井工具');
}

export function toolOpenTab(toolName) {
  return TOOL_TABS[toolName] || 'overview';
}

/** 只接受 v=1 且 tool 为字符串的纯对象摘要。 */
export function readInkwellToolMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  if (meta.v !== 1 || typeof meta.tool !== 'string') return null;
  return meta;
}

const META_LABELS = Object.freeze({
  healthy: '体检健康', storyOk: '有效项目', profileLabel: '配置方案', revision: '账本 revision',
  ledgerCorrupt: '账本损坏', acksCorrupt: '凭据库损坏', warnings: '警告数',
  contractsPassed: '契约通过', contractsTotal: '契约总数', chapter: '章节', tokens: 'tokens',
  budget: '预算', withinBudget: '预算内', omissions: '省略项', roleId: '角色', verdict: '判定',
  localFailure: '本地失败', canPromote: '可晋升', canCommit: '可提交', findings: '发现',
  contentSha256: '内容哈希', ready: '结构就绪', total: '总章数', declared: '已声明',
  covered: '已覆盖阶段', missingStages: '缺失阶段', blocking: '阻断数', ok: '成功', status: '状态',
  candidateId: '候选编号', candidateSha256: '候选哈希', target: '目标', reason: '原因',
  count: '命中数', query: '查询', recordId: '记录编号', by: '裁决者', ackWritten: '已签发凭据',
  decisionId: '决策编号', accept: '接受建议', errorCode: '错误码', alreadyCommitted: '此前已提交',
  rolledBack: '已回滚', relPath: '相对路径', snapshot: '已保存快照', stageId: '阶段',
  runId: '运行编号', code: '错误码', externalFindings: '外部发现',
});

const SUPPRESS_KEYS = new Set(['v', 'tool']);

function fmtValue(v) {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return v.length > 100 ? `${v.slice(0, 100)}…` : v;
  if (Array.isArray(v)) return v.length === 0 ? '无' : v.map((x) => fmtValue(x)).join('、');
  if (typeof v === 'object') {
    if (typeof v.total === 'number' && typeof v.blocking === 'number') {
      return `共 ${v.total}（阻断 ${v.blocking} · 裁决 ${v.review ?? 0} · 建议 ${v.advisory ?? 0} · 已放行 ${v.acked ?? 0}）`;
    }
    return JSON.stringify(v).slice(0, 120);
  }
  return String(v);
}

/** 把摘要整理成有序的 label/value 行（未知原始标量也保留，便于未来扩展）。 */
export function metaRows(meta) {
  const m = readInkwellToolMeta(meta);
  if (!m) return [];
  const rows = [];
  const seen = new Set();
  for (const [key, label] of Object.entries(META_LABELS)) {
    if (Object.prototype.hasOwnProperty.call(m, key) && m[key] !== undefined) {
      rows.push({ key, label, value: fmtValue(m[key]) });
      seen.add(key);
    }
  }
  for (const [key, value] of Object.entries(m)) {
    if (SUPPRESS_KEYS.has(key) || seen.has(key)) continue;
    if (value === null || value === undefined) continue;
    if (['string', 'number', 'boolean'].includes(typeof value)) {
      rows.push({ key, label: key, value: fmtValue(value) });
    }
  }
  return rows;
}
