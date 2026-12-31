/**
 * 正文提交（落盘闸的唯一出口）。
 *
 * 铁律 2：正文只能经作者确认后的 `commitApprovedRun` 事务落到真相源目录；原始 fs 工具写入被 pre-execute 钩子拒绝。
 * 本入口只跑门禁并保存候选：无论 pass 还是 review，草稿都进入 `.inkwell/candidates` 候选区（awaiting_author），
 * 绝不直接写 `chapters/`。唯一晋升入口是作者放行后的 `promoteCandidate` / `commitApprovedRun`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from '../core/paths.js';
import { gatesLogger } from '../core/logger.js';
import { loadConfig } from '../core/config.js';
import { sha256Hex } from '../core/ack-store.js';
import { isInside, assertRealInside, resolveRealPath } from '../core/fs-safe.js';
import { evaluate } from '../gates/chain.js';
import { buildGateInput } from '../gates/gate-input.js';
import { findOutline, chaptersDirOf } from './story-project.js';
import { promoteCandidate, saveCandidate } from './candidates.js';

export { promoteCandidate } from './candidates.js';

export function chapterFileName(chapter) {
  return `chapter-${String(chapter).padStart(2, '0')}.md`;
}

/** 本章申报的角色名（细纲 + 章节目录）。 */
export function charactersOf(root, chapter) {
  const names = new Set();
  const outline = findOutline(root, chapter);
  if (outline) for (const n of [].concat(outline.frontMatter.characters || [])) names.add(String(n));
  const dir = chaptersDirOf(root);
  for (const file of [path.join(dir, chapterFileName(chapter)), path.join(dir, `chapter-${String(chapter).padStart(3, '0')}.md`)]) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
      if (!m) continue;
      const line = /characters:\s*\[([^\]]*)\]/.exec(m[1]);
      if (line) {
        for (const item of line[1].split(',')) {
          const name = item.trim().replace(/^["']|["']$/g, '');
          if (name) names.add(name);
        }
      }
    } catch { /* 坏文件跳过 */ }
  }
  return [...names];
}

function rejectResult(reason, extra = {}) {
  return {
    ok: false,
    status: 'rejected',
    verdict: 'block',
    target: null,
    candidateId: null,
    candidatePath: null,
    candidateSha256: extra.candidateSha256 || null,
    findings: [],
    inputSummary: null,
    ...extra,
    reason,
  };
}

function makeDuplicateFinding(target) {
  return {
    severity: 'S1',
    category: 'consistency',
    location: target,
    evidence: '',
    issue: '本章已存在内容完全相同的版本，判定为真重复。',
    fix: '若是合法修订请改用 revision 模式；若确为重复请显式放行。',
    gate: 'blocking',
    ruleId: 'INK-DUP-001',
  };
}

/**
 * 提交正文。
 *
 * @param {object} ctx
 * @param {string} ctx.projectRoot
 * @param {number} ctx.chapter
 * @param {string} ctx.stagingPath 草稿绝对路径（须在 .inkwell/staging 或 .inkwell/candidates 内的普通文件）
 * @param {'append'|'revision'} [ctx.mode]
 * @param {object} ctx.config
 * @param {object} [ctx.storyCli]
 * @returns {Promise<object>} { ok, status, verdict, target, reason, findings, candidateId, candidatePath, candidateSha256, inputSummary }
 */
