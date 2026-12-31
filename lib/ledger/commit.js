/**
 * 提交事务：强制 validateDelta → 项目提交锁 → 锁内 assertRevision + 重跑 forCommit 门禁（忽略外部 skipGate）
 * → 防调包哈希核对 → joinFrontMatter 原子更新 front matter（保留原始 body 字节）→ saveDeltaDraft → bumpState
 * → extractMemory（深拷贝 + validateRecord + 幂等去重）→ reindex/wordcount/派生镜像（失败显式记 warnings/postOpsOk）。
 *
 * 核心事务（正文 front matter、delta、账本 revision）任一步失败都会尽力原子回滚到事务前字节，revision 不推进；
 * 派生索引失败不回滚作者正文，而是在结果与审计中显式报告 postOpsOk:false / warnings。
 */
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from '../core/paths.js';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { gatesLogger } from '../core/logger.js';
import { loadConfig } from '../core/config.js';
import { withFileLockAsync, writeFileAtomic } from '../core/fs-atomic.js';
import { sha256Hex } from '../core/ack-store.js';
import { splitFrontMatter, joinFrontMatter, parseYaml } from '../core/yaml-lite.js';
import { countWords } from '../core/tokens.js';
import { evaluate } from '../gates/chain.js';
import { buildGateInput } from '../gates/gate-input.js';
import { writeOhMirror, diffMirror } from './oh-mirror.js';
import { assertRevision, bumpState, saveDeltaDraft, validateDelta, readState } from './delta.js';
import { listChapters } from './story-project.js';
import { getPromotedRecord, setPromotedRecord } from './candidates.js';
import { listRecords, writeRecord, validateRecord } from '../memory/store.js';
import { applyConflictPolicy } from '../memory/conflict.js';

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, patch) {
  const out = isPlainObject(base) ? structuredClone(base) : {};
  for (const [key, val] of Object.entries(patch || {})) {
    if (val === undefined) continue;
    if (isPlainObject(val) && isPlainObject(out[key])) out[key] = deepMerge(out[key], val);
    else out[key] = structuredClone(val);
  }
  return out;
}

function mergeListObjects(existing, incoming) {
  const list = Array.isArray(existing) ? structuredClone(existing) : [];
  const seen = new Set(list.map((item) => JSON.stringify(item)));
  for (const item of incoming) {
    const cloned = structuredClone(item);
    const key = JSON.stringify(cloned);
    if (!seen.has(key)) {
      seen.add(key);
      list.push(cloned);
    }
  }
  return list;
}

function findEffectiveChapter(root, chapter) {
  const n = Number(chapter);
  return listChapters(root).find((c) => c.fileNumber === n) || null;
}

/**
 * 把 delta 应用到已存在生效稿的 front matter（正文 body 字节原样保留）。
 * 只写已存在的章节文件，不新建正文；原子写并返回 { applied:true, file, sha256 }。
 */
export function applyDeltaToStory(root, delta) {
  const chapterId = `chapter-${String(delta.chapter).padStart(3, '0')}`;
  const hit = findEffectiveChapter(root, delta.chapter);
  if (!hit || !fs.existsSync(hit.file)) {
    return { applied: false, reason: 'chapter-not-found', chapterId };
  }
  const file = hit.file;
  const raw = fs.readFileSync(file, 'utf8');
  const { frontMatter, body } = splitFrontMatter(raw);
  const parsed = frontMatter !== null ? parseYaml(frontMatter) : {};
  const fm = isPlainObject(parsed) ? structuredClone(parsed) : {};
  const d = delta.delta || {};

  if (typeof d.result === 'string' && d.result.trim() !== '') fm.summary = d.result;
  if (delta.chapter_title) fm.title = delta.chapter_title;
  if (Array.isArray(d.character_changes) && d.character_changes.length > 0) {
    fm.character_changes = mergeListObjects(fm.character_changes, d.character_changes);
  }
  if (Array.isArray(d.foreshadow_changes) && d.foreshadow_changes.length > 0) {
    fm.foreshadow_changes = mergeListObjects(fm.foreshadow_changes, d.foreshadow_changes);
  }
  if (Array.isArray(d.timeline_events) && d.timeline_events.length > 0) {
    fm.timeline_events = mergeListObjects(fm.timeline_events, d.timeline_events);
  }
  if (Array.isArray(d.constraints) && d.constraints.length > 0) {
    const existing = Array.isArray(fm.constraints) ? fm.constraints : [];
    fm.constraints = [...new Set([...existing, ...d.constraints])];
  }
  if (Array.isArray(d.next_chapter_commitments) && d.next_chapter_commitments.length > 0) {
    const existing = Array.isArray(fm.next_chapter_commitments) ? fm.next_chapter_commitments : [];
    fm.next_chapter_commitments = [...new Set([...existing, ...d.next_chapter_commitments])];
  }
  if (isPlainObject(delta.context)) {
    fm.context = deepMerge(isPlainObject(fm.context) ? fm.context : {}, delta.context);
  }

  fm['word-count'] = countWords(body);
  const content = joinFrontMatter(fm, body);
  writeFileAtomic(file, content, 'utf8');
  return { applied: true, file, sha256: sha256Hex(content) };
}

