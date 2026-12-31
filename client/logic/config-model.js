/**
 * 配置表单模型（与 lib/ui/bridge.js 的 EDITABLE_CONFIG 一一对齐）。
 * 只允许安全字段；root/proseDir/maxDepth 等路径与安全边界不放表单。
 */

export const EDITABLE_CONFIG = Object.freeze({
  strict: { type: 'boolean' },
  outlineContractStrict: { type: 'boolean' },
  heroJourneyRequired: { type: 'boolean' },
  scoutWebEnabled: { type: 'boolean' },
  collaborationMode: { type: 'enum', values: ['ai-draft', 'co-write', 'author-draft'] },
  taskPackBudgetTokens: { type: 'number', min: 500, max: 200000, integer: true },
  maxParallel: { type: 'number', min: 1, max: 8, integer: true },
  ackTtlHours: { type: 'number', min: 1, max: 8760, integer: true },
  heroMaxStageJump: { type: 'number', min: 1, max: 12, integer: true },
  memoryBudgetBytes: { type: 'number', min: 256, max: 1048576, integer: true },
  activeClueLimit: { type: 'number', min: 0, max: 500, integer: true },
  priorChapterTailChars: { type: 'number', min: 0, max: 20000, integer: true },
  triggerBlockTopK: { type: 'number', min: 0, max: 50, integer: true },
  triggerBlockBytes: { type: 'number', min: 0, max: 65536, integer: true },
  residentBlockBytes: { type: 'number', min: 0, max: 65536, integer: true },
  wordCountTolerance: { type: 'number', min: 0, max: 0.5, integer: false },
  genreStyle: { type: 'string', maxLength: 64 },
  maxRevisionRounds: { type: 'number', min: 1, max: 10, integer: true },
  maxDelegationsPerChapter: { type: 'number', min: 1, max: 50, integer: true },
  maxRunMinutes: { type: 'number', min: 1, max: 120, integer: true },
  maxDelegationPromptBytes: { type: 'number', min: 2048, max: 200000, integer: true },
});

export const CONFIG_GROUPS = Object.freeze([
  { id: 'gate', title: '门禁与协作', hint: '决定检查的严格程度和你的参与方式。' },
  { id: 'context', title: '上下文与任务包', hint: '控制每章任务包的预算、并行数和凭据时长。' },
  { id: 'memory', title: '记忆与线索', hint: '控制写入任务包的记忆和线索规模。' },
  { id: 'advanced', title: '触发块与常驻块', hint: '记忆块的高级预算，通常保持默认即可。' },
]);

