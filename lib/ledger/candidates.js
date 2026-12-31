/**
 * 待裁决候选区与两阶段晋升：review 草稿写入 `.inkwell/candidates/chapter-XX/<sha>.md|.json`（不动 `chapters/`、保留 staging）；
 * 作者放行后 `promoteCandidate` 复核 sha、重跑 forCommit 门禁与 ack，锁内把旧生效稿原字节快照到
 * `.inkwell/versions/chapter-XX/<seq>-<sha12>.md`（独占创建、永不覆盖），再原子替换 `chapters/chapter-XX.md` 并归档 staging。
 */
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from '../core/paths.js';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { withFileLock, writeFileAtomic } from '../core/fs-atomic.js';
import { isInside, assertRealInside, resolveRealPath, toPosix } from '../core/fs-safe.js';
import { sha256Hex } from '../core/ack-store.js';
import { loadConfig } from '../core/config.js';
import { gatesLogger } from '../core/logger.js';
import { buildGateInput } from '../gates/gate-input.js';
import { evaluate, applyAck, loadAcks } from '../gates/chain.js';
import { readState } from './delta.js';

const CANDIDATE_ID_RE = /^[0-9a-f]{8,64}$/i;
const errMsg = (err) => (err && err.message ? err.message : String(err));
const isUnacked = (f) => !f.acked && (f.gate === 'blocking' || f.gate === 'review_required');
const pad2 = (n) => String(n).padStart(2, '0');
const chapterBaseName = (chapter) => `chapter-${pad2(chapter)}`;

function makeDuplicateFinding(target) {
  return {
    severity: 'S1', category: 'consistency', location: target, evidence: '', gate: 'blocking', ruleId: 'INK-DUP-001',
    issue: '本章已存在内容完全相同的版本，判定为真重复。', fix: '若是合法修订请改用 revision 模式；若确为重复请显式放行。',
  };
}

function listManifestFiles(projectRoot) {
  const rootDir = inkwellPaths(projectRoot).candidates;
  if (!fs.existsSync(rootDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^chapter-\d+$/.test(entry.name)) continue;
    const sub = path.join(rootDir, entry.name);
    for (const f of fs.readdirSync(sub, { withFileTypes: true })) {
      if (f.isFile() && f.name.endsWith('.json') && !f.name.startsWith('.')) out.push(path.join(sub, f.name));
    }
  }
  return out.sort();
}

function assertSafeCandidateId(candidateId) {
  const id = String(candidateId || '').trim();
  const bad = !id || id.includes('/') || id.includes('\\') || id.includes('..') || /[\x00-\x1f]/.test(id);
  if (bad) throw new InkwellError(ErrorCodes.PATH_ESCAPE, `非法 candidateId：${String(candidateId)}`, { candidateId });
  return id;
}

