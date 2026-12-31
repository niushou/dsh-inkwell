/**
 * 英雄之旅结构层（单一事实源，纯函数，零依赖）。
 *
 * 源流区分（不可混用编号）：
 *   - Joseph Campbell《千面英雄》（1949）：17 阶段，分为启程（5）/ 启蒙（6）/ 归来（6）。
 *   - Christopher Vogler《作家之旅》（1992/2007）：12 阶段实务化改写；本模块的三幕标签
 *     采用 5-4-3 导航分组（1–5 第一幕·启程 / 6–9 第二幕·启蒙 / 10–12 第三幕·回归）。
 * 分工：英雄之旅负责外部旅程的节奏与阶段功能；麦基负责场景内部的因果与转折质量。
 * 本模块只做三件事：解析细纲结构声明 → 校验单章阶段卡 → 扫描 `大纲/` 得同轨前文最高阶段。
 */

const STAGE_DEFS = [
  [1, 'ordinary_world', '平凡世界', 1, '第一幕·启程', '建立主角的日常秩序、匮乏与未被说破的伤口——让读者先看见「他需要改变什么」', '一个无法忽视的扰动出现（外部事件或内部裂缝）'],
  [2, 'call_to_adventure', '冒险的召唤', 1, '第一幕·启程', '向主角提出越出日常的要求或机会，打破旧秩序', '主角意识到「不回应也是一种选择，且有代价」'],
  [3, 'refusal_of_the_call', '拒绝召唤', 1, '第一幕·启程', '暴露主角的恐惧、执念或旧策略为何抓不住他', '拒绝的代价显形，或恐惧被点名'],
  [4, 'meeting_the_mentor', '遇见导师', 1, '第一幕·启程', '给出跨越门槛所需的资源、忠告或一记推力（导师可以是人、事、书、顿悟）', '主角获得「可以跨越」的最小条件'],
  [5, 'crossing_the_first_threshold', '跨越第一道门槛', 1, '第一幕·启程', '主角作出不可逆的选择，进入新世界，旧退路关闭（启程幕收束的门槛行动）', '选择被落实为一个具体行动，回不了头'],
  [6, 'tests_allies_enemies', '考验、盟友与敌人', 2, '第二幕·启蒙', '在新规则下学习、结盟、树敌、试错——每条支线都为主考验积压代价', '主角靠旧策略赢了一小局，却埋下更大的债'],
  [7, 'approach_to_the_innermost_cave', '接近最深的洞穴', 2, '第二幕·启蒙', '主角逼近自己真正害怕的核心（人、秘密、记忆或自身缺陷）', '退路被切断，主角必须正面进入'],
  [8, 'ordeal', '磨难', 2, '第二幕·启蒙', '重大磨难/核心考验（常对应弧光低谷，具体位置由因果决定）：主角旧策略失效，付出重大代价', '旧我死去——某个不可逆的失去发生'],
  [9, 'reward', '报酬', 2, '第二幕·启蒙', '主角从磨难中带出回报（物件、真相、关系或新的自我认识）', '主角误以为回报就是终点（常见假胜利模式提示，非铁律）'],
  [10, 'the_road_back', '归途', 3, '第三幕·回归', '把新领悟带回旧世界，追兵、反噬或旧关系登场施压', '主角意识到「拿到报酬」与「用报酬改变旧世界」是两件事'],
  [11, 'resurrection', '复活', 3, '第三幕·回归', '最终考验：主角以新我承受与磨难同等级的代价，完成真正的转变', '高潮抉择：主角用新策略做出旧我绝不会做的选择'],
  [12, 'return_with_the_elixir', '携灵药归来', 3, '第三幕·回归', '把所得带回日常，修复旧秩序或照亮他人，回应开篇的匮乏', '新旧秩序对照定格（结局意象）'],
];

export const HERO_STAGES = Object.freeze(STAGE_DEFS.map(([order, id, label, act, actLabel, stageFunction, turn]) => Object.freeze({ order, id, label, act, actLabel, stageFunction, turn })));
export const HERO_STAGE_BY_ID = Object.freeze(Object.fromEntries(HERO_STAGES.map((s) => [s.id, s])));
export const HERO_STAGE_BY_ORDER = Object.freeze(Object.fromEntries(HERO_STAGES.map((s) => [s.order, s])));