export const CONFIG_FIELDS = Object.freeze([
  { key: 'strict', type: 'boolean', group: 'gate', label: '严格模式', hint: '启用更严格的门禁判定。' },
  { key: 'outlineContractStrict', type: 'boolean', group: 'gate', label: '细纲契约阻断', hint: '细纲契约有问题时直接阻断。' },
  { key: 'heroJourneyRequired', type: 'boolean', group: 'gate', label: '强制英雄之旅阶段卡', hint: '每章细纲都必须声明阶段卡。' },
  { key: 'collaborationMode', type: 'enum', values: ['ai-draft', 'co-write', 'author-draft'], group: 'gate', label: '协作模式', hint: 'AI 起草、共同创作，或由你起草。', valueLabels: { 'ai-draft': 'AI 起草', 'co-write': '共同创作', 'author-draft': '作者起草' } },
  { key: 'heroMaxStageJump', type: 'number', min: 1, max: 12, integer: true, group: 'gate', label: '最大阶段跨越', hint: '相邻细纲允许跨越的最大阶段数（1–12）。' },
  { key: 'taskPackBudgetTokens', type: 'number', min: 500, max: 200000, integer: true, group: 'context', label: '任务包预算', hint: '单章任务包的目标 token 上限（500–200000）。' },
  { key: 'maxParallel', type: 'number', min: 1, max: 8, integer: true, group: 'context', label: '最大并行数', hint: '可同时运行的任务数（1–8）。' },
  { key: 'genreStyle', type: 'string', allowEmpty: true, maxLength: 64, group: 'context', label: '题材样式', hint: '留空自动读取 story.md 的 sub-genre；也可显式指定流派样式包。', optionsFrom: 'genres' },
  { key: 'maxRevisionRounds', type: 'number', min: 1, max: 10, integer: true, group: 'context', label: '最大修订轮数', hint: '受控编排单章最多允许的修订轮数（1–10），超限转作者裁决。' },
  { key: 'maxDelegationsPerChapter', type: 'number', min: 1, max: 50, integer: true, group: 'context', label: '单章委派次数上限', hint: '同一章最多允许的委派次数（1–50），超限拒绝再派单。' },
  { key: 'maxRunMinutes', type: 'number', min: 1, max: 120, integer: true, group: 'context', label: '单次编排时长上限', hint: '受控编排单次运行的最长分钟数（1–120），超时转作者裁决。' },
  { key: 'maxDelegationPromptBytes', type: 'number', min: 2048, max: 200000, integer: true, group: 'context', label: '委派提示词字节上限', hint: '注入契约与记忆后的单次委派提示词上限（2048–200000 字节），超限拒绝并审计。' },
  { key: 'ackTtlHours', type: 'number', min: 1, max: 8760, integer: true, group: 'context', label: '放行有效期', hint: '放行凭据的默认有效时长，单位小时（1–8760）。' },
  { key: 'priorChapterTailChars', type: 'number', min: 0, max: 20000, integer: true, group: 'context', label: '前章尾部保留字数', hint: '装配任务包时带入前章结尾的最大字数（0–20000）。' },
  { key: 'memoryBudgetBytes', type: 'number', min: 256, max: 1048576, integer: true, group: 'memory', label: '记忆预算', hint: '记忆块的总字节预算（256–1048576）。' },
  { key: 'activeClueLimit', type: 'number', min: 0, max: 500, integer: true, group: 'memory', label: '活跃线索上限', hint: '单次最多带入的活跃线索数（0–500）。' },
  { key: 'scoutWebEnabled', type: 'boolean', group: 'memory', label: '允许采风联网', hint: '允许资料考据员使用联网检索（需宿主允许）。' },
  { key: 'triggerBlockTopK', type: 'number', min: 0, max: 50, integer: true, group: 'advanced', label: '触发块数量上限', hint: '单次最多挑选的触发块数量（0–50）。' },
  { key: 'triggerBlockBytes', type: 'number', min: 0, max: 65536, integer: true, group: 'advanced', label: '触发块字节上限', hint: '触发记忆块的总字节上限（0–65536）。' },
  { key: 'residentBlockBytes', type: 'number', min: 0, max: 65536, integer: true, group: 'advanced', label: '常驻块字节上限', hint: '常驻记忆块的总字节上限（0–65536）。' },
  { key: 'wordCountTolerance', type: 'number', min: 0, max: 0.5, integer: false, step: 0.01, group: 'advanced', label: '字数容差', hint: '字数检查允许的相对误差（0–0.5）。' },
]);

export const FIELD_BY_KEY = Object.freeze(Object.fromEntries(CONFIG_FIELDS.map((f) => [f.key, f])));

export const PROFILE_OPTIONS = Object.freeze([
  { value: 'loose', label: '宽松', hint: '阶段卡和细纲契约都只提醒，适合已有书稿。' },
  { value: 'standard', label: '标准', hint: '强制阶段卡，细纲契约仅提醒，适合新书。' },
  { value: 'enforced', label: '严苛', hint: '强制阶段卡，细纲契约问题直接阻断。' },
]);

