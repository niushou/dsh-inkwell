/**
 * 记忆提案收件箱（受保护控制区 `.inkwell/memory-inbox/`）。
 *
 * 模型工具只能经 `writeProposal` 写入；raw fs 工具对整目录只读且不可写。
 * 每个提案以 UUID 命名并绑定 `proposalSha256`，作者裁决前需做哈希 CAS，
 * 防止“审的是 A、批的是 B”。历史 `.inkwell/work/<role>/memory-proposals/` 中的
 * pending 提案在读取时一次性迁入本目录并加 `.migrated` 后缀。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sha256Hex } from '../core/ack-store.js';
import { withFileLock, writeFileAtomic } from '../core/fs-atomic.js';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { validateRecord } from './store.js';

export const MEMORY_INBOX_DIR = '.inkwell/memory-inbox';
const LEGACY_DIR = '.inkwell/work';

export function inboxDir(root) {
  return path.join(path.resolve(String(root || '')), '.inkwell', 'memory-inbox');
}

const lockFile = (root) => path.join(inboxDir(root), '.inbox');

function proposalHash(payload) {
  return sha256Hex(JSON.stringify({
    roleId: payload.roleId || null,
    chapter: payload.chapter ?? null,
    by: payload.by || null,
    record: payload.record,
  }));
}

function safeReadJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

/** 校验并写入一条新提案，返回 proposalId / proposalSha256。 */
export function writeProposal(root, input = {}) {
  const record = input.record;
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new InkwellError(ErrorCodes.MEMORY_SCHEMA_INVALID, '记忆提案 record 必须是对象');
  }
  const errors = validateRecord(record);
  if (errors.length > 0) {
    throw new InkwellError(ErrorCodes.MEMORY_SCHEMA_INVALID, `记忆提案不合规：${errors.join('；')}`, { errors });
  }
  const dir = inboxDir(root);
  return withFileLock(lockFile(root), () => {
    fs.mkdirSync(dir, { recursive: true });
    const proposalId = crypto.randomUUID();
    const payload = {
      kind: 'memory-proposal',
      proposalId,
      by: input.by || 'model',
      roleId: input.roleId || 'unknown',
      chapter: Number.isInteger(Number(input.chapter)) && input.chapter !== null && input.chapter !== undefined && input.chapter !== ''
        ? Number(input.chapter) : null,
      record: structuredClone(record),
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    payload.proposalSha256 = proposalHash(payload);
    const proposalFile = path.join(dir, `${proposalId}.json`);
    writeFileAtomic(proposalFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    return { proposalId, proposalFile, proposalSha256: payload.proposalSha256, status: 'pending' };
  });
}

function legacyChapter(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * 把历史待裁决（pending）提案一次性迁入受保护收件箱，避免被旧收集器自动入库。
 * 已裁决（approved/rejected）旧文件跳过并列入报告；chapter 严格校验正整数（null/空不再变成 0）；损坏/缺 record/不合规的旧文件改名 `.invalid` 并在报告中列出，不静默吞掉。
 */
export function migrateLegacyProposalsDetailed(root) {
  const absRoot = path.resolve(String(root || ''));
  const workDir = path.join(absRoot, LEGACY_DIR);
  const report = { migrated: 0, migratedIds: [], invalid: [], skipped: [] };
  if (!fs.existsSync(workDir)) return report;
  return withFileLock(lockFile(root), () => {
    const dir = inboxDir(root);
    let roles;
    try { roles = fs.readdirSync(workDir, { withFileTypes: true }); } catch { return report; }
    for (const entry of roles) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'runs' || entry.name === 'locks') continue;
      const propDir = path.join(workDir, entry.name, 'memory-proposals');
      let names;
      try { names = fs.readdirSync(propDir, { withFileTypes: true }); } catch { continue; }
      for (const f of names) {
        if (!f.isFile() || !f.name.endsWith('.json') || f.name.startsWith('.')) continue;
        const legacyFile = path.join(propDir, f.name);
        const rel = path.relative(absRoot, legacyFile).replace(/\\/g, '/');
        const parsed = safeReadJson(legacyFile);
        if (!parsed) {
          report.invalid.push({ file: rel, reason: 'corrupt-json' });
          try { fs.renameSync(legacyFile, `${legacyFile}.invalid`); } catch { /* 保留原文件 */ }
          continue;
        }
        if (!parsed.record || typeof parsed.record !== 'object' || Array.isArray(parsed.record)) {
          report.invalid.push({ file: rel, reason: 'missing-record' });
          try { fs.renameSync(legacyFile, `${legacyFile}.invalid`); } catch { /* 保留原文件 */ }
          continue;
        }
        const errors = validateRecord(parsed.record);
        if (errors.length > 0) {
          report.invalid.push({ file: rel, reason: `schema-invalid: ${errors.join('; ')}` });
          try { fs.renameSync(legacyFile, `${legacyFile}.invalid`); } catch { /* 保留原文件 */ }
          continue;
        }
        const rawStatus = typeof parsed.status === 'string' && parsed.status.trim() ? parsed.status.trim() : 'pending';
        if (rawStatus !== 'pending') {
          report.skipped.push({ file: rel, reason: `status-${rawStatus}` });
          continue;
        }
        fs.mkdirSync(dir, { recursive: true });
        const payload = {
          kind: 'memory-proposal',
          proposalId: crypto.randomUUID(),
          by: parsed.by || 'model',
          roleId: parsed.roleId || entry.name,
          chapter: legacyChapter(parsed.chapter),
          record: structuredClone(parsed.record),
          status: 'pending',
          createdAt: parsed.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          migratedFrom: rel,
        };
        payload.proposalSha256 = proposalHash(payload);
        writeFileAtomic(path.join(dir, `${payload.proposalId}.json`), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        fs.renameSync(legacyFile, `${legacyFile}.migrated`);
        report.migrated += 1;
        report.migratedIds.push(payload.proposalId);
      }
    }
    return report;
  });
}

/** 兼容接口：返回成功迁移条数。 */
export function migrateLegacyProposals(root) {
  return migrateLegacyProposalsDetailed(root).migrated;
}

/** 读取收件箱中的全部提案文件（含解析失败的条目）。 */
export function inboxProposalFiles(root) {
  const dir = inboxDir(root);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) continue;
    } catch { continue; }
    out.push({ file, name, parsed: safeReadJson(file) });
  }
  out.sort((a, b) => String(a.parsed && a.parsed.createdAt || '').localeCompare(String(b.parsed && b.parsed.createdAt || '')));
  return out;
}

