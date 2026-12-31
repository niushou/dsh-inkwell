/**
 * 四视隔离。
 *
 * 铁律 7 / 写手视角规则：
 *   world_fact         世界事实      → 写手可见
 *   character_belief   角色信念      → 写手可见
 *   narrative_progress 叙事进展      → continuity / keeper 可见，写手不可当真相
 *   hypothetical       假想续写      → 对写手完全不可见
 */
export const VIEWS = Object.freeze(['world_fact', 'character_belief', 'narrative_progress', 'hypothetical']);

/** 角色 → 可见视图。 */
export const ROLE_VIEWS = Object.freeze({
  'inkwell-chief': new Set(VIEWS),
  'inkwell-architect': new Set(['world_fact', 'character_belief', 'narrative_progress']),
  'inkwell-characterizer': new Set(['world_fact', 'character_belief']),
  'inkwell-scout': new Set(['world_fact']),
  'inkwell-writer': new Set(['world_fact', 'character_belief']),
  'inkwell-continuity': new Set(['world_fact', 'character_belief', 'narrative_progress']),
  'inkwell-lint': new Set(['world_fact', 'character_belief', 'narrative_progress']),
  'inkwell-keeper': new Set(VIEWS),
});

/** 视图 → 对应记忆 kind。 */
export const VIEW_KINDS = Object.freeze({
  world_fact: ['world_fact'],
  character_belief: ['character_belief'],
  narrative_progress: ['narrative_progress'],
  hypothetical: ['hypothetical'],
});

export function viewsForRole(roleId) {
  return ROLE_VIEWS[roleId] || new Set(['world_fact']);
}

/** 是否属于「四视类」记录（四视隔离只约束剧情事实，不约束偏好与工艺）。 */
export function isViewKind(kind) {
  return Object.values(VIEW_KINDS).some((list) => list.includes(kind));
}

/**
 * 非四视 kind 中的「结构/设计类」记录：含作者意图、伏笔布局、结局安排等剧透。
 * 写手（writer）与侦察（scout）不得看见——否则正文会被设计术语与后设信息污染；
 * 策划与验收角色（chief / architect / characterizer / continuity / lint / keeper）可见。
 */
export const DESIGN_KINDS = Object.freeze(['story_design']);
export const DESIGN_KIND_AUDIENCE = Object.freeze(new Set([
  'inkwell-chief',
  'inkwell-architect',
  'inkwell-characterizer',
  'inkwell-continuity',
  'inkwell-lint',
  'inkwell-keeper',
]));

/**
 * 记录是否对角色可见。
 *
 * 四视类记录（世界事实 / 角色信念 / 叙事进展 / 假想续写）按角色可见性矩阵过滤；
 * 设计类记录（story_design）只对策划/验收角色可见；
 * 其余记录（文风偏好、工艺教训、工作流约定）属于 L0 偏好层，对所有角色可见。
 */
export function isVisibleTo(record, roleId) {
  if (!record) return false;
  const kind = record.kind;
  if (!kind) return false;
  if (DESIGN_KINDS.includes(kind)) return DESIGN_KIND_AUDIENCE.has(roleId);
  if (!isViewKind(kind)) return true;
  const allowed = viewsForRole(roleId);
  for (const [view, list] of Object.entries(VIEW_KINDS)) {
    if (list.includes(kind) && allowed.has(view)) return true;
  }
  return false;
}

/** 过滤出角色可见的记录。 */
export function projectForRole(records, roleId) {
  return (records || []).filter((r) => isVisibleTo(r, roleId));
}