/**
 * 墨井自建门禁判据。
 *
 * 这些规则不依赖 story CLI，即使 CLI 不可用也能跑。
 * 判据表是自建的（不搬 oh-story 的原文表述），但 oh 的门禁脚本仍是机械判定主力。
 */
import { countWords } from '../core/tokens.js';

export const RULE_IDS = Object.freeze({
  WORD_COUNT: 'INK-WORD-001',
  DEPENDENCY: 'INK-DEP-001',
  DEPENDENCY_ORDER: 'INK-DEP-002',
  DEPENDENCY_FORBIDDEN: 'INK-DEP-003',
  DEPENDENCY_SOFT: 'INK-DEP-004',
  HIDDEN_ENTITY: 'INK-MENT-001',
});

/**
 * 字数区间：按 target-words ± 容差。
 * target-words 优先取调用方传入值，其次取 story.md 的 frontmatter。
 */
export function checkWordCount({ text, targetWords, tolerance = 0.15, location = '' }) {
  if (!targetWords || targetWords <= 0) {
    return { ok: true, skipped: true, reason: '未声明 target-words，跳过字数门禁' };
  }
  const actual = countWords(text);
  const min = Math.floor(targetWords * (1 - tolerance));
  const max = Math.ceil(targetWords * (1 + tolerance));
  if (actual >= min && actual <= max) {
    return { ok: true, actual, min, max, target: targetWords };
  }
  const direction = actual < min ? '偏短' : '偏长';
  return {
    ok: false,
    actual,
    min,
    max,
    target: targetWords,
    finding: {
      severity: 'S1',
      category: 'structure',
      location,
      evidence: '',
      issue: `本章字数 ${actual} ${direction}：目标 ${targetWords}，允许区间 ${min}–${max}`,
      fix: actual < min
        ? `补足约 ${min - actual} 字的实写内容（补场景或补对话，不要靠描写堆砌）`
        : `删减约 ${actual - max} 字（优先删重复心理描写与回顾段，不要砍情节）`,
      gate: 'blocking',
      ruleId: RULE_IDS.WORD_COUNT,
    },
  };
}

/**
 * 解析「必写场景」条目为结构化需求（兼容旧版纯字符串）。
 *
 * 字符串 DSL：
 *   "码头告别"          → 必写，正文须包含该子串
 *   "?夜雨"             → 软要求（缺了只提醒，不阻断）
 *   "!替身"             → 禁止出现（出现了阻断）
 *   "1|码头告别"        → 带顺序号：order 小的必须先于 order 大的首次出现
 *   "任一：白昼|晨昏"   → any-of：任一子串出现即视为落地
 *   "/^第[一二]章/"     → 正则锚点（/pattern/ 形式）
 * 对象形式（yaml front matter 流式映射）：
 *   {text: 码头告别, order: 1, soft: false, forbid: false, any: [a, b]}
 */
