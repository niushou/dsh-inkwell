/**
 * brainmaxxing 反射/反刍/冥想工作流的墨井改造：
 * 所有产出都是待作者批准的提案或可执行项清单，绝不自动改写用户级偏好或全局 skill。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { readAudit } from '../core/logger.js';
import { writeFileAtomic } from '../core/fs-atomic.js';
import { writeProposal } from './proposal-inbox.js';
import { newRecordId } from './store.js';
import { listVaultNotes } from './vault.js';

const SECRET_RE = /(api[_-]?key|token|secret|password|cookie|authorization|sk-[a-z0-9]{16,})/i;
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_SCAN_FILES = 500;
const MAX_SCAN_DEPTH = 3;
const EVIDENCE_RE = /(必须|不要|偏好|喜欢|习惯|总是|绝不|请以后|以后都)/;

function reflectionDir(root) {
  const dir = path.join(root, '.inkwell', 'work', 'reflections');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function saveReflection(root, kind, payload) {
  const file = path.join(reflectionDir(root), `${kind}-${Date.now()}.json`);
  writeFileAtomic(file, `${JSON.stringify({ kind, at: new Date().toISOString(), ...payload }, null, 2)}\n`, 'utf8');
  return file;
}

/** /inkwell-reflect：把最近审计分流为「应写成脚本/运行时」与「偏好候选」，只产提案。 */
export function reflect(root, { vaultDir: vd = null, limit = 60 } = {}) {
  const decisions = readAudit(root, 'decisions.log').slice(-limit);
  const gates = readAudit(root, 'gates.log').slice(-limit);
  const executable = [];
  const candidates = [];
  for (const e of [...decisions, ...gates]) {
    if (!e || typeof e !== 'object') continue;
    const kind = String(e.kind || '');
    if (kind === 'guard-internal-error' || kind === 'commit-blocked' || kind === 'gate-blocked') {
      executable.push({ kind, reason: e.reason || e.message || '', at: e.at || null, action: '应写成 lint/脚本/运行时修复，不写偏好笔记' });
    }
    if (typeof e.reason === 'string' && EVIDENCE_RE.test(e.reason)) {
      candidates.push({
        assertion: e.reason.replace(/^作者|我|请/g, '').trim().slice(0, 200),
        source: { kind: 'explicit_user', ref: `reflect:${kind}`, confidence: 'medium' },
      });
    }
  }
  const proposals = [];
  for (const c of candidates.slice(0, 5)) {
    const rec = { id: newRecordId(),
      scope: { level: 'global', value: null }, kind: 'interaction', status: 'active',
      valid_from: new Date().toISOString().slice(0, 10), ...c };
    proposals.push(writeProposal(root, { record: rec, roleId: 'inkwell-chief', by: 'reflect' }));
  }
  const file = saveReflection(root, 'reflect', { executable, preferenceCandidates: candidates.length, proposalIds: proposals.map((p) => p.proposalId) });
  void vd;
  return { file, executableCount: executable.length, proposalIds: proposals.map((p) => p.proposalId), autoWritten: false };
}

function readSessionText(file, maxBytes = MAX_SCAN_BYTES) {
  let buf;
  try { buf = fs.readFileSync(file); } catch { return ''; }
  if (buf.length > maxBytes) return '';
  if (/\.zstd?$/i.test(file)) {
    try { return zlib.zstdDecompressSync(buf).toString('utf8'); } catch { return ''; }
  }
  return buf.toString('utf8');
}

function textOfValue(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(textOfValue).filter(Boolean).join('\n');
  if (typeof v === 'object') {
    if (typeof v.text === 'string') return v.text;
    if (typeof v.content === 'string') return v.content;
    if (Array.isArray(v.content)) return textOfValue(v.content);
    if (typeof v.value === 'string') return v.value;
    if (typeof v.message === 'string') return v.message;
  }
  return '';
}

/** 提取一条会话记录里的用户原话：兼容宿主事件格式（user/message + data.content）与旧格式（role:user）。 */
function userTextOfRecord(rec) {
  if (!rec || typeof rec !== 'object') return '';
  let ev = rec;
  if (rec.type === 'event' && rec.event && typeof rec.event === 'object') ev = rec.event;
  const type = String(ev.type || '');
  const data = ev.data && typeof ev.data === 'object' && !Array.isArray(ev.data) ? ev.data : ev;
  const src = data.source ?? ev.source;
  if (src) {
    const label = typeof src === 'string' ? src : (src.kind || src.type || src.name || src.origin || '');
    if (/inject|system|context|tool|subagent|middleware|hook/i.test(String(label))) return '';
  }
  if (type === 'user/message') return textOfValue(data.content ?? data.text);
  if (type === 'message' && data.role === 'user') return textOfValue(data.content ?? data.text);
  if (ev.role === 'user') return textOfValue(ev.content ?? ev.text ?? data.content);
  return '';
}