/**
 * 在账本提交锁内推进 `continuity/state.md` 的 `current-chapter` 程序指针。
 * 只改 front matter 中的单行数字，正文字节原样保留；取 max(当前值, 本章号)，修订旧章不回退。
 */
export function updateContinuityStatePointer(root, chapter) {
  const file = path.join(root, 'continuity', 'state.md');
  if (!fs.existsSync(file)) return { changed: false, reason: 'continuity-state-missing', file };
  const raw = fs.readFileSync(file, 'utf8');
  const { frontMatter, body } = splitFrontMatter(raw);
  if (frontMatter === null) return { changed: false, reason: 'continuity-state-no-frontmatter', file };
  const parsed = parseYaml(frontMatter);
  if (!isPlainObject(parsed)) return { changed: false, reason: 'continuity-state-invalid', file };
  const current = Number(parsed['current-chapter']);
  const target = Number(chapter);
  const next = Number.isInteger(current) && current > target ? current : target;
  if (String(parsed['current-chapter']) === String(next)) {
    return { changed: false, reason: 'already-current', file, current: next };
  }
  const lines = frontMatter.split(/\r?\n/);
  const idx = lines.findIndex((l) => /^\s*current-chapter\s*:/.test(l));
  if (idx === -1) lines.push(`current-chapter: ${next}`);
  else lines[idx] = `current-chapter: ${next}`;
  const content = `---\n${lines.join('\n')}\n---\n${body}`;
  writeFileAtomic(file, content, 'utf8');
  return { changed: true, file, previous: parsed['current-chapter'], current: next };
}

function writeRecoveryLog(root, info) {
  const dir = path.join(inkwellPaths(root).work, 'recovery');
  const file = path.join(dir, `ledger-recovery-${Date.now()}.json`);
  const text = JSON.stringify({ createdAt: new Date().toISOString(), ...info }, null, 2);
  try {
    writeFileAtomic(file, text, 'utf8');
  } catch {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
  }
  return file;
}

/**
 * 执行提交事务。
 *
 * @param {object} ctx
 * @param {string} ctx.projectRoot
 * @param {object} ctx.delta chapter-delta
 * @param {object} [ctx.storyCli] StoryCli（可不可用）
 * @param {object} [ctx.config]
 * @param {boolean} [ctx.skipGate] 兼容保留参数：外部传入一律忽略并记审计 skipGateIgnored
 */