export function parseSceneRequirement(scene) {
  if (scene && typeof scene === 'object' && !Array.isArray(scene)) {
    const anyList = Array.isArray(scene.any) ? scene.any.map(String).map((s) => s.trim()).filter(Boolean) : null;
    const text = String(scene.text ?? scene.scene ?? scene.anchor ?? '').trim();
    const orderRaw = Number(scene.order);
    let regex = false;
    let regexBody = '';
    if (scene.regex === true || (typeof scene.regex === 'string' && scene.regex.trim())) {
      const rawPattern = typeof scene.regex === 'string' ? scene.regex.trim() : text;
      const body = /^\/[\s\S]+\/[a-z]*$/.test(rawPattern) ? rawPattern.slice(1, rawPattern.lastIndexOf('/')) : rawPattern;
      try { new RegExp(body); regex = true; regexBody = body; } catch { regex = false; regexBody = ''; }
    }
    return {
      text: regex && !text ? regexBody : text,
      order: Number.isFinite(orderRaw) && orderRaw > 0 ? Math.trunc(orderRaw) : null,
      soft: scene.soft === true || scene.optional === true,
      forbid: scene.forbid === true || scene.forbidden === true,
      any: anyList && anyList.length ? anyList : null,
      regex,
      regexBody,
      raw: scene,
    };
  }
  let s = String(scene ?? '').trim();
  const spec = { text: s, order: null, soft: false, forbid: false, any: null, regex: false, regexBody: '', raw: scene };
  if (s.startsWith('?') || s.startsWith('？')) { spec.soft = true; s = s.slice(1).trim(); }
  else if (s.startsWith('!') || s.startsWith('！')) { spec.forbid = true; s = s.slice(1).trim(); }
  const orderMatch = /^(\d+)\s*[|｜:：]\s*(.+)$/.exec(s);
  if (orderMatch) { spec.order = Number(orderMatch[1]); s = orderMatch[2].trim(); }
  const anyMatch = /^任一[：:]\s*(.+)$/.exec(s);
  if (anyMatch) {
    spec.any = anyMatch[1].split(/[|｜]/).map((x) => x.trim()).filter(Boolean);
  } else if (s.startsWith('/') && s.lastIndexOf('/') > 0) {
    const body = s.slice(1, s.lastIndexOf('/'));
    try { new RegExp(body); spec.regex = true; spec.regexBody = body; } catch { /* 非法正则当普通子串 */ }
  }
  spec.text = s;
  return spec;
}

function sceneLabel(spec) {
  if (spec.any) return `任一（${spec.any.join(' / ')}）`;
  return spec.text;
}

function sceneFirstIndex(text, spec) {
  if (spec.any) {
    let best = -1;
    for (const alt of spec.any) {
      const i = text.indexOf(alt);
      if (i >= 0 && (best === -1 || i < best)) best = i;
    }
    return best;
  }
  if (spec.regex) {
    const body = spec.regexBody || spec.text.slice(1, spec.text.lastIndexOf('/'));
    const m = new RegExp(body).exec(text);
    return m ? m.index : -1;
  }
  return spec.text === '' ? -1 : text.indexOf(spec.text);
}

function sceneFinding({ ruleId, gate, location, evidence, issue, fix }) {
  return { severity: gate === 'blocking' ? 'S1' : 'S3', category: 'structure', location, evidence, issue, fix, gate, ruleId };
}

/**
 * 依赖闭合：细纲要求的场景是否都在正文里落地，且落点顺序、禁写项、软要求各自被正确处理。
 * @param {Array<string|object>} requiredScenes 细纲里的场景锚点（字符串 DSL 或结构化对象）
 * @returns {{
 *   ok: boolean, skipped?: boolean, checked: number, findings: object[], finding: object|null,
 *   missing: string[], missingSoft: string[], forbiddenHits: string[], orderViolations: Array<{before: string, after: string}>
 * }}
 */