/** 中文/英文/别名 → 规范 id */
const STAGE_ALIASES = {
  ordinary_world: ['平凡世界', '平凡的世界', '日常世界', '普通世界', 'monomyth_ordinary', '1'],
  call_to_adventure: ['冒险的召唤', '历险的召唤', '冒险召唤', '历险召唤', '召唤', 'call_to_action'],
  refusal_of_the_call: ['拒绝召唤', '拒绝历险的召唤', '拒绝冒险的召唤', '拒绝'],
  meeting_the_mentor: ['遇见导师', '遇到导师', '导师出现', '导师', 'meeting_the_mentor_with'],
  crossing_the_first_threshold: ['跨越第一道门槛', '跨越第一道边界', '越过第一道门槛', '跨越门槛', 'crossing_the_threshold'],
  tests_allies_enemies: ['考验、盟友与敌人', '考验盟友与敌人', '考验、盟友和敌人', '试炼、盟友与敌人', '盟友与敌人'],
  approach_to_the_innermost_cave: ['接近最深的洞穴', '逼近最深的洞穴', '逼近深渊', '接近核心', '逼近核心'],
  ordeal: ['磨难', '苦难折磨', '至暗时刻', '苦难', '最暗时刻', 'ordeal_stage'],
  reward: ['报酬', '奖赏', '获得报酬', '宝藏', 'seizing_the_reward', 'reward_seizing'],
  the_road_back: ['归途', '回归之路', '返回之路', '回归之路', 'road_back', 'return_road'],
  resurrection: ['复活', '起死回生', '最终考验', 'resurrection_stage'],
  return_with_the_elixir: ['携灵药归来', '带着灵药归来', '携灵药回归', '带着万灵药归来', '灵药归来', '满载而归'],
};

const ALIAS_INDEX = new Map();
for (const s of HERO_STAGES) {
  ALIAS_INDEX.set(s.id, s.id).set(s.label, s.id);
  for (const a of STAGE_ALIASES[s.id] || []) ALIAS_INDEX.set(String(a).toLowerCase(), s.id);
}
const ALIAS_BY_LENGTH = [...ALIAS_INDEX.entries()]
  .filter(([alias]) => alias.length > 1)
  .sort((a, b) => b[0].length - a[0].length || (a[0] < b[0] ? -1 : 1));

const NEGATION_BEFORE_RE = /(尚未|没有|还没|还未|不曾|并未|未见到|未见|没见到|没见过|未能|未曾|未有|无从|不再)(?:\s*[一-龥]{0,3})$/;

function isNegatedAt(textLower, idx) {
  return NEGATION_BEFORE_RE.test(textLower.slice(Math.max(0, idx - 10), idx));
}

function matchAliasInText(textLower, minAliasLength) {
  let best = null;
  for (const [alias, id] of ALIAS_BY_LENGTH) {
    if (alias.length < minAliasLength) continue;
    for (let from = 0; from <= textLower.length - alias.length;) {
      const idx = textLower.indexOf(alias, from);
      if (idx < 0) break;
      from = idx + 1;
      if (isNegatedAt(textLower, idx)) continue;
      if (!best || alias.length > best.alias.length) best = { alias, id };
      break;
    }
  }
  return best ? best.id : null;
}

/** 把任意写法（id / 中文名 / 别名 / 数字）解析成规范阶段 id；无法识别或处于否定语境返回 null。 */
export function normalizeStage(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const s = HERO_STAGE_BY_ORDER[Math.trunc(value)];
    return s ? s.id : null;
  }
  const raw = String(value).trim();
  if (raw === '') return null;
  if (/^\d+$/.test(raw)) {
    const s = HERO_STAGE_BY_ORDER[Number(raw)];
    return s ? s.id : null;
  }
  const lower = raw.toLowerCase();
  if (ALIAS_INDEX.has(lower)) return ALIAS_INDEX.get(lower);
  const prefix = /^第\s*(\d{1,2})\s*阶段[\s:：—\-]*(.*)$/.exec(raw);
  if (prefix) {
    const rest = (prefix[2] || '').trim();
    if (!rest) {
      const byOrder = HERO_STAGE_BY_ORDER[Number(prefix[1])];
      return byOrder ? byOrder.id : null;
    }
    const exactRest = ALIAS_INDEX.get(rest.toLowerCase());
    if (exactRest) return exactRest;
    return matchAliasInText(rest.toLowerCase(), rest.length > 10 ? 4 : 2);
  }
  return matchAliasInText(lower, raw.length > 10 ? 4 : 2);
}

