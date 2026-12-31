/**
 * 统一门禁输入组装（单一事实源）。
 *
 * 五条门禁入口——模型工具 `inkwell_gate_check`、CLI `inkwell gate`、`submitChapter`、`commit`、
 * 编排器 `runPipelineGate`——一律经 `buildGateInput()` 组装 `evaluate()` 的 ctx，禁止各自拼装导致口径漂移。
 *
 * 口径：
 *   - 所有相对路径（chapterPath / outlinePath）一律相对 projectRoot 解析，绝不依赖 process.cwd()；
 *   - chapterPath / 显式 outlinePath 越出 projectRoot（含 junction 逃逸）抛 PATH_ESCAPE；
 *   - 细纲目标字数（frontmatter `target_words` / `字数目标` 或正文 `- **字数目标**：3000`）优先于
 *     `story.md` 的 `target-words`；都没有时返回 `targetWords: []`（判定链将 `word-count` 记为 `skipped`）；
 *   - `listedNames` 合并本章细纲、已存在本章生效稿与候选稿 frontmatter `characters`，避免把候选稿自己申报的角色误判为隐藏实体；
 *   - `candidateNames` 取候选稿申报 cast（为空时回退 `listedNames`），供 `names` 与连续性预检检查候选名单；
 *   - 布尔开关（`strict` / `outlineContractStrict` / `heroJourneyRequired`）显式 `false` 必须能覆盖配置 `true`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../core/config.js';
import { splitFrontMatter, parseYaml } from '../core/yaml-lite.js';
import { isInside, assertRealInside, toPosix } from '../core/fs-safe.js';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { resolveOutlineFile } from './outline-contract.js';
import {
  listCharacters,
  listedCharacters,
  requiredScenes,
  targetWords,
  findOutline,
  effectiveChapterNumberFromName,
} from '../ledger/story-project.js';

function uniqueStrings(list) {
  const out = [];
  const seen = new Set();
  for (const item of list || []) {
    if (item === null || item === undefined) continue;
    const s = String(item).trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function toPositiveIntList(value) {
  if (value === undefined || value === null) return null;
  const arr = Array.isArray(value) ? value : [value];
  return arr.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.round(n));
}

function inferChapterFromPath(absChapterPath) {
  const base = path.basename(absChapterPath);
  const eff = effectiveChapterNumberFromName(base);
  if (eff !== null) return eff;
  const cn = /第\s*0*(\d+)\s*章/.exec(base);
  if (cn) return Number(cn[1]);
  const en = /chapter-0*(\d+)(?:[-_.]|$)/i.exec(base);
  if (en) return Number(en[1]);
  return undefined;
}

function assertPathWithinRoot(root, absTarget, label) {
  if (!isInside(absTarget, root)) {
    throw new InkwellError(ErrorCodes.PATH_ESCAPE, `${label} 越出项目根目录（拒绝按 cwd 或外部路径读取）：${absTarget}`, {
      path: absTarget,
      projectRoot: root,
    });
  }
  try {
    assertRealInside(root, absTarget, { allowNonExistent: true });
  } catch (err) {
    if (err && (err.code === ErrorCodes.PATH_ESCAPE || err.code === ErrorCodes.PATH_DENIED)) throw err;
    throw new InkwellError(ErrorCodes.PATH_ESCAPE, `${label} 路径安全校验失败：${err && err.message ? err.message : String(err)}`, {
      path: absTarget,
      projectRoot: root,
    });
  }
}

/**
 * 本章目标字数：细纲 frontmatter `target_words` / `字数目标` → 细纲正文「字数目标：N」→ `story.md` `target-words`。
 * 取不到返回 `null`。
 */
export function chapterTargetWords(projectRoot, chapter) {
  if (chapter !== undefined && chapter !== null && chapter !== '' && Number.isFinite(Number(chapter))) {
    try {
      const outline = findOutline(projectRoot, chapter);
      if (outline) {
        const fm = outline.frontMatter || {};
        const raw = fm.target_words ?? fm.targetWords ?? fm['字数目标'];
        const n = Number(raw);
        if (Number.isFinite(n) && n > 0) return Math.round(n);
        const body = outline.body || '';
        const m = /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*)?字数目标(?:\*\*)?\s*[：:]\s*(?:约\s*)?(\d+(?:\.\d+)?)/.exec(`\n${body}`);
        if (m) {
          const bn = Number(m[1]);
          if (Number.isFinite(bn) && bn > 0) return Math.round(bn);
        }
      }
    } catch { /* 细纲不可读时回退 story.md */ }
  }
  return targetWords(projectRoot);
}

function readCandidateFrontMatter(absPath) {
  try {
    const raw = fs.readFileSync(absPath, 'utf8');
    const { frontMatter } = splitFrontMatter(raw);
    if (!frontMatter) return {};
    const fm = parseYaml(frontMatter);
    return fm && typeof fm === 'object' && !Array.isArray(fm) ? fm : {};
  } catch {
    return {};
  }
}

/**
 * 组装 `evaluate(ctx)` 的统一输入。
 * @param {object} args
 * @param {string} args.projectRoot
 * @param {string} args.chapterPath 候选正文/生效稿路径（相对 projectRoot 或绝对路径）
 * @param {number} [args.chapter]
 * @param {'append'|'revision'} [args.mode='append']
 * @param {boolean} [args.forCommit=false]
 * @param {object} [args.config] 已加载的配置（会与项目 loadConfig 合并并保留 _fileError）
 * @param {object|null} [args.storyCli]
 * @param {object} [args.overrides] 仅程序内部可传的显式覆盖（模型 args 不得直接透传 stepOverrides）
 * @param {object} [args.stepOverrides] 仅测试/内部故障注入用
 */