/** 校验提案内容未被外部篡改（CAS 前置）。 */
export function assertProposalIntegrity(item) {
  if (!item || !item.parsed || typeof item.parsed.proposalSha256 !== 'string') {
    throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, '记忆提案缺少 proposalSha256，拒绝裁决');
  }
  const actual = proposalHash(item.parsed);
  if (actual !== item.parsed.proposalSha256) {
    throw new InkwellError(ErrorCodes.MEMORY_PROPOSAL_DECIDED, '记忆提案内容在提交后发生变化（proposalSha256 不一致），拒绝裁决', {
      expected: item.parsed.proposalSha256, actual,
    });
  }
}

/** 在收件箱文件锁内更新提案裁决状态（写状态前再次校验 sha）。 */
export function updateProposalStatus(root, proposalId, patch) {
  return withFileLock(lockFile(root), () => {
    const hit = inboxProposalFiles(root).find((p) => p.parsed && p.parsed.proposalId === proposalId);
    if (!hit) throw new InkwellError(ErrorCodes.MEMORY_PROPOSAL_NOT_FOUND, `未找到记忆提案：${proposalId}`, { proposalId });
    assertProposalIntegrity(hit);
    const next = { ...hit.parsed, ...patch, updatedAt: new Date().toISOString() };
    writeFileAtomic(hit.file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return next;
  });
}
