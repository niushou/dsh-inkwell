/**
 * 上下文装配器：按依赖图 + token 预算装配任务包。
 *
 * 裁剪优先级（从先砍到后砍）：前文摘录 → 伏笔节选 → 记忆命中块。
 * 省略必须可见——写进任务包尾部，也写进审计。
 */
import fs from 'node:fs';
import path from 'node:path';
import { estimateTokens, countWords } from '../core/tokens.js';
import { listChapters, readChapter, readStyleSheet } from '../ledger/story-project.js';
import { buildResidentBlock, buildTriggerBlock } from '../memory/inject.js';
import { projectForRole } from '../memory/views.js';
import { parseSceneRequirement } from '../gates/inkwell-rules.js';

/** 角色卡文本。 */
function characterCards(root, names) {
  const cards = [];
  for (const name of names.slice(0, 12)) {
    const file = findCharacterFile(root, name);
    if (!file) {
      cards.push(`### ${name}\n（项目内无角色卡文件）`);
      continue;
    }
    const raw = fs.readFileSync(file, 'utf8');
    cards.push(`### ${name}\n${raw.slice(0, 1200)}`);
  }
  return cards.join('\n\n');
}

function findCharacterFile(root, name) {
  const dir = path.join(root, 'characters');
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
    const hit = files.find((f) => f.replace(/\.md$/, '') === name);
    return hit ? path.join(dir, hit) : null;
  } catch {
    return null;
  }
}

/** 前章结尾摘录。当前章已存在且为第一章时没有前章；当前章尚未落盘时取最后一个已落盘章。 */
function priorChapterTail(root, chapter, maxChars) {
  const chapters = listChapters(root);
  const index = chapters.findIndex((c) => String(c.number) === String(chapter) || c.fileNumber === Number(chapter));
  let previous = null;
  if (index > 0) previous = chapters[index - 1];
  else if (index === -1) previous = chapters[chapters.length - 1] || null;
  if (!previous) return '';
  try {
    const body = readChapter(root, previous.id).body;
    const trimmed = body.trim();
    return trimmed.length > maxChars ? trimmed.slice(-maxChars) : trimmed;
  } catch {
    return '';
  }
}

/**
 * 装配任务包。
 *
 * @param {object} options
 * @param {string} options.projectRoot
 * @param {object} options.depGraph
 * @param {number} [options.budgetTokens]
 * @param {object[]} [options.records] 记忆记录
 * @param {object} [options.memoryRules]
 * @param {string} [options.roleId]
 */