export async function submitChapter(ctx = {}) {
  const root = path.resolve(String(ctx.projectRoot || ''));
  if (!ctx.projectRoot || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return rejectResult(`项目根目录无效：${root}`);
  }

  const chapter = Number(ctx.chapter);
  if (!Number.isInteger(chapter) || chapter < 1) {
    return rejectResult(`章号必须是正整数：${ctx.chapter}`);
  }

  const mode = ctx.mode === 'revision' ? 'revision' : 'append';
  const paths = inkwellPaths(root);
  const rawStaging = ctx.stagingPath;
  if (!rawStaging || typeof rawStaging !== 'string') {
    return rejectResult('草稿路径不存在（未提供 stagingPath）');
  }

  const staging = path.resolve(root, rawStaging);
  const lexInStaging = isInside(staging, paths.staging) && staging !== paths.staging;
  const lexInCand = isInside(staging, paths.candidates) && staging !== paths.candidates;
  if (!lexInStaging && !lexInCand) {
    return rejectResult(`草稿路径必须在 .inkwell/staging 或 .inkwell/candidates 之内（拒绝越界路径）：${staging}`);
  }

  if (!fs.existsSync(staging)) {
    return rejectResult(`草稿文件不存在：${staging}`);
  }

  let lstat;
  try {
    lstat = fs.lstatSync(staging);
  } catch (err) {
    return rejectResult(`草稿文件读取失败：${err && err.message ? err.message : String(err)}`);
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return rejectResult(`草稿必须是普通文件（不接受符号链接、junction 或目录）：${staging}`);
  }

  let stagingReal;
  try {
    stagingReal = assertRealInside(root, staging, { allowNonExistent: false });
    const realDirs = [];
    if (fs.existsSync(paths.staging)) realDirs.push(resolveRealPath(paths.staging));
    if (fs.existsSync(paths.candidates)) realDirs.push(resolveRealPath(paths.candidates));
    if (!realDirs.some((dir) => isInside(stagingReal, dir) && stagingReal !== dir)) {
      throw new Error('草稿 realpath 不在 staging 或 candidates 真实目录之内');
    }
  } catch (err) {
    return rejectResult(`草稿路径 realpath 校验拒绝：${err && err.message ? err.message : String(err)}`);
  }

  if (lexInStaging) {
    const nums = (path.basename(stagingReal).match(/\d+/g) || []).map((d) => Number(d));
    if (!nums.includes(chapter)) {
      return rejectResult(`草稿文件名须包含本章章号（如 chapter-${String(chapter).padStart(3, '0')}.md）：${path.basename(stagingReal)}`);
    }
  }

  const incomingBytes = fs.readFileSync(stagingReal);
  const candidateSha256 = sha256Hex(incomingBytes);

  let config;
  try {
    config = ctx.config || loadConfig(root, {});
  } catch (err) {
    return {
      ok: false,
      status: 'unavailable',
      verdict: 'unavailable',
      unavailableSteps: [],
      target: null,
      candidateId: null,
      candidatePath: null,
      candidateSha256,
      findings: [],
      inputSummary: null,
      reason: `配置加载失败（fail-closed）：${err && err.message ? err.message : String(err)}`,
    };
  }

  let result;
  try {
    const input = buildGateInput({
      projectRoot: root,
      chapterPath: staging,
      chapter,
      mode,
      forCommit: true,
      config,
      storyCli: ctx.storyCli !== undefined ? ctx.storyCli : null,
      overrides: ctx.overrides,
    });
    result = await evaluate(input);
  } catch (err) {
    return {
      ok: false,
      status: 'unavailable',
      verdict: 'unavailable',
      unavailableSteps: [],
      target: null,
      candidateId: null,
      candidatePath: null,
      candidateSha256,
      findings: [],
      inputSummary: null,
      reason: `门禁执行异常（fail-closed）：${err && err.message ? err.message : String(err)}`,
    };
  }

  const inputSummary = result.inputSummary || null;
  const base = { candidateSha256, inputSummary, target: null };

  if (result.localFailure || result.verdict === 'unavailable') {
    gatesLogger(root).write({ kind: 'submit-unavailable', chapter, findings: result.findings.length, localFailure: Boolean(result.localFailure) });
    return {
      ok: false,
      status: 'unavailable',
      verdict: 'unavailable',
      unavailableSteps: result.unavailableSteps || [],
      reason: result.localFailure ? '本地核心门禁异常或配置损坏（fail-closed），草稿保留' : '门禁步骤不可用，草稿保留',
      findings: result.findings,
      candidateId: null,
      candidatePath: null,
      ...base,
    };
  }

  if (result.verdict === 'block') {
    gatesLogger(root).write({ kind: 'submit-blocked', chapter, findings: result.findings.length });
    return {
      ok: false,
      status: 'rejected',
      verdict: 'block',
      reason: '落盘被判定链阻断',
      findings: result.findings,
      candidateId: null,
      candidatePath: null,
      ...base,
    };
  }

  const proseDir = path.join(root, config.proseDir || 'chapters');
  const target = path.join(proseDir, chapterFileName(chapter));
  if (fs.existsSync(target)) {
    const existingBytes = fs.readFileSync(target);
    if (existingBytes.equals(incomingBytes)) {
      gatesLogger(root).write({ kind: 'submit-blocked', chapter, reason: 'duplicate' });
      return {
        ok: false,
        status: 'rejected',
        verdict: 'block',
        reason: '与已有版本完全相同（真重复）',
        findings: [...result.findings, makeDuplicateFinding(target)],
        candidateId: null,
        candidatePath: null,
        ...base,
      };
    }
    if (mode !== 'revision') {
      gatesLogger(root).write({ kind: 'submit-blocked', chapter, reason: 'existing-version' });
      return {
        ok: false,
        status: 'rejected',
        verdict: 'block',
        reason: '正文已有版本，且本次不是修订模式。旧版本永不覆盖。',
        findings: result.findings,
        candidateId: null,
        candidatePath: null,
        ...base,
      };
    }
  }

  const unackedDecision = (result.findings || []).filter((f) => !f.acked && (f.gate === 'blocking' || f.gate === 'review_required'));
  const passed = result.verdict === 'pass' && result.canPromote !== false && unackedDecision.length === 0;
  const verdict = passed ? 'pass' : 'review';
  const reason = passed
    ? '门禁已通过，草稿进入候选区，待作者确认提交（未写入正文目录）'
    : '存在待作者裁决项，草稿进入候选区，未写入正文目录';

  const manifest = saveCandidate({
    projectRoot: root,
    chapter,
    filePath: staging,
    stagingPath: staging,
    verdict,
    findings: result.findings,
    inputSummary,
    mode,
    gateContentSha256: result.contentSha256 || candidateSha256,
    reason,
  });
  gatesLogger(root).write({
    kind: 'submit-awaiting-author',
    chapter,
    candidateId: manifest.candidateId,
    candidateSha256,
    verdict,
    findings: result.findings.length,
  });
  return {
    ok: false,
    status: 'awaiting_author',
    verdict,
    candidateId: manifest.candidateId,
    candidatePath: manifest.candidatePath,
    candidateSha256,
    reason,
    findings: result.findings,
    target: null,
    inputSummary,
    ...base,
  };
}