export function checkDependencyClosure({ text, requiredScenes = [], location = '' }) {
  const body = String(text ?? '');
  const specs = (Array.isArray(requiredScenes) ? requiredScenes : [])
    .map(parseSceneRequirement)
    .filter((spec) => (spec.any && spec.any.length > 0) || spec.text !== '');
  if (specs.length === 0) {
    return { ok: true, skipped: true, reason: '细纲未声明必写场景，跳过依赖闭合门禁', checked: 0, findings: [], finding: null, missing: [], missingSoft: [], forbiddenHits: [], orderViolations: [] };
  }

  const findings = [];
  const missing = [];
  const missingSoft = [];
  const forbiddenHits = [];
  const present = [];

  for (const spec of specs) {
    const idx = sceneFirstIndex(body, spec);
    if (spec.forbid) {
      if (idx >= 0) {
        forbiddenHits.push(sceneLabel(spec));
        findings.push(sceneFinding({
          ruleId: RULE_IDS.DEPENDENCY_FORBIDDEN, gate: 'blocking', location,
          evidence: sceneLabel(spec),
          issue: `细纲把「${sceneLabel(spec)}」标为禁止场景，但正文出现了（位置 ${idx}）`,
          fix: `删除「${sceneLabel(spec)}」相关情节，或由作者确认改细纲（去掉 ! 前缀）`,
        }));
      }
      continue;
    }
    if (idx >= 0) {
      present.push({ spec, index: idx });
    } else if (spec.soft) {
      missingSoft.push(sceneLabel(spec));
    } else {
      missing.push(sceneLabel(spec));
    }
  }

  if (missing.length > 0) {
    const landed = specs.filter((s) => !s.forbid && !s.soft).length - missing.length;
    findings.push(sceneFinding({
      ruleId: RULE_IDS.DEPENDENCY, gate: 'blocking', location,
      evidence: missing.join('；'),
      issue: `细纲要求 ${specs.filter((s) => !s.forbid && !s.soft).length} 个必写场景，正文只落地了 ${Math.max(0, landed)} 个：${missing.join('、')} 未在正文中出现`,
      fix: missing.map((m) => `补写场景「${m}」，或由作者确认改细纲`).join('；'),
    }));
  }

  if (missingSoft.length > 0) {
    findings.push(sceneFinding({
      ruleId: RULE_IDS.DEPENDENCY_SOFT, gate: 'advisory', location,
      evidence: missingSoft.join('；'),
      issue: `软性场景未落地（仅提醒，不阻断）：${missingSoft.join('、')}`,
      fix: '确认是否为有意取舍；若仍需，补一句锚点即可',
    }));
  }

  // 顺序约束：同章内带 order 的场景按 order 升序应分别在正文中首次出现
  const ordered = present
    .filter((p) => Number.isFinite(p.spec.order))
    .sort((a, b) => a.spec.order - b.spec.order);
  const orderViolations = [];
  for (let i = 1; i < ordered.length; i += 1) {
    const before = ordered[i - 1];
    const after = ordered[i];
    if (after.index < before.index) {
      orderViolations.push({ before: sceneLabel(before.spec), after: sceneLabel(after.spec) });
      findings.push(sceneFinding({
        ruleId: RULE_IDS.DEPENDENCY_ORDER, gate: 'blocking', location,
        evidence: `「${sceneLabel(before.spec)}」(order ${before.spec.order}, 位置 ${before.index}) 应早于「${sceneLabel(after.spec)}」(order ${after.spec.order}, 位置 ${after.index})`,
        issue: `场景顺序违背细纲：带顺序号的场景首次出现次序应与 order 一致——「${sceneLabel(before.spec)}」须先于「${sceneLabel(after.spec)}」`,
        fix: '调整段落次序使顺序号小的场景先出现，或由作者确认修订细纲顺序号',
      }));
    }
  }

  const blocking = findings.filter((f) => f.gate === 'blocking');
  return {
    ok: blocking.length === 0,
    checked: specs.length,
    findings,
    finding: blocking[0] || null,
    missing,
    missingSoft,
    forbiddenHits,
    orderViolations,
  };
}

/**
 * 隐藏实体：本章未申报却在正文出现的角色/地点。
 * @param {string[]} listedNames 本章申报的名字
 * @param {string[]} allNames 项目里所有实体名
 */
export function checkHiddenEntities({ text, listedNames = [], allNames = [], location = '' }) {
  const listed = new Set(listedNames.map((n) => String(n).trim()).filter(Boolean));
  const hidden = [];
  for (const name of allNames) {
    const n = String(name).trim();
    if (!n || n.length < 2) continue;
    if (listed.has(n)) continue;
    if (text.includes(n)) hidden.push(n);
  }
  if (hidden.length === 0) return { ok: true, hidden: [] };
  return {
    ok: false,
    hidden,
    finding: {
      severity: 'S1',
      category: 'knowledge',
      location,
      evidence: hidden.join('、'),
      issue: `正文出现了本章未申报的实体：${hidden.join('、')}。要么补进本章角色表，要么删掉。`,
      fix: hidden.map((h) => `补申报「${h}」或从正文移除`).join('；'),
      gate: 'blocking',
      ruleId: RULE_IDS.HIDDEN_ENTITY,
    },
  };
}