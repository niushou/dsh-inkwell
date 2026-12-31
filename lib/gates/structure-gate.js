/**
 * 结构层门禁（英雄之旅）：把「细纲阶段卡」从可选备注升级为可判定的结构约束。
 *
 * 判定对象 = 本章细纲 front matter 的 hero_journey / hero_stage 声明 + 大纲目录内前文同轨各章的声明。
 * 规则号：
 *   INK-HERO-001 未声明阶段（默认不报；config.heroJourneyRequired=true 时 blocking）
 *   INK-HERO-002 阶段非法（blocking）
 *   INK-HERO-003 阶段卡为空壳：缺 function / turn（advisory）
 *   INK-HERO-004 同轨道阶段回退且未声明 regression（review_required）
 *   INK-HERO-005 相邻同轨声明章跨度 > heroMaxStageJump（advisory）
 *   INK-HERO-006 显式声明 order 与阶段 canonical 序号不一致（review_required）
 *   INK-STRUCT-READ 细纲文件存在但读取失败（required 时 blocking，否则 review_required）
 *   INK-STRUCT-YAML 细纲 front matter YAML 解析失败（required 时 blocking，否则 review_required）
 *
 * 恒等式（inspectStructure）：
 *   total === declared（合法阶段卡数） + invalidDeclared（非法/读失败/YAML 错误数） + undeclared.length
 *
 * 两类消费者：
 *   · checkStructureGate —— 单章闸门（S4 写前 / S6 落盘），只关心本章与紧邻同轨前文。
 *   · inspectStructure   —— 全书结构体检（CLI `inkwell structure` / doctor），只读不写，给覆盖度与逐章问题。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseYaml, splitFrontMatter } from '../core/yaml-lite.js';
import { inkwellPaths } from '../core/paths.js';
import { resolveOutlineFile } from './outline-contract.js';
import {
  HERO_STAGES,
  parseHeroJourney,
  validateHeroJourney,
  scanHeroStages,
  listOutlineFiles,
  previousHeroStage,
  chapterNumberFromName,
  heroArcCoverage,
} from '../story/hero-journey.js';

/** 注入给 hero-journey 的文件系统能力（纯函数侧不直接引 fs）。 */
export const FS_DEPS = Object.freeze({
  readdirSync: (dir, options) => fs.readdirSync(dir, options),
  readFileSync: (file, enc) => fs.readFileSync(file, enc),
  splitFrontMatter,
  parseYaml,
});

function relLocation(projectRoot, file) {
  if (!projectRoot || !file) return file || '';
  const rel = path.relative(projectRoot, file);
  return rel && !rel.startsWith('..') ? rel.replace(/\\/g, '/') : file;
}

/** 大纲目录（story 项目约定：<root>/大纲）。 */
export function outlineDirOf(projectRoot) {
  return projectRoot ? inkwellPaths(projectRoot).story.outline : null;
}