export function packTaskPackage(options) {
  const root = options.projectRoot;
  const graph = options.depGraph;
  const budget = options.budgetTokens ?? 12000;
  const roleId = options.roleId ?? 'inkwell-writer';
  const config = options.config || {};
  const memoryBudgetBytes = Number.isInteger(config.memoryBudgetBytes) && config.memoryBudgetBytes >= 256
    ? config.memoryBudgetBytes : null;
  const omissions = [];

  const blocks = [];
  const used = [];

  const push = (id, priority, text, meta = {}) => {
    if (!text || !text.trim()) return;
    blocks.push({ id, priority, text, ...meta });
  };

  // 0. 硬约束（不可裁剪）
  push('contract', 0, options.instructions || '按任务包写作，不越细纲边界，不写账本。');
  push('outline', 0, renderOutline(graph));
  push('structure', 0, renderStructureBlock(graph));

  // 1. 记忆命中（写手只见 world_fact / character_belief），受 memoryBudgetBytes 总预算硬约束
  const records = projectForRole(options.records || [], roleId);
  const memoryByteCap = memoryBudgetBytes
    ? Math.max(256, Math.min(config.triggerBlockBytes ?? 2048, memoryBudgetBytes))
    : (config.triggerBlockBytes ?? 2048);
  const trigger = buildTriggerBlock(records, options.memoryRules || {}, {
    roleId,
    topK: config.triggerBlockTopK ?? 4,
    byteBudget: memoryByteCap,
  });
  push('memory-trigger', 3, trigger.text, { hits: trigger.hits.length, omitted: trigger.omitted });
  if (memoryBudgetBytes && Buffer.byteLength(trigger.text, 'utf8') > memoryBudgetBytes) {
    omissions.push(`记忆块超出 memoryBudgetBytes（${memoryBudgetBytes} 字节）已截断`);
  }

  // 2. 前章结尾
  const tailChars = config.priorChapterTailChars ?? 1500;
  push('prior-tail', 4, priorChapterTail(root, graph.chapter, tailChars), { maxChars: tailChars });

  // 3. 角色卡
  push('characters', 2, characterCards(root, graph.characters), { count: graph.characters.length });

  // 4. 活跃伏笔
  const clueLimit = config.activeClueLimit ?? 15;
  const clues = graph.clues.slice(0, clueLimit);
  push('clues', 2, renderClues(clues), { count: clues.length, truncated: graph.clues.length > clues.length });
  if (graph.clues.length > clues.length) {
    omissions.push(`伏笔节选：${graph.clues.length - clues.length} 条未纳入（超出 ${clueLimit} 条上限）`);
  }

  // 5. 时间线位置
  if (graph.timeline.length > 0) push('timeline', 2, renderTimeline(graph));

  // 6. 文风指纹
  const style = readStyleSheet(root);
  if (style) push('style', 2, style.slice(0, 2000));

  // 7. 常驻块
  const residentCap = memoryBudgetBytes
    ? Math.max(0, Math.min(config.residentBlockBytes ?? 1536, memoryBudgetBytes - Buffer.byteLength(trigger.text, 'utf8')))
    : (config.residentBlockBytes ?? 1536);
  const resident = residentCap > 0 ? buildResidentBlock(options.records || [], {
    roleId,
    bookScope: options.bookScope,
    budgetBytes: residentCap,
  }) : { text: '' };
  push('resident', 1, resident.text);

  // 预算裁剪：从高 priority（低裁剪优先级）开始砍
  const CROP_ORDER = ['prior-tail', 'clues', 'memory-trigger'];
  let total = blocks.reduce((sum, b) => sum + estimateTokens(b.text), 0);
  for (const id of CROP_ORDER) {
    if (total <= budget) break;
    const block = blocks.find((b) => b.id === id);
    if (!block) continue;
    const excess = total - budget;
    const blockTokens = estimateTokens(block.text);
    if (blockTokens <= excess) {
      total -= blockTokens;
      used.push({ id, dropped: true });
      omissions.push(`${block.id}：整块省略（超出预算）`);
      block.text = '';
    } else {
      const keepTokens = Math.max(0, blockTokens - excess);
      const keepChars = Math.floor(keepTokens * 1.5);
      block.text = `${String(block.text).slice(0, keepChars)}\n（本块已按预算截断）`;
      omissions.push(`${block.id}：按预算截断`);
      total = budget;
    }
  }

  const body = blocks
    .filter((b) => b.text && b.text.trim())
    .map((b) => b.text)
    .join('\n\n---\n\n');

  const tokens = estimateTokens(body);
  if (omissions.length > 0) {
    return {
      text: `${body}\n\n【本次省略】${omissions.join('；')}（省略内容未进入上下文）`,
      tokens,
      budget,
      omissions,
      withinBudget: tokens <= budget,
    };
  }
  return { text: body, tokens, budget, omissions: [], withinBudget: tokens <= budget };
}