function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  }
  return undefined;
}

function asText(v) {
  return v === undefined || v === null ? '' : String(v).trim();
}

function asDeclaredOrder(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/**
 * 从细纲 front matter 解析结构声明。
 * 支持嵌套 `hero_journey: { stage, function, turn, arc, end_state, regression, track, order }`
 * 与扁平 `hero_stage / hero_function / hero_turn / hero_track ...` 两种写法。
 * 返回的 `order` 恒为阶段规范序号；显式 order 只记入 `declaredOrder` 供一致性校验。
 */
export function parseHeroJourney(frontMatter) {
  const fm = frontMatter && typeof frontMatter === 'object' ? frontMatter : {};
  const h = fm.hero_journey && typeof fm.hero_journey === 'object' && !Array.isArray(fm.hero_journey) ? fm.hero_journey : null;
  const rawStage = h ? pick(h, ['stage', '阶段', 'hero_stage', 'stage_id']) : undefined;
  const flatStage = rawStage !== undefined ? rawStage : pick(fm, ['hero_stage', '英雄之旅阶段', '结构阶段', 'stage']);
  const stageId = normalizeStage(flatStage);
  const stage = stageId ? HERO_STAGE_BY_ID[stageId] : null;
  const declared = flatStage !== undefined && flatStage !== null && String(flatStage).trim() !== '';
  const explicitOrder = h ? asDeclaredOrder(pick(h, ['order', '阶段序', 'stage_order'])) : asDeclaredOrder(pick(fm, ['hero_order', 'structure_order']));
  const trackRaw = h ? pick(h, ['track', '轨道']) : undefined;
  const track = asText(trackRaw !== undefined ? trackRaw : pick(fm, ['hero_track'])) || 'main';
  const arcSource = h ? pick(h, ['arc', 'arc_change', '弧光', '弧光变化']) : pick(fm, ['hero_arc', 'arc_change']);
  let arcFrom = '';
  let arcTo = '';
  if (arcSource && typeof arcSource === 'object') {
    arcFrom = asText(pick(arcSource, ['from', '从', 'before']));
    arcTo = asText(pick(arcSource, ['to', '到', 'after']));
  } else if (arcSource) {
    const text = asText(arcSource);
    const m = /^从?\s*(.+?)\s*(?:→|->|到|变成)\s*(.+)$/.exec(text);
    if (m) { arcFrom = m[1].trim(); arcTo = m[2].trim(); } else { arcTo = text; }
  }
  const regressionRaw = h ? pick(h, ['regression', '回退', 'regress']) : pick(fm, ['hero_regression', 'regression']);
  return {
    declared,
    raw: declared ? String(flatStage).trim() : '',
    valid: !declared || Boolean(stage),
    stage: stageId,
    order: stage ? stage.order : null,
    declaredOrder: explicitOrder,
    track,
    label: stage ? stage.label : '',
    act: stage ? stage.act : null,
    actLabel: stage ? stage.actLabel : '',
    canonicalFunction: stage ? stage.stageFunction : '',
    canonicalTurn: stage ? stage.turn : '',
    stageFunction: asText(h ? pick(h, ['function', '阶段功能', 'stage_function']) : pick(fm, ['hero_function', '阶段功能'])),
    keyTurn: asText(h ? pick(h, ['turn', '转折', 'key_turn', '关键转折']) : pick(fm, ['hero_turn', 'hero_key_turn', '关键转折'])),
    arcFrom,
    arcTo,
    arcChange: asText(arcSource && typeof arcSource !== 'object' ? arcSource : ''),
    endState: asText(h ? pick(h, ['end_state', '终点状态', 'ending_state']) : pick(fm, ['hero_end_state', '终点状态'])),
    regression: regressionRaw === true || String(regressionRaw).toLowerCase() === 'true',
  };
}

function finding(ruleId, gate, location, evidence, issue, fix) {
  return { ruleId, gate, category: 'structure', location: location || '', evidence: evidence || '', issue, fix };
}

/**
 * 校验单章阶段卡（找不到任何问题时返回空数组；每个 finding 带 ruleId/gate/category/location/evidence/issue/fix）。
 * @param {object} args { hero, location?, required?, previous?: { prevOrder, prevChapter, maxOrder, maxChapter }, maxStageJump? }
 */
export function validateHeroJourney({ hero, location = '', required = false, previous = null, maxStageJump = 4 } = {}) {
  const findings = [];
  const h = hero || parseHeroJourney({});
  if (!h.declared) {
    if (required) {
      findings.push(finding('INK-HERO-001', 'blocking', location,
        '细纲 front matter 缺少 hero_journey.stage / hero_stage',
        '未声明本章的英雄之旅阶段：结构层无法判断本章在十二阶段中的功能',
        '在细纲 front matter 补 `hero_journey:` 块（stage / function / turn / arc / end_state），阶段名见 references/hero-journey.md'));
    }
    return findings;
  }
  if (!h.valid || !h.stage) {
    findings.push(finding('INK-HERO-002', 'blocking', location,
      `hero stage = ${JSON.stringify(h.raw)}`,
      `无法识别的英雄之旅阶段「${h.raw}」：合法值为 1–12 或十二阶段名（见 references/hero-journey.md）`,
      '改成规范阶段 id（如 ordinary_world … return_with_the_elixir）或中文阶段名（如「磨难」）'));
    return findings;
  }
  if (Number.isFinite(h.declaredOrder) && h.declaredOrder !== h.order) {
    findings.push(finding('INK-HERO-006', 'review_required', location,
      `声明 order=${h.declaredOrder}，阶段「${h.label}」标准序号 order=${h.order}`,
      `声明 order 与阶段标准序号不一致：细纲写 order=${h.declaredOrder}，但阶段「${h.label}」的标准序号为 ${h.order}，禁止用 order 覆盖阶段序号`,
      '删除细纲中的显式 order 或改为与阶段标准序号一致；不同视角/支线弧光请用 track 字段区分，不要靠改 order'));
  }
  if (!h.stageFunction) {
    findings.push(finding('INK-HERO-003', 'advisory', location,
      `阶段「${h.label}」未写 function（阶段功能）`,
      `阶段「${h.label}」缺阶段功能：只贴阶段名不构成结构约束，写手无法据此落地`,
      `补写 hero_journey.function：用一句话说明本章在本阶段里承担什么（参考：${h.canonicalFunction}）`));
  }
  if (!h.keyTurn) {
    findings.push(finding('INK-HERO-003', 'advisory', location,
      `阶段「${h.label}」未写 turn（关键转折）`,
      `阶段「${h.label}」缺关键转折：读者感觉不到本章结尾与开头相比"什么变了"`,
      `补写 hero_journey.turn：本章结束时发生什么不可逆的变化（参考：${h.canonicalTurn}）`));
  }
  const order = h.order;
  const track = h.track || 'main';
  const prevOrder = previous && Number.isFinite(previous.prevOrder) ? previous.prevOrder : (previous && Number.isFinite(previous.maxOrder) ? previous.maxOrder : null);
  const maxOrder = previous && Number.isFinite(previous.maxOrder) ? previous.maxOrder : prevOrder;
  const prevCh = previous && previous.maxChapter ? previous.maxChapter : null;
  if (maxOrder && order < maxOrder && !h.regression) {
    findings.push(finding('INK-HERO-004', 'review_required', location,
      `轨道 ${track}：本章阶段序 ${order}（${h.label}）< 前文同轨最高阶段序 ${maxOrder}${prevCh ? `（第${prevCh}章）` : ''}，且未声明 regression`,
      `同轨道（${track}）阶段回退：本章阶段序 ${order}（${h.label}）低于前文同轨最高阶段序 ${maxOrder}（第${prevCh || '?'}章）——若非刻意回退/插叙，请核对阶段卡；若为弧光回退或叙事倒叙请确认 regression / track 声明`,
      '若是刻意回退或插叙，在 hero_journey.regression 置 true 并在 function 写明回退代价；若属另一条视角/人物弧光轨道，请设置正确的 track'));
  }
  const jump = Number.isFinite(Number(maxStageJump)) && Number(maxStageJump) >= 1 ? Math.trunc(Number(maxStageJump)) : 4;
  if (prevOrder && order > prevOrder + jump) {
    findings.push(finding('INK-HERO-005', 'advisory', location,
      `前文同轨最近阶段序 ${prevOrder} → 本章 ${order}（${h.label}），一次跨 ${order - prevOrder} 阶（阈值 ${jump}）`,
      '阶段跳跃过大：中间阶段（尤其磨难→报酬的因果）没有章节承载，转折容易无根',
      '确认中间阶段已在卷纲/其他章节交代；若确属有意的加速，在 function 里写明被压缩阶段的承接方式'));
  }
  return findings;
}

/**
 * 从文件名提取章号（锚定章节语义，避免把卷号/年份当章号）：
 *  「第1卷_第05章.md」→ 5；「细纲_第005章.md」→ 5；「chapter-05.md」/「chapter-07-outline.md」→ 5 / 7；
 *  「05.md」→ 5；「chapter-2026-notes.md」等非章节编号 → null。
 */
export function chapterNumberFromName(name) {
  const s = String(name || '').trim();
  if (!s) return null;
  const cn = /第\s*0*(\d+)\s*章/.exec(s);
  if (cn) return Number(cn[1]);
  const en = /chapter-0*(\d{1,4})(?=\.md$|[-_](?:outline|细纲|大纲)(?:\.md)?$|$)/i.exec(s);
  if (en) return Number(en[1]);
  const bare = /^0*(\d{1,4})(?:\.md)?$/i.exec(s);
  if (bare) return Number(bare[1]);
  return null;
}

/** 只认「细纲类」文件名：`细纲_第003章.md`、`第12章大纲.md`、`chapter-07-outline.md`。 */
export const OUTLINE_NAME_RE = /细纲|第\s*\d+\s*章|chapter|outline|细目/i;

const MAX_WALK_DEPTH = 3;

function baseName(p) {
  const s = String(p || '');
  const parts = s.split(/[\\/]/);
  return parts[parts.length - 1] || s;
}

function joinPath(dir, name) {
  return `${dir.replace(/[\\/]+$/, '')}/${name}`;
}

/** 列出大纲目录下的细纲文件（可递归一卷一层）。纯函数：文件系统能力由 deps 注入。 */
export function listOutlineFiles(outlineDir, deps, options = {}) {
  const out = [];
  if (!outlineDir || !deps || typeof deps.readdirSync !== 'function') return out;
  const limit = Number.isFinite(Number(options.maxDepth)) ? Number(options.maxDepth) : MAX_WALK_DEPTH;
  const seen = new Set();
  const walk = (dir, depth) => {
    if (depth > limit) return;
    let entries = [];
    try { entries = deps.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const name = typeof entry === 'string' ? entry : (entry && entry.name);
      if (!name) continue;
      if (entry && typeof entry === 'object') {
        if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;
        if (typeof entry.isDirectory === 'function' && entry.isDirectory()) { walk(joinPath(dir, name), depth + 1); continue; }
      }
      if (!/\.md$/i.test(name) || !OUTLINE_NAME_RE.test(name)) continue;
      const child = joinPath(dir, name);
      if (seen.has(child)) continue;
      seen.add(child);
      out.push(child);
    }
  };
  walk(outlineDir, 0);
  return out.sort();
}

/** 扫描大纲目录，返回各章已声明且合法的 stage 项（按章号排序）。`order` 恒为 canonical 序号。 */
export function scanHeroStages(outlineDir, deps, options = {}) {
  const out = [];
  if (!outlineDir || !deps) return out;
  const normDir = String(outlineDir).replace(/[\\/]+$/, '').replace(/\\/g, '/');
  for (const file of listOutlineFiles(outlineDir, deps, options)) {
    let content = '';
    try { content = deps.readFileSync(file, 'utf8'); } catch { continue; }
    const { frontMatter } = deps.splitFrontMatter(content);
    if (!frontMatter) continue;
    let fm = {};
    try { fm = deps.parseYaml(frontMatter); } catch { continue; }
    if (!fm || typeof fm !== 'object' || Array.isArray(fm)) continue;
    const hero = parseHeroJourney(fm);
    if (!hero.declared || !hero.stage) continue;
    const name = baseName(file);
    const normFile = file.replace(/\\/g, '/');
    const item = {
      chapter: chapterNumberFromName(name),
      order: hero.order,
      stage: hero.stage,
      label: hero.label,
      track: hero.track || 'main',
      regression: Boolean(hero.regression),
      file: name,
      relFile: normFile.startsWith(`${normDir}/`) ? normFile.slice(normDir.length + 1) : name,
    };
    if (options.withHero) { item.hero = hero; item.path = file; }
    out.push(item);
  }
  out.sort((a, b) => (a.chapter ?? 1e9) - (b.chapter ?? 1e9));
  return out;
}

function stageTrackOf(s) {
  return (s && (s.track || (s.hero && s.hero.track))) || 'main';
}

function trackFilterOf(track) {
  return track !== 'all' && track !== null ? String(track) : null;
}

/** 给定当前章号，算出同轨道此前最高阶段（track 默认 'main'；传 'all' 或 null 可跨轨汇总）。 */
export function previousHeroStage(stages, chapter, track = 'main') {
  const cur = Number.isFinite(Number(chapter)) ? Number(chapter) : null;
  const filterTrack = trackFilterOf(track);
  let prevOrder = null;
  let prevChapter = null;
  let maxOrder = null;
  let maxChapter = null;
  for (const s of stages || []) {
    if (filterTrack !== null && stageTrackOf(s) !== filterTrack) continue;
    if (!Number.isFinite(s.order)) continue;
    if (cur !== null && !(s.chapter !== null && s.chapter !== undefined && s.chapter < cur)) continue;
    if (s.chapter !== null && s.chapter !== undefined) {
      if (prevChapter === null || s.chapter > prevChapter) { prevChapter = s.chapter; prevOrder = s.order; }
    } else if (prevOrder === null) {
      prevOrder = s.order;
    }
    if (maxOrder === null || s.order > maxOrder) { maxOrder = s.order; maxChapter = s.chapter ?? null; }
  }
  if (maxOrder === null) maxOrder = prevOrder;
  return { prevOrder, prevChapter, maxOrder, maxChapter };
}

/**
 * 全书弧光覆盖度（架构师/主编卷级视角）：按 track（默认 'main'）过滤，
 * 显式声明 `regression: true` 的章不计入非刻意倒序统计；`byTrack` 给出各轨道摘要。
 */
export function heroArcCoverage(stages, options = {}) {
  const track = options.track === undefined ? 'main' : options.track;
  const compute = (trackFilter) => {
    const filterTrack = trackFilterOf(trackFilter);
    const items = (stages || []).filter((s) => (filterTrack === null || stageTrackOf(s) === filterTrack) && Number.isFinite(s.order));
    const present = new Set(items.map((s) => s.order));
    const nonRegressing = items
      .filter((s) => !(s.regression === true || (s.hero && s.hero.regression === true)))
      .sort((a, b) => (a.chapter ?? 1e9) - (b.chapter ?? 1e9));
    const regressions = [];
    for (let i = 1; i < nonRegressing.length; i += 1) {
      if (nonRegressing[i].order < nonRegressing[i - 1].order) regressions.push({ from: nonRegressing[i - 1].order, to: nonRegressing[i].order });
    }
    return {
      covered: present.size,
      total: HERO_STAGES.length,
      missing: HERO_STAGES.filter((s) => !present.has(s.order)).map((s) => ({ order: s.order, id: s.id, label: s.label })),
      regressions,
    };
  };
  const mainResult = compute(track);
  const trackNames = new Set((stages || []).map(stageTrackOf));
  trackNames.add('main');
  const byTrack = {};
  for (const name of [...trackNames].sort()) byTrack[name] = compute(name);
  return { ...mainResult, track, byTrack };
}
