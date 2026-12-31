/**
 * 方案提案服务（受保护控制区 `.inkwell/proposals/`）。
 *
 * 模型产出永远是提案：细纲/设定/角色卡/文风表等真相源覆盖先进入提案收件箱，
 * 记录每个目标文件的 expectedBaseSha256 与旧字节快照；作者裁决批准时才在
 * 项目锁内做多文件 CAS 校验、快照与原子替换，任一步失败整体回滚。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ErrorCodes, InkwellError } from './errors.js';
import { withFileLock, writeFileAtomic } from './fs-atomic.js';
import { isInside, assertRealInside, toPosix } from './fs-safe.js';
import { sha256Hex } from './ack-store.js';
import { decisionsLogger } from './logger.js';

export const PROPOSALS_DIR = '.inkwell/proposals';
const ALLOWED_PREFIXES = ['大纲/', '设定/', 'characters/', 'style-sheet.md'];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export function proposalsDir(root) {
  return path.join(path.resolve(String(root || '')), PROPOSALS_DIR);
}
const lockFile = (root) => path.join(proposalsDir(root), '.proposals');

function normalizeId(value) {
  const id = String(value || '').trim();
  if (!ID_RE.test(id) || id.includes('..')) {
    throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, `非法 proposalId：${String(value)}`);
  }
  return id;
}

function readJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

function validateTarget(root, rel) {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.includes('..') || !ALLOWED_PREFIXES.some((p) => clean === p || clean.startsWith(p))) {
    throw new InkwellError(ErrorCodes.PATH_DENIED, `提案目标路径不在允许范围（${ALLOWED_PREFIXES.join('、')}）：${rel}`);
  }
  const abs = path.resolve(root, clean);
  if (!isInside(abs, root) || abs === root) throw new InkwellError(ErrorCodes.PATH_DENIED, `提案目标越出项目根：${rel}`);
  assertRealInside(root, abs, { allowNonExistent: true });
  return { rel: clean, abs };
}

function snapshotBytes(projectRoot, targetAbs) {
  if (!fs.existsSync(targetAbs)) return null;
  const oldBytes = fs.readFileSync(targetAbs);
  const parsed = path.posix.parse(toPosix(path.relative(projectRoot, targetAbs)));
  const dir = path.join(projectRoot, '.inkwell', 'versions', parsed.dir, parsed.name);
  fs.mkdirSync(dir, { recursive: true });
  const sha = sha256Hex(oldBytes);
  let seq = 1;
  for (const name of fs.readdirSync(dir)) {
    const m = /^(\d+)-[0-9a-f]{12}\.md$/.exec(name);
    if (m) seq = Math.max(seq, Number(m[1]) + 1);
  }
  for (let i = seq; i < seq + 10000; i += 1) {
    const file = path.join(dir, `${i}-${sha.slice(0, 12)}.md`);
    try { writeFileAtomic(file, oldBytes); return { file, sha256: sha }; }
    catch (err) { if (!err || err.code !== 'EEXIST') throw err; }
  }
  throw new InkwellError(ErrorCodes.PATH_DENIED, '旧版本快照序号耗尽，已中止覆盖');
}

function proposalHash(payload) {
  return sha256Hex(JSON.stringify({
    title: payload.title || '', reason: payload.reason || '',
    by: payload.by || 'model', roleId: payload.roleId || null,
    targets: payload.targets,
  }));
}

function fileOf(root, id) {
  return path.join(proposalsDir(root), `${normalizeId(id)}.json`);
}

/** 创建方案提案（不修改任何真相源文件）。 */
export function createProposal(root, input = {}) {
  const projectRoot = path.resolve(String(root || ''));
  const rawTargets = Array.isArray(input.targets) ? input.targets : [];
  if (rawTargets.length === 0) throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, '提案至少需要一个目标文件');
  const targets = rawTargets.map((t) => {
    const { rel, abs } = validateTarget(projectRoot, t && (t.path || t.relPath));
    const content = t && (t.content ?? t.body);
    if (typeof content !== 'string' || content.trim() === '') {
      throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, `提案目标 ${rel} 内容不能为空`);
    }
    const base = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
    const expectedBaseSha256 = base === null ? null : sha256Hex(base);
    if (t.expectedBaseSha256 && t.expectedBaseSha256 !== expectedBaseSha256) {
      throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, `提案基线哈希与当前磁盘不一致（${rel}），请先刷新后再修订`);
    }
    return { path: rel, content, expectedBaseSha256, baseContent: base, newSha256: sha256Hex(content) };
  });
  return withFileLock(lockFile(projectRoot), () => {
    fs.mkdirSync(proposalsDir(projectRoot), { recursive: true });
    const proposalId = crypto.randomUUID();
    const payload = {
      kind: 'change-proposal', proposalId, version: 1, status: 'pending',
      title: String(input.title || '方案变更').slice(0, 160),
      reason: String(input.reason || '').slice(0, 2000),
      by: input.by || 'model', roleId: input.roleId || null,
      targets, annotations: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    payload.proposalSha256 = proposalHash(payload);
    writeFileAtomic(fileOf(projectRoot, proposalId), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    return payload;
  });
}

export function listProposals(root, options = {}) {
  const dir = proposalsDir(root);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const p = readJson(path.join(dir, name));
    if (p) out.push(p);
  }
  if (options.status) return out.filter((p) => p.status === options.status).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function getProposal(root, id) {
  const p = readJson(fileOf(root, id));
  if (!p) throw new InkwellError(ErrorCodes.MEMORY_PROPOSAL_NOT_FOUND, `未找到方案提案：${id}`, { proposalId: id });
  return p;
}

/** 生成逐行差异（不修改文件）。 */
export function diffProposal(root, id) {
  const p = getProposal(root, id);
  return {
    proposalId: p.proposalId, status: p.status, version: p.version,
    files: p.targets.map((t) => {
      const oldLines = String(t.baseContent ?? '').split(/\r?\n/);
      const newLines = String(t.content).split(/\r?\n/);
      const lines = [];
      const max = Math.max(oldLines.length, newLines.length);
      for (let i = 0; i < max; i += 1) {
        if (oldLines[i] !== newLines[i]) {
          if (oldLines[i] !== undefined) lines.push(`- ${oldLines[i]}`);
          if (newLines[i] !== undefined) lines.push(`+ ${newLines[i]}`);
        }
      }
      return { path: t.path, expectedBaseSha256: t.expectedBaseSha256, newSha256: t.newSha256, diff: lines.join('\n') };
    }),
  };
}

/** 作者批注回流并产生新版本（保留原提案历史与 CAS）。 */
export function reviseProposal(root, id, input = {}) {
  const projectRoot = path.resolve(String(root || ''));
  return withFileLock(lockFile(projectRoot), () => {
    const p = getProposal(projectRoot, id);
    if (p.status !== 'pending') throw new InkwellError(ErrorCodes.MEMORY_PROPOSAL_DECIDED, `提案已有裁决（${p.status}），不可修订`);
    if (input.proposalSha256 && input.proposalSha256 !== p.proposalSha256) {
      throw new InkwellError(ErrorCodes.MEMORY_PROPOSAL_DECIDED, '提案内容已被外部改动（proposalSha256 不一致），拒绝修订');
    }
    const note = String(input.annotation || '').trim();
    if (note) p.annotations.push({ at: new Date().toISOString(), by: 'author', text: note.slice(0, 2000) });
    if (Array.isArray(input.targets) && input.targets.length > 0) {
      p.targets = input.targets.map((t) => {
        const { rel, abs } = validateTarget(projectRoot, t && (t.path || t.relPath));
        const content = t && (t.content ?? t.body);
        if (typeof content !== 'string' || content.trim() === '') throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, `修订目标 ${rel} 内容不能为空`);
        const base = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
        return { path: rel, content, expectedBaseSha256: base === null ? null : sha256Hex(base), baseContent: base, newSha256: sha256Hex(content) };
      });
    }
    p.version = Number(p.version || 1) + 1;
    p.updatedAt = new Date().toISOString();
    p.proposalSha256 = proposalHash(p);
    writeFileAtomic(fileOf(projectRoot, p.proposalId), `${JSON.stringify(p, null, 2)}\n`, 'utf8');
    return p;
  });
}