function readManifestFile(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

/** 原子保存候选稿及其清单（内容寻址，不覆盖已晋升记录的状态）。 */
export function saveCandidate(input = {}) {
  const root = path.resolve(String(input.projectRoot || ''));
  const chapter = Number(input.chapter);
  if (!Number.isInteger(chapter) || chapter < 1) throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `候选稿章号必须是正整数：${input.chapter}`);
  const srcFile = path.resolve(root, String(input.filePath || input.stagingPath || ''));
  if (!fs.existsSync(srcFile) || !fs.statSync(srcFile).isFile()) throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `候选草稿文件不存在：${srcFile}`);
  const bytes = fs.readFileSync(srcFile);
  const sha = sha256Hex(bytes);
  const dir = path.join(inkwellPaths(root).candidates, chapterBaseName(chapter));
  fs.mkdirSync(dir, { recursive: true });
  const candidatePath = path.join(dir, `${sha}.md`);
  const manifestPath = path.join(dir, `${sha}.json`);
  writeFileAtomic(candidatePath, bytes);
  const now = new Date().toISOString();
  const prev = fs.existsSync(manifestPath) ? readManifestFile(manifestPath) : null;
  const stagingAbs = input.stagingPath ? path.resolve(root, String(input.stagingPath)) : null;
  const manifest = {
    schema_version: 1, candidateId: `cand-${pad2(chapter)}-${sha.slice(0, 12)}`, chapter,
    mode: input.mode === 'revision' || input.mode === 'append' ? input.mode : (prev && prev.mode === 'revision' ? 'revision' : 'append'),
    status: input.status || (prev && prev.status === 'promoted' ? 'promoted' : 'awaiting_author'),
    candidateSha256: sha, contentSha256: sha,
    gateContentSha256: input.gateContentSha256 || (prev && prev.gateContentSha256) || sha,
    candidatePath, file: candidatePath,
    sourceStagingPath: stagingAbs || (prev ? prev.sourceStagingPath : srcFile),
    stagingPath: stagingAbs || (prev ? prev.sourceStagingPath : srcFile),
    verdict: input.verdict || (prev && prev.verdict) || 'review',
    findings: Array.isArray(input.findings) ? input.findings : (prev ? prev.findings : []),
    externalFindings: Array.isArray(input.externalFindings) ? input.externalFindings : (prev && Array.isArray(prev.externalFindings) ? prev.externalFindings : []),
    runId: input.runId || (prev && prev.runId) || null, inputSummary: input.inputSummary !== undefined ? input.inputSummary : (prev ? prev.inputSummary : null),
    reason: input.reason || (prev && prev.reason) || '存在待作者裁决项，草稿已进入候选区，未写入正文目录',
    createdAt: prev && prev.createdAt ? prev.createdAt : now, updatedAt: now,
  };
  writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

/** 按 candidateId、完整 sha256 或唯一 sha 前缀加载候选清单；不存在返回 null。 */
export function loadCandidate(projectRoot, candidateId) {
  const root = path.resolve(String(projectRoot || ''));
  const id = assertSafeCandidateId(candidateId);
  const lower = id.toLowerCase();
  const exact = [];
  const prefix = [];
  for (const file of listManifestFiles(root)) {
    const m = readManifestFile(file);
    if (!m) continue;
    const sha = String(m.candidateSha256 || '').toLowerCase();
    if (m.candidateId === id || sha === lower) exact.push(m);
    else if (CANDIDATE_ID_RE.test(id) && sha.startsWith(lower)) prefix.push(m);
  }
  const pool = exact.length > 0 ? exact : prefix;
  if (pool.length === 0) return null;
  if (pool.length > 1) throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `candidateId 前缀不唯一（匹配 ${pool.length} 个候选）：${id}`, { candidateId: id });
  const hit = pool[0];
  const manifestFile = path.join(path.dirname(hit.candidatePath), `${hit.candidateSha256}.json`);
  return (fs.existsSync(manifestFile) && readManifestFile(manifestFile)) || hit;
}