export function buildGateInput(args = {}) {
  const root = path.resolve(String(args.projectRoot || ''));
  if (!args.projectRoot || !fs.existsSync(root)) {
    throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `项目根目录不存在：${root}`, { projectRoot: args.projectRoot });
  }
  if (!args.chapterPath || typeof args.chapterPath !== 'string') {
    throw new InkwellError(ErrorCodes.GATE_UNAVAILABLE, 'buildGateInput 必须提供 chapterPath', {});
  }
  const absChapterPath = path.resolve(root, args.chapterPath);
  assertPathWithinRoot(root, absChapterPath, 'chapterPath');

  const baseCfg = loadConfig(root, {});
  const overrides = args.overrides && typeof args.overrides === 'object' ? args.overrides : {};
  const cfg = args.config && typeof args.config === 'object' ? { ...baseCfg, ...args.config } : baseCfg;
  if (baseCfg._fileError && (!args.config || args.config._fileError === undefined)) cfg._fileError = baseCfg._fileError;

  let chapterNum;
  if (args.chapter !== undefined && args.chapter !== null && args.chapter !== '' && Number.isFinite(Number(args.chapter)) && Number(args.chapter) > 0) {
    chapterNum = Math.trunc(Number(args.chapter));
  } else {
    chapterNum = inferChapterFromPath(absChapterPath);
  }

  let explicitOutlineAbs;
  if (overrides.outlinePath !== undefined && overrides.outlinePath !== null && String(overrides.outlinePath) !== '') {
    explicitOutlineAbs = path.resolve(root, String(overrides.outlinePath));
    assertPathWithinRoot(root, explicitOutlineAbs, 'outlinePath');
  }
  const outlineInfo = resolveOutlineFile(root, chapterNum, explicitOutlineAbs);
  const outlineAbs = outlineInfo && outlineInfo.file ? outlineInfo.file : null;

  const candidateFm = readCandidateFrontMatter(absChapterPath);
  const candChars = uniqueStrings([].concat(candidateFm.characters || []));
  const listedNames = overrides.listedNames !== undefined
    ? uniqueStrings(overrides.listedNames)
    : uniqueStrings([
      ...(chapterNum !== undefined ? listedCharacters(root, chapterNum) : []),
      ...candChars,
    ]);
  const baseCand = uniqueStrings([
    ...candChars,
    ...(Array.isArray(overrides.candidateNames) ? overrides.candidateNames : []),
  ]);
  const candidateNames = baseCand.length > 0 ? baseCand : listedNames.slice();
  const allNames = overrides.allNames !== undefined ? uniqueStrings(overrides.allNames) : listCharacters(root);
  const requiredScenesList = overrides.requiredScenes !== undefined
    ? [].concat(overrides.requiredScenes || [])
    : (chapterNum !== undefined ? requiredScenes(root, chapterNum) : []);

  let tw = overrides.targetWords !== undefined ? toPositiveIntList(overrides.targetWords) : null;
  if (tw === null) {
    const v = chapterTargetWords(root, chapterNum);
    tw = v !== null && v > 0 ? [Math.round(v)] : [];
  }

  const storyCli = overrides.storyCli !== undefined ? overrides.storyCli : (args.storyCli !== undefined ? args.storyCli : null);
  const strict = overrides.strict !== undefined ? overrides.strict !== false : cfg.strict !== false;
  const contractStrict = overrides.outlineContractStrict !== undefined
    ? overrides.outlineContractStrict === true
    : cfg.outlineContractStrict === true;
  const heroRequired = overrides.heroJourneyRequired !== undefined
    ? overrides.heroJourneyRequired === true
    : cfg.heroJourneyRequired === true;
  const maxJump = overrides.maxStageJump !== undefined ? overrides.maxStageJump : cfg.heroMaxStageJump;
  const tolerance = overrides.wordCountTolerance !== undefined
    ? overrides.wordCountTolerance
    : (cfg.wordCountTolerance ?? 0.15);

  const ctx = {
    projectRoot: root,
    chapterPath: absChapterPath,
    outlinePath: outlineAbs,
    chapter: chapterNum,
    mode: args.mode === 'revision' ? 'revision' : 'append',
    forCommit: Boolean(args.forCommit),
    strict,
    storyCli,
    requiredScenes: requiredScenesList,
    listedNames,
    allNames,
    candidateNames,
    targetWords: tw,
    wordCountTolerance: tolerance,
    config: cfg,
    outlineContractStrict: contractStrict,
    heroJourneyRequired: heroRequired,
    maxStageJump: maxJump,
    ambiguousOutline: Boolean(outlineInfo && outlineInfo.ambiguousOutline),
    outlineCandidates: outlineInfo && Array.isArray(outlineInfo.candidates) ? outlineInfo.candidates.slice() : (outlineAbs ? [outlineAbs] : []),
  };
  if (args.stepOverrides && typeof args.stepOverrides === 'object') {
    ctx.stepOverrides = args.stepOverrides;
  }
  // 非枚举辅助字段（便于调试与测试核对，不影响 evaluate 契约）
  Object.defineProperty(ctx, 'outlineRelPath', {
    value: outlineAbs && isInside(outlineAbs, root) ? toPosix(path.relative(root, outlineAbs)) : null,
    enumerable: false,
  });
  return ctx;
}