/** child 是否位于 parent 目录之下（含更深层）。 */
function isWithin(parent, child) {
  if (!parent || !child) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * yaml-lite 契约是宽松容错（不抛异常），因此这里额外做窄化的未闭合流式括号检测，
 * 避免把 `tags: [a, b` 之类坏 YAML 静默当成字符串值继续放行。
 */
function hasUnclosedFlowBracket(frontMatter) {
  for (const rawLine of String(frontMatter || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    let val = '';
    if (line.startsWith('- ')) val = line.slice(2).trim();
    else {
      const colon = line.indexOf(':');
      if (colon >= 0) val = line.slice(colon + 1).trim();
    }
    if (!val) continue;
    if ((val.startsWith('[') && !val.includes(']')) || (val.startsWith('{') && !val.includes('}'))) return true;
  }
  return false;
}

const outlineParseCache = new Map();
const stageScanCache = new Map();
const PARSE_CACHE_MAX = 64;

function isDefaultDeps(deps) {
  return deps.readdirSync === FS_DEPS.readdirSync
    && deps.readFileSync === FS_DEPS.readFileSync
    && deps.splitFrontMatter === FS_DEPS.splitFrontMatter
    && deps.parseYaml === FS_DEPS.parseYaml;
}

function fileStamp(file) {
  try {
    const st = fs.statSync(file, { bigint: true });
    return `${st.mtimeNs}:${st.size}`;
  } catch {
    return 'absent';
  }
}

/** 读取并解析一份细纲：区分「读失败」「YAML 坏」「无 frontmatter」「正常」。 */
function readOutlineParsed(file, deps) {
  const cacheable = isDefaultDeps(deps);
  const cacheKey = cacheable ? `${file}\u0001${fileStamp(file)}` : null;
  if (cacheable) {
    const hit = outlineParseCache.get(cacheKey);
    if (hit) return hit;
  }
  const result = readOutlineParsedRaw(file, deps);
  if (cacheable) {
    outlineParseCache.set(cacheKey, result);
    while (outlineParseCache.size > PARSE_CACHE_MAX) outlineParseCache.delete(outlineParseCache.keys().next().value);
  }
  return result;
}

function readOutlineParsedRaw(file, deps) {
  let raw = '';
  try {
    raw = deps.readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, kind: 'read', error: err && err.message ? String(err.message) : String(err) };
  }
  if (typeof raw !== 'string') {
    return { ok: false, kind: 'read', error: '细纲读取结果不是文本' };
  }
  let split;
  try {
    split = deps.splitFrontMatter(raw);
  } catch (err) {
    return { ok: false, kind: 'yaml', error: err && err.message ? String(err.message) : String(err), raw };
  }
  const frontMatter = split ? split.frontMatter : null;
  const body = split && typeof split.body === 'string' ? split.body : raw;
  if (frontMatter === null || frontMatter === undefined || frontMatter === '') {
    return { ok: true, fm: {}, hasFrontMatter: false, raw, body };
  }
  if (hasUnclosedFlowBracket(frontMatter)) {
    return { ok: false, kind: 'yaml', error: 'front matter 存在未闭合的流式括号（[ 或 {）', raw, body };
  }
  let fm;
  try {
    fm = deps.parseYaml(frontMatter);
  } catch (err) {
    return { ok: false, kind: 'yaml', error: err && err.message ? String(err.message) : String(err), raw, body };
  }
  if (!fm || typeof fm !== 'object' || Array.isArray(fm)) {
    return { ok: false, kind: 'yaml', error: 'front matter YAML 顶层不是键值对象', raw, body };
  }
  return { ok: true, fm, hasFrontMatter: true, raw, body };
}

/** 扫描大纲目录的合法阶段卡；默认 fs 依赖下按目录内文件戳记忆化（测试注入 fsDeps 时直通）。 */
function scanHeroStagesCached(scanRoot, deps) {
  if (!isDefaultDeps(deps)) return scanHeroStages(scanRoot, deps);
  const files = listOutlineFiles(scanRoot, deps);
  const sig = files.map((f) => `${f}:${fileStamp(f)}`).join('\u0001');
  const key = `${scanRoot}\u0002${sig}`;
  const hit = stageScanCache.get(key);
  if (hit) return hit;
  const stages = scanHeroStages(scanRoot, deps);
  stageScanCache.set(key, stages);
  while (stageScanCache.size > PARSE_CACHE_MAX) stageScanCache.delete(stageScanCache.keys().next().value);
  return stages;
}

function structIssueFinding(kind, error, location, required) {
  const gate = required ? 'blocking' : 'review_required';
  if (kind === 'read') {
    return {
      ruleId: 'INK-STRUCT-READ', gate, category: 'structure', location: location || '',
      evidence: String(error || ''),
      issue: `细纲文件存在但读取失败：${error}（不能按「未声明阶段」或「无问题」放行）`,
      fix: '检查细纲文件权限、编码与符号链接状态后重试；不要把读失败当作未写阶段卡',
    };
  }
  return {
    ruleId: 'INK-STRUCT-YAML', gate, category: 'structure', location: location || '',
    evidence: String(error || ''),
    issue: `细纲 front matter YAML 解析失败：${error}（不能静默回退为空 front matter）`,
    fix: '修正细纲 front matter 的 YAML 语法（尤其闭合的 [] / {} 与缩进）后重新检查',
  };
}

/**
 * 单章结构门禁。
 * @param {object} args
 * @param {string} args.projectRoot
 * @param {number|string} [args.chapter]
 * @param {string} [args.outlinePath]
 * @param {boolean} [args.required]
 * @param {number} [args.maxStageJump]
 * @param {object} [args.fsDeps] 可注入 readFileSync / parseYaml 等依赖（测试故障注入用）
 */
export function checkStructureGate({ projectRoot, chapter, outlinePath, required = false, maxStageJump = 4, fsDeps } = {}) {
  const deps = { ...FS_DEPS, ...(fsDeps || {}) };
  const resolved = resolveOutlineFile(projectRoot, chapter, outlinePath);
  const emptyHero = parseHeroJourney({});
  const emptyPrevious = { prevOrder: null, prevChapter: null, maxOrder: null, maxChapter: null };
  if (!resolved) {
    const findings = [];
    if (required) {
      findings.push({
        ruleId: 'INK-HERO-001', gate: 'blocking', category: 'structure', location: '',
        evidence: '未找到本章细纲，无法读取英雄之旅阶段声明',
        issue: '结构层要求声明英雄之旅阶段，但本章没有细纲',
        fix: '在 大纲/细纲_第NNN章.md 的 front matter 写 hero_journey 阶段卡（stage / function / turn）',
      });
    }
    return {
      declared: false, hero: emptyHero, previous: emptyPrevious, findings, file: null, stages: [],
      ambiguousOutline: false, outlineCandidates: [],
    };
  }
  const parsed = readOutlineParsed(resolved.file, deps);
  const location = relLocation(projectRoot, resolved.file);
  if (!parsed.ok) {
    const finding = structIssueFinding(parsed.kind, parsed.error, location, required);
    return {
      declared: false,
      hero: emptyHero,
      previous: emptyPrevious,
      findings: [finding],
      file: resolved.file,
      stages: [],
      readError: parsed.kind === 'read',
      yamlError: parsed.kind === 'yaml',
      ambiguousOutline: Boolean(resolved.ambiguousOutline),
      outlineCandidates: resolved.candidates || [resolved.file],
    };
  }
  const hero = parseHeroJourney(parsed.fm);
  const outlineRoot = outlineDirOf(projectRoot);
  const scanRoot = outlineRoot && isWithin(outlineRoot, resolved.file) ? outlineRoot : path.dirname(resolved.file);
  const stages = scanHeroStagesCached(scanRoot, deps);
  const effectiveChapter = chapter !== undefined && chapter !== null && chapter !== ''
    ? chapter
    : chapterNumberFromName(path.basename(resolved.file));
  const previous = previousHeroStage(stages, effectiveChapter, hero.track);
  const findings = validateHeroJourney({ hero, location, required, previous, maxStageJump });
  return {
    declared: hero.declared,
    hero,
    previous,
    findings,
    file: resolved.file,
    stages,
    ambiguousOutline: Boolean(resolved.ambiguousOutline),
    outlineCandidates: resolved.candidates || [resolved.file],
  };
}

/**
 * 全书结构体检（只读）：覆盖度、缺哪些阶段、逐章阶段卡问题。
 * `chapters` 只放合法阶段卡项（长度恒等于 `declared` 数字）；
 * 非法声明 / 读失败 / YAML 错误的明细放 `invalidItems`，数量放 `invalidDeclared`。
 */
export function inspectStructure({ projectRoot, outlineDir, required = false, maxStageJump = 4, fsDeps } = {}) {
  const deps = { ...FS_DEPS, ...(fsDeps || {}) };
  const dir = outlineDir || outlineDirOf(projectRoot);
  const exists = Boolean(dir && fs.existsSync(dir));
  const files = exists ? listOutlineFiles(dir, deps) : [];

  const validItems = [];
  const undeclared = [];
  const invalidItems = [];
  const findings = [];

  for (const p of files) {
    const absFile = path.resolve(p);
    const relFile = path.relative(path.resolve(dir), absFile).split(path.sep).join('/');
    const base = path.basename(absFile);
    const chapter = chapterNumberFromName(base);
    const location = relLocation(projectRoot, absFile);
    const parsed = readOutlineParsed(absFile, deps);
    if (!parsed.ok) {
      const itemFinding = structIssueFinding(parsed.kind, parsed.error, location, required);
      invalidItems.push({
        file: base, relFile, path: absFile, chapter,
        reason: parsed.kind === 'yaml' ? 'yaml-error' : 'read-error',
        findings: [itemFinding],
      });
      findings.push(itemFinding);
      continue;
    }
    const hero = parseHeroJourney(parsed.fm);
    if (hero.declared && !hero.stage) {
      const itemFindings = validateHeroJourney({ hero, location, required, previous: null, maxStageJump });
      invalidItems.push({
        file: base, relFile, path: absFile, chapter, reason: 'invalid-stage', hero, findings: itemFindings,
      });
      findings.push(...itemFindings);
      continue;
    }
    if (!hero.declared) {
      undeclared.push({ file: base, relFile, chapter, path: absFile });
      if (required) {
        findings.push({
          ruleId: 'INK-HERO-001', gate: 'blocking', category: 'structure',
          location,
          evidence: '细纲 front matter 缺少 hero_journey.stage / hero_stage',
          issue: `细纲 ${relFile}（第 ${chapter ?? '?'} 章）未声明英雄之旅阶段`,
          fix: '补 `hero_journey: {stage, function, turn}` 阶段卡；阶段名见 references/hero-journey.md',
        });
      }
      continue;
    }
    validItems.push({
      chapter, order: hero.order, stage: hero.stage, label: hero.label,
      track: hero.track || 'main', regression: hero.regression,
      file: base, relFile, path: absFile, hero,
    });
  }

  validItems.sort((a, b) => (a.chapter ?? 1e9) - (b.chapter ?? 1e9) || (a.relFile < b.relFile ? -1 : a.relFile > b.relFile ? 1 : 0));
  undeclared.sort((a, b) => (a.chapter ?? 1e9) - (b.chapter ?? 1e9) || (a.relFile < b.relFile ? -1 : 1));

  const chapters = validItems.map((item) => {
    const previous = previousHeroStage(validItems, item.chapter, item.track);
    const itemFindings = validateHeroJourney({
      hero: item.hero,
      location: relLocation(projectRoot, item.path),
      required,
      previous,
      maxStageJump,
    });
    findings.push(...itemFindings);
    return {
      chapter: item.chapter,
      file: item.file,
      relFile: item.relFile,
      stage: item.stage,
      label: item.label,
      order: item.order,
      track: item.track,
      act: item.hero.act,
      actLabel: item.hero.actLabel,
      findings: itemFindings,
    };
  });

  const coverage = heroArcCoverage(validItems.map((v) => ({
    chapter: v.chapter, order: v.order, track: v.track, regression: v.regression,
  })));
  const blocking = findings.filter((f) => f.gate === 'blocking');
  return {
    outlineDir: dir,
    exists,
    total: files.length,
    declared: chapters.length,
    invalidDeclared: invalidItems.length,
    invalidItems,
    chapters,
    undeclared,
    coverage,
    findings,
    ready: blocking.length === 0 && totalUndeclaredOk(undeclared, required),
  };
}

function totalUndeclaredOk(undeclared, required) {
  return required ? (undeclared || []).length === 0 : true;
}

export { HERO_STAGES };