/** 列出候选清单（可按 chapter / status 过滤，按创建时间倒序）。 */
export function listCandidates(projectRoot, options = {}) {
  const root = path.resolve(String(projectRoot || ''));
  const out = [];
  for (const file of listManifestFiles(root)) {
    const m = readManifestFile(file);
    if (!m) continue;
    if (options.chapter !== undefined && Number(m.chapter) !== Number(options.chapter)) continue;
    if (options.status !== undefined && m.status !== options.status) continue;
    out.push(m);
  }
  return out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export function promotedRegistryFile(root) {
  return path.join(inkwellPaths(root).work, 'promoted-chapters.json');
}

/** 候选清单 JSON 与候选正文同目录、同 SHA 命名。 */
export function candidateManifestFile(manifest) {
  if (!manifest || typeof manifest.candidatePath !== 'string' || typeof manifest.candidateSha256 !== 'string') return null;
  return path.join(path.dirname(manifest.candidatePath), `${manifest.candidateSha256}.json`);
}

/** 读取某章最近一次经落盘闸晋升/账本提交核定的生效稿 SHA256（无记录返回 null）。 */
export function getPromotedRecord(projectRoot, chapter) {
  const file = promotedRegistryFile(projectRoot);
  if (!fs.existsSync(file)) return null;
  const data = readManifestFile(file);
  const rec = data && data.chapters ? data.chapters[String(Number(chapter))] : null;
  return rec && typeof rec.sha256 === 'string' ? rec : null;
}

/** 记录某章已核定生效稿 SHA256（供 commit 防“审的是 A 稿、提交时偷换 B 稿”）。 */
export function setPromotedRecord(projectRoot, chapter, sha256, extra = {}) {
  const file = promotedRegistryFile(projectRoot);
  let data = { schema_version: 1, chapters: {} };
  const prev = fs.existsSync(file) ? readManifestFile(file) : null;
  if (prev && prev.chapters && typeof prev.chapters === 'object') data = prev;
  if (!data.chapters) data.chapters = {};
  data.chapters[String(Number(chapter))] = { sha256, updatedAt: new Date().toISOString(), ...extra };
  writeFileAtomic(file, JSON.stringify(data, null, 2), 'utf8');
}

/** 记录候选已完成账本提交，供重复提交幂等返回；不改变候选晋升阶段字段。 */
export function markCandidateCommitted(projectRoot, candidateId, info = {}) {
  const root = path.resolve(String(projectRoot || ''));
  const revision = Number(info.revision);
  if (!Number.isInteger(revision) || revision < 1) throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `已提交候选的 revision 非法：${info.revision}`);
  const manifest = loadCandidate(root, candidateId);
  if (!manifest) throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `候选稿不存在，无法记录提交状态：${candidateId}`);
  const file = candidateManifestFile(manifest);
  if (!file) throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, `候选清单路径无法定位：${candidateId}`);
  const next = {
    ...manifest, committed: true, committedAt: new Date().toISOString(),
    committedRevision: revision, commitRunId: info.runId || manifest.commitRunId || null,
  };
  writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

function writeExclusiveBuffer(file, buffer) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'wx');
    fs.writeFileSync(fd, buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (!err || err.code !== 'EEXIST') { try { fs.unlinkSync(file); } catch { /* ignore */ } }
    throw err;
  }
}

/** 覆盖任意真相源文件前，把旧字节写入 .inkwell/versions/<相对目录>/<文件名>/<seq>-<sha12>.md。 */
export function snapshotBeforeOverwrite(root, targetAbs) {
  if (!fs.existsSync(targetAbs)) return null;
  const parsed = path.posix.parse(toPosix(path.relative(path.resolve(root), targetAbs)));
  const versionsDir = path.join(inkwellPaths(root).versions, parsed.dir, parsed.name);
  return nextSnapshotPath(versionsDir, fs.readFileSync(targetAbs)).file;
}

function nextSnapshotPath(versionsDir, oldBytes) {
  fs.mkdirSync(versionsDir, { recursive: true });
  const sha = sha256Hex(oldBytes);
  let maxSeq = 0;
  for (const name of fs.readdirSync(versionsDir)) {
    const m = /^(\d+)-[0-9a-f]{12}\.md$/.exec(name);
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
  }
  for (let seq = maxSeq + 1; seq <= maxSeq + 10000; seq += 1) {
    const file = path.join(versionsDir, `${seq}-${sha.slice(0, 12)}.md`);
    try {
      writeExclusiveBuffer(file, oldBytes);
      return { file, seq, sha256: sha };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
    }
  }
  throw new InkwellError(ErrorCodes.PATH_DENIED, '旧版本快照序号耗尽，已中止覆盖（fail-closed）');
}