function assertAuthor(input) {
  if ((input.by || 'author') !== 'author') {
    throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, '方案提案只能由作者本人批准或驳回（by 必须是 author）');
  }
}

/** 作者批准：多文件 CAS + 快照 + 原子替换，失败整体回滚。 */
export function applyProposal(root, id, input = {}) {
  const projectRoot = path.resolve(String(root || ''));
  assertAuthor(input);
  return withFileLock(lockFile(projectRoot), () => {
    const p = getProposal(projectRoot, id);
    if (p.status !== 'pending') throw new InkwellError(ErrorCodes.MEMORY_PROPOSAL_DECIDED, `提案已有裁决（${p.status}）`);
    if (input.proposalSha256 && input.proposalSha256 !== p.proposalSha256) {
      throw new InkwellError(ErrorCodes.MEMORY_PROPOSAL_DECIDED, '提案内容在裁决前发生变化（proposalSha256 不一致），拒绝批准');
    }
    const plan = p.targets.map((t) => {
      const { rel, abs } = validateTarget(projectRoot, t.path);
      const current = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
      const currentSha = current === null ? null : sha256Hex(current);
      if (currentSha !== t.expectedBaseSha256) {
        throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID,
          `PROPOSAL_CONFLICT：目标 ${rel} 在提案生成后被外部修改，已拒绝覆盖`,
          { file: rel, expected: t.expectedBaseSha256, actual: currentSha });
      }
      return { rel, abs, before: current };
    });
    const snapshots = [];
    const done = [];
    try {
      for (let i = 0; i < plan.length; i += 1) {
        const item = plan[i];
        const snap = snapshotBytes(projectRoot, item.abs);
        if (snap) snapshots.push({ ...snap, target: item.abs, before: item.before });
        writeFileAtomic(item.abs, p.targets[i].content, 'utf8');
        done.push(item);
      }
    } catch (err) {
      for (const item of done.reverse()) {
        try {
          if (item.before === null) fs.unlinkSync(item.abs);
          else writeFileAtomic(item.abs, item.before);
        } catch { /* 回滚失败由快照兜底 */ }
      }
      throw err;
    }
    p.status = 'approved';
    p.decidedAt = new Date().toISOString();
    p.decisionReason = String(input.reason || '').trim();
    writeFileAtomic(fileOf(projectRoot, p.proposalId), `${JSON.stringify(p, null, 2)}\n`, 'utf8');
    decisionsLogger(projectRoot).write({
      kind: 'change-proposal-decision', proposalId: p.proposalId, decision: 'approve',
      by: 'author', version: p.version, proposalSha256: p.proposalSha256,
      reason: p.decisionReason, files: p.targets.map((t) => t.path), at: p.decidedAt,
    });
    return { proposalId: p.proposalId, status: 'approved', files: p.targets.map((t) => t.path), snapshots };
  });
}

export function rejectProposal(root, id, input = {}) {
  const projectRoot = path.resolve(String(root || ''));
  assertAuthor(input);
  return withFileLock(lockFile(projectRoot), () => {
    const p = getProposal(projectRoot, id);
    if (p.status !== 'pending') throw new InkwellError(ErrorCodes.MEMORY_PROPOSAL_DECIDED, `提案已有裁决（${p.status}）`);
    p.status = 'rejected';
    p.decidedAt = new Date().toISOString();
    p.decisionReason = String(input.reason || '').trim();
    writeFileAtomic(fileOf(projectRoot, p.proposalId), `${JSON.stringify(p, null, 2)}\n`, 'utf8');
    decisionsLogger(projectRoot).write({
      kind: 'change-proposal-decision', proposalId: p.proposalId, decision: 'reject',
      by: 'author', version: p.version, proposalSha256: p.proposalSha256,
      reason: p.decisionReason, at: p.decidedAt,
    });
    return { proposalId: p.proposalId, status: 'rejected' };
  });
}