/** 递归列出会话日志文件（深度 ≤ 3、总数 ≤ 500、后缀 .jsonl/.zst/.zstd，按 realpath 去重）。 */
function listSessionFiles(roots, { maxDepth = MAX_SCAN_DEPTH, maxFiles = MAX_SCAN_FILES } = {}) {
  const out = [];
  const seen = new Set();
  const walk = (dir, depth) => {
    if (out.length >= maxFiles || depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= maxFiles) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full, depth + 1); continue; }
      if (!e.isFile() || !/\.jsonl(?:\.zst|\.zstd)?$/i.test(e.name)) continue;
      let real = full;
      try { real = fs.realpathSync(full); } catch { /* 保留词法路径 */ }
      if (seen.has(real)) continue;
      seen.add(real);
      out.push(full);
    }
  };
  for (const r of roots) walk(r, 0);
  return out;
}

/** /inkwell-ruminate：递归读取授权会话日志（含宿主 .jsonl.zstd 归档），按频率筛选用户原话，只产待批准提案。 */
export function ruminate(root, { dshHome, limit = 20, maxBytes = MAX_SCAN_BYTES } = {}) {
  const home = dshHome || process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh');
  const sessionRoot = home ? path.join(home, 'sessions') : '';
  const roots = sessionRoot ? [sessionRoot].filter((p) => fs.existsSync(p)) : [];
  const files = listSessionFiles(roots);
  const quotes = new Map();
  let scannedFiles = 0;
  let skippedFiles = 0;
  for (const file of files) {
    const name = path.basename(file);
    let size = 0;
    try { size = fs.statSync(file).size; } catch { skippedFiles += 1; continue; }
    if (size > maxBytes) { skippedFiles += 1; continue; }
    scannedFiles += 1;
    const text = readSessionText(file, maxBytes);
    if (!text) continue;
    for (const line of text.split(/\r?\n/)) {
      if (line.length > 4000 || SECRET_RE.test(line)) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const raw = userTextOfRecord(rec);
      if (!raw) continue;
      const clean = String(raw).replace(SECRET_RE, '[已过滤]').trim();
      if (clean.length < 8 || clean.length > 400 || !EVIDENCE_RE.test(clean)) continue;
      const key = clean.slice(0, 120);
      const hit = quotes.get(key) || { quote: clean, count: 0, files: new Set() };
      hit.count += 1;
      hit.files.add(name);
      quotes.set(key, hit);
    }
  }
  const ranked = [...quotes.values()].sort((a, b) => b.count - a.count || b.quote.length - a.quote.length).slice(0, limit);
  const proposals = [];
  for (const q of ranked) {
    const rec = {
      id: newRecordId(),
      scope: { level: 'global', value: null }, kind: 'interaction', status: 'active',
      valid_from: new Date().toISOString().slice(0, 10),
      assertion: q.quote.slice(0, 200),
      source: { kind: 'explicit_user', ref: `ruminate:${[...q.files].join(',')}`, confidence: q.count >= 2 ? 'high' : 'low' },
    };
    proposals.push(writeProposal(root, { record: rec, roleId: 'inkwell-chief', by: 'ruminate' }));
  }
  const file = saveReflection(root, 'ruminate', { scannedFiles, skippedFiles, quotes: ranked.map((q) => ({ quote: q.quote, count: q.count })), proposalIds: proposals.map((p) => p.proposalId) });
  return { file, scannedFiles, skippedFiles, quoteCount: ranked.length, proposalIds: proposals.map((p) => p.proposalId), autoWritten: false };
}

/**
 * /inkwell-meditate：本地确定性规则审计偏好 Vault（重复标题/缺证据/断链），可执行项 <3 早退。
 * 纯本地规则，不调用 subagent、不写偏好 Vault，仅返回 findings 与反思档案供作者裁决。
 */
export function meditate(root, { vaultDir: vd }) {
  const notes = listVaultNotes(vd);
  const active = notes.filter((n) => n.status === 'active');
  const byTitle = new Map();
  const findings = [];
  for (const n of active) {
    if (byTitle.has(n.title)) findings.push({ kind: 'duplicate-title', ids: [byTitle.get(n.title), n.id] });
    else byTitle.set(n.title, n.id);
    const ev = n.frontMatter.evidence;
    const hasEvidence = Array.isArray(ev) ? ev.length > 0 : (typeof ev === 'string' ? ev.trim().length > 0 : false);
    if (!hasEvidence) {
      findings.push({ kind: 'missing-evidence', id: n.id });
    }
    for (const link of n.links) if (!active.some((m) => m.id === link)) findings.push({ kind: 'broken-link', id: n.id, link });
  }
  const actionable = findings.filter((f) => f.kind !== 'broken-link');
  const earlyExit = actionable.length < 3;
  const file = saveReflection(root, 'meditate', { notes: active.length, findings, earlyExit, globalSkillModified: false });
  return { file, notes: active.length, findings, actionableCount: actionable.length, earlyExit, globalSkillModified: false };
}