export async function commit(ctx = {}) {
  const root = path.resolve(String(ctx.projectRoot || ''));
  const delta = ctx.delta;
  const errors = validateDelta(delta);
  if (errors.length > 0) {
    throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `chapter-delta 不合法：${errors.join('；')}`, { errors });
  }

  const paths = inkwellPaths(root);
  const skipGateIgnored = Boolean(ctx.skipGate);

  const preChapter = findEffectiveChapter(root, delta.chapter);
  if (!preChapter || !fs.existsSync(preChapter.file)) {
    const current = readState(root);
    const chapterId = `chapter-${String(delta.chapter).padStart(3, '0')}`;
    gatesLogger(root).write({
      kind: 'commit-aborted',
      chapter: delta.chapter,
      reason: 'chapter-not-found',
      applied: false,
      revision: current.revision,
      skipGateIgnored,
    });
    return {
      ok: false,
      chapter: delta.chapter,
      revision: current.revision,
      applied: { applied: false, reason: 'chapter-not-found', chapterId },
      postOps: [],
      postOpsOk: false,
      warnings: ['chapter-not-found'],
      mirror: null,
      mirrorConsistent: false,
      mirrorDifferences: [],
      memory: { written: [], conflicts: [], skipped: [], duplicates: [] },
      chapters: listChapters(root).length,
      skipGateIgnored,
      inputSummary: null,
      reason: 'chapter-not-found',
    };
  }

  return withFileLockAsync(path.join(paths.ledger, '.commit'), async () => {
    assertRevision(root, delta.expected_state_revision);

    const hit = findEffectiveChapter(root, delta.chapter);
    if (!hit || !fs.existsSync(hit.file)) {
      throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `提交锁内目标生效稿不存在（chapter-not-found）：第 ${delta.chapter} 章`, {
        reason: 'chapter-not-found',
        chapter: delta.chapter,
        skipGateIgnored,
      });
    }
    const chapterPath = hit.file;
    const originalBytes = fs.readFileSync(chapterPath);
    const actualSha = sha256Hex(originalBytes);

    const promoted = getPromotedRecord(root, delta.chapter);
    if (promoted && promoted.sha256 !== actualSha) {
      gatesLogger(root).write({
        kind: 'commit-blocked',
        chapter: delta.chapter,
        reason: 'chapter-hash-mismatch',
        expectedSha256: promoted.sha256,
        actualSha256: actualSha,
        skipGateIgnored,
      });
      throw new InkwellError(
        ErrorCodes.GATE_BLOCKED,
        '目标生效稿内容在通过落盘闸后已变更（哈希与晋升记录不一致），请重新提交落盘闸审核，拒绝“审 A 提 B”',
        {
          chapter: delta.chapter,
          verdict: 'block',
          reason: 'chapter-hash-mismatch',
          expectedSha256: promoted.sha256,
          actualSha256: actualSha,
          inputSummary: null,
          skipGateIgnored,
        },
      );
    }

    const config = ctx.config || loadConfig(root, {});
    const gateInput = buildGateInput({
      projectRoot: root,
      chapterPath,
      chapter: delta.chapter,
      mode: delta.mode || 'append',
      forCommit: true,
      config,
      storyCli: ctx.storyCli !== undefined ? ctx.storyCli : null,
    });
    const verdict = await evaluate(gateInput);
    const inputSummary = verdict.inputSummary || null;

    if (sha256Hex(fs.readFileSync(chapterPath)) !== actualSha) {
      throw new InkwellError(ErrorCodes.GATE_BLOCKED, '账本提交门禁执行期间目标生效稿内容发生变化，已中止（fail-closed）', {
        chapter: delta.chapter,
        verdict: 'block',
        reason: 'chapter-tampered-during-gate',
        inputSummary,
        skipGateIgnored,
      });
    }

    const unacked = (verdict.findings || []).filter((f) => !f.acked && (f.gate === 'blocking' || f.gate === 'review_required'));
    const gatePass = !verdict.localFailure
      && verdict.verdict === 'pass'
      && verdict.canCommit !== false
      && unacked.length === 0;

    if (!gatePass) {
      gatesLogger(root).write({
        kind: 'commit-blocked',
        chapter: delta.chapter,
        findings: verdict.findings.length,
        verdict: verdict.verdict,
        localFailure: Boolean(verdict.localFailure),
        skipGateIgnored,
      });
      throw new InkwellError(
        ErrorCodes.GATE_BLOCKED,
        verdict.localFailure || verdict.verdict === 'unavailable'
          ? '账本提交门禁不可用或本地失败（fail-closed）'
          : '账本提交存在未获作者放行的阻断或待裁决项，禁止跳过门禁提交',
        {
          chapter: delta.chapter,
          verdict: verdict.verdict,
          localFailure: Boolean(verdict.localFailure),
          findings: (verdict.findings || []).filter((f) => f.gate === 'blocking' || f.gate === 'review_required'),
          inputSummary,
          skipGateIgnored,
        },
      );
    }

    const stateFile = path.join(paths.ledgerMirror, 'state.json');
    const deltaDraftFile = path.join(paths.ledgerMirror, 'deltas', `chapter-${String(delta.chapter).padStart(3, '0')}.json`);
    const continuityFile = path.join(root, 'continuity', 'state.md');
    const priorStateBytes = fs.existsSync(stateFile) ? fs.readFileSync(stateFile) : null;
    const priorDeltaBytes = fs.existsSync(deltaDraftFile) ? fs.readFileSync(deltaDraftFile) : null;
    const priorContinuityBytes = fs.existsSync(continuityFile) ? fs.readFileSync(continuityFile) : null;

    let applied;
    let state;
    let continuityPointer;
    try {
      applied = applyDeltaToStory(root, delta);
      if (!applied || applied.applied !== true) {
        throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, 'applyDeltaToStory 未返回 applied:true，中止提交', { applied });
      }
      saveDeltaDraft(root, delta);
      state = bumpState(root, { lastChapter: delta.chapter });
      continuityPointer = updateContinuityStatePointer(root, delta.chapter);
    } catch (err) {
      const rollbackErrors = [];
      try { writeFileAtomic(chapterPath, originalBytes); } catch (e) { rollbackErrors.push(`chapter:${e.message}`); }
      try {
        if (priorDeltaBytes) writeFileAtomic(deltaDraftFile, priorDeltaBytes);
        else if (fs.existsSync(deltaDraftFile)) fs.unlinkSync(deltaDraftFile);
      } catch (e) { rollbackErrors.push(`delta:${e.message}`); }
      try {
        if (priorStateBytes) writeFileAtomic(stateFile, priorStateBytes);
      } catch (e) { rollbackErrors.push(`state:${e.message}`); }
      try {
        if (priorContinuityBytes) writeFileAtomic(continuityFile, priorContinuityBytes);
      } catch (e) { rollbackErrors.push(`continuity:${e.message}`); }

      if (rollbackErrors.length > 0) {
        const recoveryFile = writeRecoveryLog(root, {
          chapter: delta.chapter,
          chapterFile: chapterPath,
          originalChapterBase64: originalBytes.toString('base64'),
          priorStateBase64: priorStateBytes ? priorStateBytes.toString('base64') : null,
          cause: err && err.message ? err.message : String(err),
          rollbackErrors,
        });
        throw new InkwellError(
          ErrorCodes.LEDGER_PROJECT_INVALID,
          `账本核心事务写入失败且自动回滚不完整，已保留恢复日志：${recoveryFile}`,
          { cause: err && err.message ? err.message : String(err), rollbackErrors, recoveryFile },
        );
      }

      throw new InkwellError(
        err && err.code ? err.code : ErrorCodes.LEDGER_PROJECT_INVALID,
        `账本核心事务写入失败，已回滚正文与状态且修订号未推进：${err && err.message ? err.message : String(err)}`,
        { causeCode: err && err.code ? err.code : null, cause: err && err.message ? err.message : String(err), rolledBack: true },
      );
    }

    const warnings = [];
    const postOps = [];
    let postOpsOk = true;
    const cli = ctx.storyCli || null;
    if (cli && cli.available) {
      if (cli.has('reindex')) {
        try { await cli.reindex(root); postOps.push('reindex'); } catch {
          postOps.push('reindex:failed');
          warnings.push('reindex:failed');
          postOpsOk = false;
        }
      }
    }

    let mirrorFile = null;
    let consistency = { ok: false, differences: [] };
    try {
      mirrorFile = writeOhMirror(root);
      consistency = diffMirror(root);
    } catch (err) {
      warnings.push('mirror:failed');
      postOpsOk = false;
      consistency = { ok: false, differences: [{ field: 'mirror', actual: err && err.message ? err.message : String(err) }] };
    }

    let extracted;
    try {
      extracted = extractMemory(root, delta);
    } catch (err) {
      warnings.push('memory-extract:failed');
      postOpsOk = false;
      extracted = { written: [], conflicts: [], skipped: [{ reason: err && err.message ? err.message : String(err) }], duplicates: [] };
    }

    // 所有正文写入结束后才登记最终生效稿 sha，避免登记后被派生写操作改写而过期。
    const finalSha = sha256Hex(fs.readFileSync(chapterPath));
    try {
      setPromotedRecord(root, delta.chapter, finalSha, { source: 'commit', target: chapterPath });
    } catch (err) {
      warnings.push(`promoted-record:failed:${err && err.message ? err.message : String(err)}`);
      postOpsOk = false;
    }

    const record = {
      kind: 'commit',
      chapter: delta.chapter,
      mode: delta.mode || 'append',
      applied: applied.applied,
      postOps,
      postOpsOk,
      warnings,
      mirror: mirrorFile,
      memoryExtracted: extracted.written.length,
      conflicts: extracted.conflicts.length,
      revision: state.revision,
      mirrorConsistent: consistency.ok,
      currentChapter: continuityPointer && continuityPointer.current,
      skipGateIgnored,
    };
    gatesLogger(root).write(record);

    return {
      ok: true,
      chapter: delta.chapter,
      revision: state.revision,
      applied,
      postOps,
      postOpsOk,
      warnings,
      mirror: mirrorFile,
      mirrorConsistent: consistency.ok,
      mirrorDifferences: consistency.differences || [],
      memory: extracted,
      chapters: listChapters(root).length,
      currentChapter: continuityPointer && continuityPointer.current,
      skipGateIgnored,
      inputSummary,
    };
  }, { timeoutMs: 20000 });
}