function moveToSubmitted(root, sourceAbs, chapter, sha, tag = '') {
  if (!sourceAbs) return null;
  const paths = inkwellPaths(root);
  const abs = path.resolve(root, String(sourceAbs));
  if (!isInside(abs, paths.staging) && !isInside(abs, paths.candidates)) return null;
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink()) return null;
  } catch { return null; }
  const real = resolveRealPath(abs);
  const stagingReal = resolveRealPath(paths.staging);
  const candReal = fs.existsSync(paths.candidates) ? resolveRealPath(paths.candidates) : paths.candidates;
  if (!isInside(real, stagingReal) && !isInside(real, candReal)) return null;

  const archiveDir = path.join(root, '.inkwell', 'submitted');
  fs.mkdirSync(archiveDir, { recursive: true });
  const base = `${chapterBaseName(chapter)}-${sha.slice(0, 8)}-${Date.now()}${tag ? `-${tag}` : ''}`;
  let n = 1;
  let dest = path.join(archiveDir, `${base}.md`);
  while (fs.existsSync(dest)) { n += 1; dest = path.join(archiveDir, `${base}-${n}.md`); }
  try {
    fs.renameSync(abs, dest);
  } catch (err) {
    if (!err || err.code !== 'EXDEV') throw err;
    writeFileAtomic(dest, fs.readFileSync(abs));
    fs.unlinkSync(abs);
  }
  return dest;
}

/**
 * 锁内不可变快照 + 原子替换唯一生效稿 + staging 归档（同步临界区，供 submitChapter 与 promoteCandidate 共用）。
 * 调用前必须已通过完整门禁。
 */
export function promoteStagingFile(opts = {}) {
  const root = path.resolve(String(opts.root || opts.projectRoot || ''));
  const chapter = Number(opts.chapter);
  const mode = opts.mode === 'revision' ? 'revision' : 'append';
  const config = opts.config || {};
  const sourcePath = path.resolve(root, String(opts.sourcePath || ''));
  const paths = inkwellPaths(root);
  const lockTarget = path.join(paths.work, 'locks', chapterBaseName(chapter));

  return withFileLock(lockTarget, () => {
    const sourceBytes = fs.readFileSync(sourcePath);
    const sha = sha256Hex(sourceBytes);
    if (opts.candidateSha256 && opts.candidateSha256 !== sha) {
      throw new InkwellError(ErrorCodes.GATE_BLOCKED, '草稿内容在门禁通过后发生变化，已拒绝落盘', { expected: opts.candidateSha256, actual: sha });
    }
    const proseDir = path.join(root, config.proseDir || 'chapters');
    fs.mkdirSync(proseDir, { recursive: true });
    const target = path.join(proseDir, `${chapterBaseName(chapter)}.md`);

    let snapshot = null;
    if (fs.existsSync(target)) {
      const existingBytes = fs.readFileSync(target);
      if (existingBytes.equals(sourceBytes)) {
        return {
          ok: false, status: 'rejected', verdict: 'block', duplicate: true, reason: '与已有版本完全相同（真重复）',
          findings: [...(opts.gateFindings || []), makeDuplicateFinding(target)],
        };
      }
      if (mode !== 'revision') {
        return {
          ok: false, status: 'rejected', verdict: 'block', nonRevisionOverwrite: true,
          reason: '正文已有版本，且本次不是修订模式。旧版本永不覆盖。', findings: opts.gateFindings || [],
        };
      }
      snapshot = nextSnapshotPath(path.join(paths.versions, chapterBaseName(chapter)), existingBytes);
    }

    writeFileAtomic(target, sourceBytes);
    try {
      setPromotedRecord(root, chapter, sha, { source: opts.sourceLabel || 'submit', target });
    } catch { /* 哈希加速表失败不阻断已原子落盘的正文 */ }

    const archivedTo = moveToSubmitted(root, opts.archivePath !== undefined ? opts.archivePath : sourcePath, chapter, sha);
    gatesLogger(root).write({
      kind: 'submit', chapter, file: path.basename(target), verdict: opts.verdict || 'pass', mode,
      findings: Array.isArray(opts.gateFindings) ? opts.gateFindings.length : 0,
      source: opts.sourceLabel || 'submit', snapshot: snapshot ? snapshot.file : null, archivedTo,
    });
    return { ok: true, status: 'submitted', verdict: opts.verdict || 'pass', target, snapshot, archivedTo };
  });
}

