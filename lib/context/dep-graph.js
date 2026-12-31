/**
 * 依赖图：细纲 → 本章涉及的角色 / 伏笔 / 时间点 / 读者已知边界。
 *
 * 「预览式依赖规划」的第一层：先决定本章需要什么，再决定装配什么。
 * 细纲缺失时返回空图，由上层回退到 S4 补纲。
 */
import {
  findOutline,
  listedCharacters,
  listCharacters,
  readChapter,
  requiredScenes,
} from '../ledger/story-project.js';
import { parseHeroJourney } from '../story/hero-journey.js';

function asArray(value) {
  if (value === undefined || value === null) return [];
  // 结构化条目（对象）保留原样，避免被 String() 拍成 "[object Object]"
  return [].concat(value)
    .filter((v) => v !== null && v !== undefined && v !== '')
    .map((v) => (typeof v === 'object' ? v : String(v)));
}

/**
 * 生成依赖图。
 * @param {string} root story 项目根
 * @param {number|string} chapter 章号
 */
export function buildDepGraph(root, chapter) {
  const outline = findOutline(root, chapter);
  const fm = outline ? (outline.frontMatter || {}) : {};
  const body = outline ? (outline.body || '') : '';

  const characters = [
    ...asArray(fm.characters),
    ...asArray(fm.roles),
    ...asArray(listedCharacters(root, chapter)),
  ];

  const clues = [
    ...asArray(fm.clues),
    ...asArray(fm.foreshadow),
    ...asArray(fm.active_clues),
  ].map((item) => (typeof item === 'object' && item !== null ? item : { id: String(item) }));

  const timeline = asArray(fm.timeline_events || fm.timeline);

  const readerKnown = asArray(fm.reader_knowledge || fm.reader_known);

  const hidden = asArray(fm.hidden);
  const hero = parseHeroJourney(fm);
  const structureMode = String(fm.structure_mode || fm.structureMode || fm['结构模式'] || 'hero').toLowerCase();

  return {
    chapter,
    hasOutline: Boolean(outline),
    outlineFile: outline ? outline.file : null,
    title: fm.title || '',
    hero,
    structureMode,
    heroRegression: hero.regression === true || fm.hero_regression === true || fm.heroRegression === true,
    characters: [...new Set(characters)],
    allCharacters: listCharacters(root),
    clues,
    timeline,
    readerKnown,
    hidden,
    requiredScenes: requiredScenes(root, chapter),
    beat: fm.beat || '',
    hook: fm.hook || '',
    summary: fm.summary || extractFirstParagraph(body),
    pov: fm.pov || '',
    storyTime: fm.story_time || fm.date || '',
    location: fm.location || '',
  };
}

function extractFirstParagraph(text) {
  const paragraphs = String(text || '').split(/\r?\n\r?\n/).map((p) => p.trim()).filter(Boolean);
  return paragraphs[0] || '';
}