function renderOutline(graph) {
  const lines = ['【本章细纲】'];
  if (!graph.hasOutline) {
    lines.push('（缺少细纲——请退回架构环节补纲，不要凭空虚写）');
    return lines.join('\n');
  }
  if (graph.title) lines.push(`标题：${graph.title}`);
  if (graph.beat) lines.push(`节拍：${graph.beat}`);
  if (graph.pov) lines.push(`视角：${graph.pov}`);
  if (graph.storyTime) lines.push(`故事时间：${graph.storyTime}`);
  if (graph.location) lines.push(`地点：${graph.location}`);
  if (graph.characters.length > 0) lines.push(`出场角色：${graph.characters.join('、')}`);
  if (graph.requiredScenes.length > 0) lines.push(`必写场景：\n${graph.requiredScenes.map((s) => `- ${renderSceneRequirement(s)}`).join('\n')}`);
  if (graph.readerKnown.length > 0) lines.push(`读者已知：${graph.readerKnown.join('；')}`);
  if (graph.hook) lines.push(`章尾钩子：${graph.hook}`);
  return lines.join('\n');
}

/** 把必写场景条目（字符串 DSL 或对象）渲染成写手可读的清单项。 */
export function renderSceneRequirement(scene) {
  const spec = parseSceneRequirement(scene);
  const tags = [];
  if (spec.order) tags.push(`顺序${spec.order}`);
  if (spec.soft) tags.push('软性·可缺');
  if (spec.forbid) tags.push('禁写');
  if (spec.regex) tags.push('正则');
  const label = spec.any ? `任一：${spec.any.join(' / ')}` : spec.text;
  return tags.length ? `[${tags.join('｜')}] ${label}` : label;
}

/**
 * 结构任务卡：英雄之旅阶段落到写手面前，而不是停在架构师的脑子里。
 * 无声明或 structure_mode 非 hero 时返回空串（不占预算）。
 */
export function renderStructureBlock(graph) {
  const hero = graph && graph.hero;
  if (!hero || !hero.declared || !hero.stage) return '';
  const lines = [`【本章结构任务｜英雄之旅 第${hero.order}/12阶段】`];
  lines.push(`阶段：${hero.label}（${hero.stage}）｜${hero.actLabel}`);
  const fn = hero.stageFunction || hero.canonicalFunction;
  const turn = hero.keyTurn || hero.canonicalTurn;
  if (hero.stageFunction) lines.push(`阶段功能：${hero.stageFunction}`);
  else lines.push(`阶段功能（参考）：${fn}${hero.canonicalFunction ? '（细纲未写明，以下为阶段通例，须按本国语境具体化）' : ''}`);
  if (hero.keyTurn) lines.push(`关键转折：${hero.keyTurn}`);
  else lines.push(`关键转折（参考）：${turn}（细纲未写明，以下为阶段通例）`);
  if (hero.arcFrom || hero.arcTo) {
    lines.push(`弧光位移：${hero.arcFrom ? hero.arcFrom : '（起点未写）'} → ${hero.arcTo || '（终点未写）'}`);
  } else if (hero.arcChange) {
    lines.push(`弧光位移：${hero.arcChange}`);
  }
  if (hero.endState) lines.push(`终点状态：${hero.endState}`);
  if (hero.regression) lines.push('说明：本章为作者显式声明的结构回退（regression），写手须把回退的代价写实。');
  lines.push(`本轨道：${hero.track || 'main'}（阶段为导航坐标，非僵硬线性公式）`);
  lines.push('写作要求：阶段功能落在事件与选择上，不要在正文里出现阶段名或结构术语。');
  return lines.join('\n');
}

function renderClues(clues) {
  const lines = ['【活跃伏笔】'];
  for (const clue of clues) {
    if (typeof clue === 'object') {
      const id = clue.id || '';
      const summary = clue.summary || '';
      const status = clue.status ? `（${clue.status}）` : '';
      lines.push(`- ${id}${status} ${summary}`.trim());
    } else {
      lines.push(`- ${clue}`);
    }
  }
  return lines.join('\n');
}

function renderTimeline(graph) {
  const lines = ['【时间线位置】'];
  for (const event of graph.timeline) {
    if (typeof event === 'object') {
      lines.push(`- ${event.story_time || ''} ${event.objective_fact || JSON.stringify(event)}`.trim());
    } else {
      lines.push(`- ${event}`);
    }
  }
  return lines.join('\n');
}

export { countWords };