/**
 * 从已提交的 delta 抽取记忆记录。
 * 深拷贝入参（绝不污染调用方 delta.extract）；要求 source 非空且通过 validateRecord；
 * 原子写盘，并以确定性 id（chapter+group+assertion+source）幂等去重。
 */
export function extractMemory(root, delta) {
  const safeDelta = delta && typeof delta === 'object' ? delta : {};
  const extract = safeDelta.extract && typeof safeDelta.extract === 'object' ? safeDelta.extract : {};
  const groups = [
    ['facts', Array.isArray(extract.facts) ? extract.facts : []],
    ['lessons', Array.isArray(extract.lessons) ? extract.lessons : []],
  ];
  const existing = listRecords(root);
  const written = [];
  const conflicts = [];
  const skipped = [];
  const duplicates = [];
  const today = new Date().toISOString().slice(0, 10);

  for (const [group, records] of groups) {
    for (const rawRecord of records) {
      const record = rawRecord && typeof rawRecord === 'object' ? structuredClone(rawRecord) : null;
      if (!record || !record.source || typeof record.source !== 'object') {
        conflicts.push({ id: record && record.id, reason: 'missing-source' });
        continue;
      }
      record.status = record.status || 'active';
      record.valid_from = record.valid_from || today;
      if (!record.id) {
        const seed = sha256Hex(JSON.stringify({
          chapter: safeDelta.chapter,
          group,
          assertion: record.assertion,
          source: record.source,
        })).slice(0, 12);
        record.id = `mem-${String(record.valid_from).replace(/-/g, '')}-${seed}`;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(record.valid_from))) {
        skipped.push({ id: record.id, errors: ['valid_from 必须是 YYYY-MM-DD'] });
        continue;
      }

      if (existing.some((r) => r.id === record.id)) {
        duplicates.push(record.id);
        continue;
      }

      const validationErrors = validateRecord(record);
      if (validationErrors.length > 0) {
        skipped.push({ id: record.id, errors: validationErrors });
        continue;
      }

      const policy = applyConflictPolicy(existing, record);
      if (policy.conflicts.length > 0) {
        record.status = 'disputed';
        record.conflicts_with = [...new Set([
          ...(Array.isArray(record.conflicts_with) ? record.conflicts_with : []),
          ...policy.conflicts.map((c) => c.with),
        ])];
        conflicts.push({ id: record.id, type: policy.conflicts[0].type, with: policy.conflicts.map((c) => c.with) });
      }

      try {
        writeRecord(root, record);
        written.push(record.id);
        existing.push(structuredClone(record));
      } catch (err) {
        skipped.push({ id: record.id, errors: [err && err.message ? err.message : String(err)] });
      }
    }
  }
  return { written, conflicts, skipped, duplicates };
}