/**
 * 作者放行后晋升候选稿：复核候选 sha → 重跑 forCommit 门禁与 ack → 锁内快照 + 原子晋升 + staging 归档。
 */
export async function promoteCandidate(opts = {}) {
  const root = path.resolve(String(opts.projectRoot || ''));
  const early = (status, reason) => ({ ok: false, status, verdict: 'block', reason, target: null, candidateId: opts.candidateId || null });
  if (!opts.projectRoot || !fs.existsSync(root)) return early('rejected', `项目根目录不存在：${root}`);
  let manifest;
  try { manifest = loadCandidate(root, opts.candidateId); } catch (err) {
    if (err && err.code === ErrorCodes.PATH_ESCAPE) return early('rejected', err.message);
    throw err;
  }
  if (!manifest) return early('not-found', `候选稿不存在：${opts.candidateId}`);

  const base = { candidateId: manifest.candidateId, candidatePath: manifest.candidatePath, candidateSha256: manifest.candidateSha256, chapter: manifest.chapter };
  const reject = (reason, extra = {}) => ({ ok: false, status: 'rejected', verdict: 'block', reason, target: null, ...base, ...extra });
  if (manifest.status === 'promoted') {
    return {
      ok: false, status: 'already-promoted', verdict: 'pass', target: manifest.target || null, ...base,
      reason: '该候选稿已晋升过，不会重复覆盖生效稿',
    };
  }

  const paths = inkwellPaths(root);
  let candReal;
  try {
    candReal = assertRealInside(root, manifest.candidatePath, { allowNonExistent: false });
    if (!isInside(candReal, resolveRealPath(paths.candidates))) throw new InkwellError(ErrorCodes.PATH_ESCAPE, '候选稿真实路径越出候选目录');
    const st = fs.lstatSync(candReal);
    if (!st.isFile() || st.isSymbolicLink()) throw new InkwellError(ErrorCodes.PATH_ESCAPE, '候选稿不是普通文件（不接受符号链接）');
  } catch (err) { return reject(`候选稿路径校验失败：${errMsg(err)}`); }

  const sha = sha256Hex(fs.readFileSync(candReal));
  if (sha !== manifest.candidateSha256 || (manifest.contentSha256 && sha !== manifest.contentSha256)) {
    return reject('候选稿内容与候选清单 SHA256 不一致（候选文件已被改动），拒绝晋升；请重新提交草稿生成新候选并重新裁决', { candidateSha256: sha });
  }
  if (opts.expectedRevision !== undefined && opts.expectedRevision !== null) {
    const current = readState(root).revision;
    if (Number(opts.expectedRevision) !== current) {
      throw new InkwellError(ErrorCodes.LEDGER_REVISION_CONFLICT, `晋升前账本修订号不一致：期望 ${opts.expectedRevision}，当前 ${current}`, { expected: Number(opts.expectedRevision), current });
    }
  }

  const mode = opts.mode === 'revision' || opts.mode === 'append' ? opts.mode : (manifest.mode === 'revision' ? 'revision' : 'append');
  const config = opts.config || loadConfig(root, {});
  const gateResult = await evaluate(buildGateInput({
    projectRoot: root, chapterPath: manifest.candidatePath, chapter: manifest.chapter, mode, forCommit: true,
    config, storyCli: opts.storyCli !== undefined ? opts.storyCli : null,
  }));
  const inputSummary = gateResult.inputSummary || null;
  if (sha256Hex(fs.readFileSync(candReal)) !== sha) {
    return reject('候选稿在门禁执行期间被修改，哈希变化，拒绝晋升', { findings: gateResult.findings || [], inputSummary });
  }

  let acks = [];
  try { acks = loadAcks(root); } catch (err) {
    return { ok: false, status: 'unavailable', verdict: 'unavailable', target: null, ...base, reason: `放行凭据存储不可用（fail-closed）：${errMsg(err)}` };
  }
  const recheckedExternal = (Array.isArray(manifest.externalFindings) ? manifest.externalFindings : [])
    .map((f) => applyAck({ ...f }, acks, { chapter: manifest.chapter, contentSha256: sha, mode }));
  const externalUnacked = recheckedExternal.filter(isUnacked);

  const mergeByKey = (localList, externalList) => {
    const out = [];
    const idxMap = new Map();
    const keyOf = (f) => `${f.ruleId || ''}\u0000${f.location || ''}\u0000${f.evidence || ''}\u0000${f.issue || ''}`;
    for (const f of [...(localList || []), ...(externalList || [])]) {
      const k = keyOf(f);
      if (!idxMap.has(k)) { idxMap.set(k, out.length); out.push({ ...f }); continue; }
      const prev = out[idxMap.get(k)];
      if (!prev.acked && f.acked) out[idxMap.get(k)] = { ...f, gate: prev.gate === 'advisory' && f.gate !== 'advisory' ? f.gate : prev.gate };
    }
    return out;
  };

  const stillUnacked = (gateResult.findings || []).some(isUnacked);
  const unavailable = Boolean(gateResult.localFailure) || gateResult.verdict === 'unavailable';
  const promotable = !unavailable && gateResult.verdict === 'pass' && gateResult.canPromote !== false && !stillUnacked && externalUnacked.length === 0;
  const manifestFile = path.join(path.dirname(manifest.candidatePath), `${manifest.candidateSha256}.json`);
  const writeManifest = (patch) => writeFileAtomic(manifestFile, JSON.stringify({ ...manifest, ...patch }, null, 2), 'utf8');

  if (!promotable) {
    let status = unavailable ? 'unavailable' : (gateResult.verdict === 'review' ? 'awaiting_author' : 'rejected');
    if (externalUnacked.length > 0 && status !== 'unavailable') status = 'awaiting_author';
    const combinedFindings = mergeByKey(gateResult.findings, recheckedExternal);
    const lastCheckVerdict = unavailable ? 'unavailable'
      : (stillUnacked || externalUnacked.length > 0
        ? ((gateResult.findings || []).some((f) => !f.acked && f.gate === 'blocking') ? 'block' : 'review')
        : gateResult.verdict);
    writeManifest({
      status: status === 'awaiting_author' ? 'awaiting_author' : manifest.status, lastCheckVerdict,
      externalFindings: recheckedExternal, findings: combinedFindings, updatedAt: new Date().toISOString(),
    });
    return {
      ok: false, status, verdict: lastCheckVerdict === 'pass' ? gateResult.verdict : lastCheckVerdict,
      unavailableSteps: gateResult.unavailableSteps || [], findings: combinedFindings, inputSummary, target: null, ...base,
      reason: status === 'unavailable' ? '晋升前门禁不可用或本地失败（fail-closed），候选稿保留' : '仍有未获作者有效放行的阻断或待裁决项（含外部审校意见），候选稿保留',
    };
  }

  const result = promoteStagingFile({
    root, chapter: manifest.chapter, sourcePath: manifest.candidatePath, archivePath: manifest.sourceStagingPath || manifest.stagingPath,
    mode, config, candidateSha256: sha, gateFindings: gateResult.findings, verdict: 'pass', sourceLabel: 'promoteCandidate',
  });
  if (!result.ok) {
    return {
      ok: false, status: result.status || 'rejected', verdict: result.verdict || 'block', reason: result.reason || '晋升被拒绝',
      findings: result.findings || gateResult.findings, inputSummary, target: null, ...base,
    };
  }

  writeManifest({
    status: 'promoted', promotedAt: new Date().toISOString(), target: result.target,
    snapshotFile: result.snapshot ? result.snapshot.file : null, archivedStagingTo: result.archivedTo || null,
    externalFindings: recheckedExternal, verdict: 'pass', updatedAt: new Date().toISOString(),
  });
  return {
    ok: true, status: 'submitted', verdict: 'pass', target: result.target, snapshot: result.snapshot, archivedTo: result.archivedTo,
    reason: '候选稿已原子晋升，旧版本进入不可变快照，原 staging 已归档', findings: gateResult.findings, inputSummary, ...base,
  };
}