/** 从 config.get 的 effective（完整合并配置）生成表单草稿；数字字段用字符串保留输入原样。 */
export function draftFromEffective(effective) {
  const src = effective && typeof effective === 'object' ? effective : {};
  const draft = {};
  for (const field of CONFIG_FIELDS) {
    const v = src[field.key];
    if (field.type === 'boolean') draft[field.key] = v === true;
    else if (field.type === 'enum') draft[field.key] = field.values.includes(v) ? v : field.values[0];
    else if (field.type === 'string') draft[field.key] = v === undefined || v === null ? '' : String(v);
    else draft[field.key] = v === undefined || v === null ? '' : String(v);
  }
  return draft;
}

/** 校验单个字段并返回规范化值。 */
export function validateField(field, raw) {
  if (!field) return { ok: false, error: '未知字段' };
  if (field.type === 'boolean') {
    if (typeof raw !== 'boolean') return { ok: false, error: `${field.label} 必须是布尔值` };
    return { ok: true, value: raw };
  }
  if (field.type === 'enum') {
    if (typeof raw !== 'string' || !field.values.includes(raw)) return { ok: false, error: `${field.label} 只能是 ${field.values.join(' / ')}` };
    return { ok: true, value: raw };
  }
  if (field.type === 'string') {
    if (typeof raw !== 'string') return { ok: false, error: `${field.label} 必须是字符串` };
    const trimmed = raw.trim();
    if (trimmed === '' && !field.allowEmpty) return { ok: false, error: `${field.label} 不能为空` };
    if (trimmed.length > (field.maxLength || 64)) return { ok: false, error: `${field.label} 过长（最多 ${field.maxLength || 64} 字符）` };
    if (/[\\/:*?"<>|\x00-\x1f]/.test(trimmed)) return { ok: false, error: `${field.label} 不能包含路径分隔符或控制字符` };
    return { ok: true, value: trimmed };
  }
  const text = typeof raw === 'number' ? String(raw) : String(raw == null ? '' : raw).trim();
  if (text === '') return { ok: false, error: `${field.label} 不能为空` };
  const num = Number(text);
  if (!Number.isFinite(num)) return { ok: false, error: `${field.label} 必须是数字` };
  if (field.integer && !Number.isInteger(num)) return { ok: false, error: `${field.label} 必须是整数` };
  if (num < field.min || num > field.max) return { ok: false, error: `${field.label} 超出允许范围 ${field.min}–${field.max}` };
  return { ok: true, value: num };
}

/** 计算只含差异 patch；有任意非法字段时 ok=false，并给出逐字段错误。 */
export function buildPatch(base, draft) {
  const b = base && typeof base === 'object' ? base : {};
  const d = draft && typeof draft === 'object' ? draft : {};
  const patch = {};
  const errors = [];
  for (const field of CONFIG_FIELDS) {
    const res = validateField(field, d[field.key]);
    if (!res.ok) { errors.push({ key: field.key, label: field.label, message: res.error }); continue; }
    const current = b[field.key];
    const changed = field.type === 'boolean' || field.type === 'enum'
      ? res.value !== current
      : field.type === 'string'
        ? res.value !== (current === undefined || current === null ? '' : String(current))
        : Number(current) !== res.value || typeof current !== 'number';
    if (changed) patch[field.key] = res.value;
  }
  return errors.length > 0 ? { ok: false, patch: {}, errors } : { ok: true, patch, errors: [] };
}

export function isDirty(base, draft) {
  const res = buildPatch(base, draft);
  return res.errors.length > 0 || Object.keys(res.patch).length > 0;
}

export function formatSha(sha) {
  if (typeof sha !== 'string' || sha === '') return '（文件尚不存在）';
  return sha.length > 16 ? `${sha.slice(0, 12)}…${sha.slice(-4)}` : sha;
}

export function isSha256(value) {
  return typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value);
}

export function patchKeys(patch) {
  return patch && typeof patch === 'object' ? Object.keys(patch) : [];
}
