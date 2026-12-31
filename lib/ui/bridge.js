/**
 * 墨井工作台（浏览器 UI）的 Node 端桥接。
 * 只通过官方 human command 通道（/inkwell-ui）被调用；浏览器永远拿不到 Node fs。
 * 项目根由 invocation 的会话绑定解析（调用方传入），不接受客户端任意 root。
 * 这里只做入参校验 + 调用既有核心函数；写操作不绕过门禁/ack/CAS/审计。
 */
import fs from 'node:fs';
import path from 'node:path';
import { PROFILE_LABELS, loadConfig, readConfigFile, saveConfigPatch, saveProfile } from '../core/config.js';
import { ErrorCodes, InkwellError, isInkwellError } from '../core/errors.js';
import { inkwellPaths } from '../core/paths.js';
import { assertRealInside, isInside, resolveRealPath, toPosix } from '../core/fs-safe.js';
import { isSha256 } from '../core/ack-store.js';
import { readAudit } from '../core/logger.js';
import { runDoctor, formatDoctor } from '../core/doctor.js';
import { resolveSessionRole, optionalService } from '../core/project-context.js';
import {
  ROLE_IDS, ROLE_DUTIES, ROLE_FS_WRITE_SCOPE, ROLE_WRITE_SCOPE, ROLE_READ_SCOPE,
  ROLE_TOOL_ALLOWLIST, ROLE_HOST_TOOLS, CHIEF_DELEGATION_TOOLS, allowedToolNamesForRole, isKnownRole,
} from '../core/role-policy.js';
import { isStoryProject, listChapters, readStoryFile } from '../ledger/story-project.js';
import { listCandidates } from '../ledger/candidates.js';
import { readState, readDeltaDraft } from '../ledger/delta.js';
import { diffMirror, mirrorSummary } from '../ledger/oh-mirror.js';
import { listRuns } from '../orchestrator/pipeline.js';
import { listGenreStyles } from '../orchestrator/contracts.js';
import { listDelegationRuns } from '../orchestrator/delegate.js';
import { buildDepGraph } from '../context/dep-graph.js';
import { packTaskPackage } from '../context/packer.js';
import { inspectStructure, HERO_STAGES } from '../gates/structure-gate.js';
import { evaluate, applyAck, GATE_STEPS, loadAcks } from '../gates/chain.js';
import { buildGateInput } from '../gates/gate-input.js';
import { submitChapter } from '../ledger/submit.js';
import { listRecords } from '../memory/store.js';
import { ROLE_VIEWS, VIEWS, VIEW_KINDS, isVisibleTo } from '../memory/views.js';
import { listMemoryProposals, decideMemoryProposal } from '../memory/proposals.js';
import { readingBook, readReadingChapter } from '../reading/service.js';
import { applyReadingProgress, saveReadingPrefs, markReadingKeys } from '../reading/state.js';

const EDITABLE_CONFIG = Object.freeze({
  strict: { type: 'boolean' },
  outlineContractStrict: { type: 'boolean' },
  heroJourneyRequired: { type: 'boolean' },
  scoutWebEnabled: { type: 'boolean' },
  collaborationMode: { type: 'enum', values: ['ai-draft', 'co-write', 'author-draft'] },
  taskPackBudgetTokens: { type: 'number', min: 500, max: 200000, integer: true },
  maxParallel: { type: 'number', min: 1, max: 8, integer: true },
  ackTtlHours: { type: 'number', min: 1, max: 8760, integer: true },
  heroMaxStageJump: { type: 'number', min: 1, max: 12, integer: true },
  memoryBudgetBytes: { type: 'number', min: 256, max: 1024 * 1024, integer: true },
  activeClueLimit: { type: 'number', min: 0, max: 500, integer: true },
  priorChapterTailChars: { type: 'number', min: 0, max: 20000, integer: true },
  triggerBlockTopK: { type: 'number', min: 0, max: 50, integer: true },
  triggerBlockBytes: { type: 'number', min: 0, max: 65536, integer: true },
  residentBlockBytes: { type: 'number', min: 0, max: 65536, integer: true },
  wordCountTolerance: { type: 'number', min: 0, max: 0.5, integer: false },
  genreStyle: { type: 'string', maxLength: 64 },
  maxRevisionRounds: { type: 'number', min: 1, max: 10, integer: true },
  maxDelegationsPerChapter: { type: 'number', min: 1, max: 50, integer: true },
  maxRunMinutes: { type: 'number', min: 1, max: 120, integer: true },
  maxDelegationPromptBytes: { type: 'number', min: 2048, max: 200000, integer: true },
});

const FILE_LIST_DIRS = Object.freeze([
  '大纲', '设定', 'characters', 'chapters', '正文', 'plot', 'continuity', '参考资料',
  '.inkwell/staging', '.inkwell/candidates',
]);

const badRequest = (message, details = {}) => new InkwellError(ErrorCodes.UI_REQUEST_INVALID, message, details);
const errText = (err) => (err && err.message ? err.message : String(err));

function asObject(value, label = 'payload') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest(`${label} 必须是对象`);
  return value;
}

function requireChapter(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw badRequest(`章号必须是 ≥1 的整数：${String(value)}`);
  return n;
}

function asRelativePath(value, label = 'path') {
  const raw = typeof value === 'string' ? value.trim().replace(/\\/g, '/') : '';
  if (!raw || raw.startsWith('/') || raw.includes('\0') || raw.split('/').some((s) => s === '..')) {
    throw badRequest(`${label} 必须是项目内相对路径`);
  }
  return raw.replace(/^\.\//, '');
}

function resolveInRoot(root, raw, { mustExist = true } = {}) {
  const rel = asRelativePath(raw);
  const abs = path.resolve(root, rel);
  if (!isInside(abs, root)) throw new InkwellError(ErrorCodes.PATH_DENIED, `路径越出当前项目根：${rel}`, { rel });
  try {
    return assertRealInside(resolveRealPath(root), abs, { allowNonExistent: !mustExist });
  } catch (err) {
    if (isInkwellError(err)) throw err;
    throw new InkwellError(ErrorCodes.PATH_DENIED, `路径不安全或越出项目根：${rel}`, { rel, cause: err && err.message });
  }
}

function safeRoleId(invocation, ctx) {
  try {
    const role = resolveSessionRole(invocation, ctx);
    return isKnownRole(role) ? role : null;
  } catch { return null; }
}

function pendingAcksStatus(root) {
  try { loadAcks(root); return { corrupt: false, error: null }; } catch (err) {
    return { corrupt: true, error: errText(err) };
  }
}

function ledgerStatus(root) {
  try { return { ...readState(root), corrupt: false, error: null }; } catch (err) {
    return { revision: null, updatedAt: null, corrupt: true, error: errText(err) };
  }
}

function configSummary(config) {
  return {
    strict: config.strict, collaborationMode: config.collaborationMode, profile: config._profile,
    profileLabel: PROFILE_LABELS[config._profile] || config._profile,
    heroJourneyRequired: config.heroJourneyRequired, outlineContractStrict: config.outlineContractStrict,
    heroMaxStageJump: config.heroMaxStageJump, taskPackBudgetTokens: config.taskPackBudgetTokens,
    maxParallel: config.maxParallel, ackTtlHours: config.ackTtlHours,
  };
}

function configView(root, runtime) {
  const paths = inkwellPaths(root);
  const read = readConfigFile(root);
  const config = loadConfig(root, runtime.pluginConfig || {});
  return {
    file: paths.config, exists: read.exists, sha256: read.sha256, data: read.data, parseError: read.error,
    effective: config, profile: config._profile,
    profileLabel: PROFILE_LABELS[config._profile] || config._profile,
    sources: config._sources, editableKeys: Object.keys(EDITABLE_CONFIG),
  };
}

function truncateText(value, max = 400) {
  const s = typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value));
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function compactAuditEntry(entry) {
  if (!entry || typeof entry !== 'object') return { raw: truncateText(entry) };
  const out = {};
  for (const [k, v] of Object.entries(entry)) {
    if (v === undefined || typeof v === 'function') continue;
    if (typeof v === 'string') out[k] = truncateText(v, 500);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 20).map((x) => (typeof x === 'string' ? truncateText(x, 200) : x));
    else if (k === 'findings' && typeof v === 'object') out[k] = v;
    else out[k] = '[object]';
  }
  return out;
}

function validatePatch(patch) {
  const obj = asObject(patch, 'patch');
  const clean = {};
  for (const [key, value] of Object.entries(obj)) {
    const spec = EDITABLE_CONFIG[key];
    if (!spec) throw badRequest(`配置字段不允许通过工作台修改：${key}`);
    if (spec.type === 'boolean') {
      if (typeof value !== 'boolean') throw badRequest(`配置 ${key} 必须是布尔值`);
    } else if (spec.type === 'enum') {
      if (typeof value !== 'string' || !spec.values.includes(value)) throw badRequest(`配置 ${key} 只能是 ${spec.values.join(' / ')}`);
    } else if (spec.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw badRequest(`配置 ${key} 必须是数字`);
      if (spec.integer && !Number.isInteger(value)) throw badRequest(`配置 ${key} 必须是整数`);
      if (value < spec.min || value > spec.max) throw badRequest(`配置 ${key} 超出允许范围 ${spec.min}..${spec.max}`);
    } else if (spec.type === 'string') {
      if (typeof value !== 'string') throw badRequest(`配置 ${key} 必须是字符串`);
      const trimmed = value.trim();
      if (trimmed.length > (spec.maxLength || 64)) throw badRequest(`配置 ${key} 过长（最多 ${spec.maxLength || 64} 字符）`);
      if (/[\\/:*?"<>|\x00-\x1f]/.test(trimmed)) throw badRequest(`配置 ${key} 含非法字符`);
      clean[key] = trimmed;
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

function listDir(root, payload) {
  const dir = asRelativePath(payload.dir, 'dir');
  if (!FILE_LIST_DIRS.some((allowed) => dir === allowed || dir.startsWith(`${allowed}/`))) {
    throw new InkwellError(ErrorCodes.PATH_DENIED, `该目录不允许在工作台浏览：${dir}`, { dir });
  }
  const abs = path.resolve(root, dir);
  if (!isInside(abs, root)) throw new InkwellError(ErrorCodes.PATH_DENIED, `目录越出当前项目根：${dir}`, { dir });
  const realRoot = resolveRealPath(root);
  if (!fs.existsSync(abs)) return { dir, exists: false, entries: [] };
  const realAbs = resolveRealPath(abs);
  if (!isInside(realAbs, realRoot)) throw new InkwellError(ErrorCodes.PATH_DENIED, `目录真实路径越出当前项目根：${dir}`, { dir });
  if (!fs.statSync(realAbs).isDirectory()) throw badRequest(`不是目录：${dir}`);
  const entries = [];
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    const child = path.join(abs, e.name);
    let lstat;
    let realChild;
    try {
      lstat = fs.lstatSync(child);
      realChild = resolveRealPath(child);
    } catch { continue; }
    if (!isInside(realChild, realRoot)) continue;
    if (lstat.isDirectory()) {
      entries.push({ name: e.name, type: 'directory', relativePath: toPosix(path.relative(root, child)) });
    } else if (lstat.isFile()) {
      entries.push({
        name: e.name, type: 'file', size: lstat.size, mtimeMs: Math.round(lstat.mtimeMs),
        relativePath: toPosix(path.relative(root, child)),
      });
    }
  }
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'directory' ? -1 : 1)));
  return { dir, exists: true, entries };
}

function ledgerView(root) {
  const paths = inkwellPaths(root);
  const state = ledgerStatus(root);
  let mirror;
  try { mirror = diffMirror(root); } catch (err) {
    mirror = { ok: false, reason: 'mirror-error', differences: [{ field: 'mirror', actual: errText(err) }] };
  }
  const deltas = [];
  const deltaDir = path.join(paths.ledgerMirror, 'deltas');
  try {
    if (fs.existsSync(deltaDir)) {
      const names = fs.readdirSync(deltaDir).filter((n) => /^chapter-\d+\.json$/.test(n)).sort();
      for (const name of names) {
        const chapter = Number(/^chapter-(\d+)\.json$/.exec(name)[1]);
        const d = readDeltaDraft(root, chapter);
        if (!d) continue;
        deltas.push({
          file: name, chapter, mode: d.mode || 'append', expected_state_revision: d.expected_state_revision,
          result: d.delta && typeof d.delta.result === 'string' ? d.delta.result : '',
          chapter_title: d.chapter_title || null, schema_version: d.schema_version,
        });
      }
    }
  } catch { /* 读取异常由 doctor 报告 */ }
  const gates = readAudit(root, 'gates.log');
  const commits = gates.filter((e) => e && e.kind === 'commit');
  const last = commits.length > 0 ? commits[commits.length - 1] : null;
  const failed = last && last.postOpsOk === false && Array.isArray(last.postOps)
    ? last.postOps.filter((s) => String(s).endsWith(':failed')) : [];
  const tracking = mirrorSummary(root);
  return {
    state, mirror, deltas,
    audit: { gates: gates.length, decisions: readAudit(root, 'decisions.log').length },
    postOps: {
      lastCommitAt: last ? (last.at || null) : null,
      lastPostOpsOk: last ? last.postOpsOk !== false : null,
      failedSteps: failed, pendingRebuild: failed.length > 0,
    },
    tracking: tracking && typeof tracking === 'object' ? {
      source: tracking.source || null, generated_at: tracking.generated_at || null,
      context: tracking.context || {}, foreshadow: Array.isArray(tracking.foreshadow) ? tracking.foreshadow : [],
      timeline_events: Array.isArray(tracking.timeline_events) ? tracking.timeline_events : [],
    } : null,
  };
}

function overviewView(root, runtime) {
  const config = loadConfig(root, runtime.pluginConfig || {});
  const storyOk = isStoryProject(root);
  let title = '未命名作品';
  if (storyOk) {
    try {
      const displayFile = path.join(root, '.inkwell', 'display-title.txt');
      if (fs.existsSync(displayFile)) {
        const display = fs.readFileSync(displayFile, 'utf8').trim();
        if (display) title = display;
      }
      if (title === '未命名作品') {
        const story = readStoryFile(root);
        if (story && story.frontMatter && story.frontMatter.title) title = String(story.frontMatter.title);
      }
    } catch { /* 标题缺失不影响其他摘要 */ }
  }
  const chapters = storyOk ? listChapters(root).map((c) => ({
    number: c.number, fileNumber: c.fileNumber, id: c.id, title: c.title, name: c.name, file: c.file,
  })) : [];
  let candidates = [];
  try {
    const acks = loadAcks(root);
    candidates = listCandidates(root, { status: 'awaiting_author' }).map((c) => {
      const rawFindings = [...(Array.isArray(c.findings) ? c.findings : []), ...(Array.isArray(c.externalFindings) ? c.externalFindings : [])];
      const ackCtx = { chapter: c.chapter, contentSha256: c.candidateSha256 };
      const remainingUnacked = rawFindings
        .map((f) => applyAck(f && typeof f === 'object' ? { ...f } : f, acks, ackCtx))
        .filter((f) => f && !f.acked && (f.gate === 'blocking' || f.gate === 'review_required')).length;
      return {
        candidateId: c.candidateId, chapter: c.chapter, mode: c.mode, status: c.status, verdict: c.verdict,
        candidateSha256: c.candidateSha256, updatedAt: c.updatedAt, createdAt: c.createdAt, runId: c.runId,
        candidatePath: c.candidatePath, findings: Array.isArray(c.findings) ? c.findings.length : 0,
        remainingUnacked,
      };
    });
  } catch { /* 候选区损坏时仍显示其他摘要 */ }
  let runs = [];
  try {
    runs = listRuns(root, { limit: 8 }).map((r) => ({
      runId: r.runId, chapter: r.chapter, state: r.state, mode: r.mode,
      candidateId: r.candidateId || null, updatedAt: r.updatedAt || r.createdAt || null,
    }));
  } catch { /* ignore */ }
  const ledger = ledgerStatus(root);
  let proposals = [];
  try { proposals = listMemoryProposals(root); } catch { proposals = []; }
  let externalChangeHint = false;
  try {
    const stateFile = path.join(root, '墨井', 'ledger', 'mirror', 'state.json');
    const trackingFile = path.join(root, '墨井', 'ledger', 'mirror', '_tracking-state.json');
    if (fs.existsSync(stateFile) && fs.existsSync(trackingFile)) {
      externalChangeHint = fs.statSync(stateFile).mtimeMs > fs.statSync(trackingFile).mtimeMs + 1000;
    }
  } catch { /* 提示失败不影响概览 */ }
  return {
    title, projectRoot: root, storyOk, config: configSummary(config), chapters, candidates, runs,
    revision: ledger.revision, ledgerCorrupt: ledger.corrupt, ledgerError: ledger.error,
    pendingProposals: proposals.filter((p) => p.status === 'pending').length,
    externalChangeHint,
  };
}

function structureView(root, runtime, payload) {
  const config = loadConfig(root, runtime.pluginConfig || {});
  const required = payload.required === true || (payload.required === undefined && config.heroJourneyRequired === true);
  return {
    report: inspectStructure({ projectRoot: root, required, maxStageJump: config.heroMaxStageJump }),
    heroStages: HERO_STAGES.map((s) => ({ order: s.order, id: s.id, label: s.label, act: s.act || null })),
  };
}

function rolesView(root, runtime) {
  const config = loadConfig(root, runtime.pluginConfig || {});
  return {
    roleIds: [...ROLE_IDS],
    roles: ROLE_IDS.map((roleId) => ({
      id: roleId, duty: ROLE_DUTIES[roleId] || '', fsWrite: [...(ROLE_FS_WRITE_SCOPE[roleId] || [])],
      writeScope: [...(ROLE_WRITE_SCOPE[roleId] || [])], readScope: [...(ROLE_READ_SCOPE[roleId] || [])],
      inkwellTools: [...(ROLE_TOOL_ALLOWLIST[roleId] || [])], hostTools: [...(ROLE_HOST_TOOLS[roleId] || [])],
      allowedTools: allowedToolNamesForRole(roleId),
      delegation: roleId === 'inkwell-chief'
        ? CHIEF_DELEGATION_TOOLS.map((tool) => ({ tool, agentPreset: `inkwell-${tool.replace(/^inkwell_/, '')}` }))
        : [],
    })),
    chiefDelegation: [...CHIEF_DELEGATION_TOOLS], maxDepth: config.maxDepth,
    views: Object.fromEntries(Object.entries(ROLE_VIEWS).map(([role, set]) => [role, [...set]])),
    viewKinds: VIEW_KINDS, allViews: [...VIEWS],
  };
}

function memorySearch(root, invocation, ctx, payload) {
  const roleId = safeRoleId(invocation, ctx);
  const query = typeof payload.query === 'string' ? payload.query.trim().toLowerCase() : '';
  const limitRaw = Number(payload.limit);
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(200, limitRaw) : 50;
  const records = listRecords(root).map((r) => {
    const visibleRoles = ROLE_IDS.filter((role) => isVisibleTo(r, role));
    return {
      id: r.id, kind: r.kind, scope: r.scope, assertion: r.assertion, source: r.source || null,
      status: r.status || null, valid_from: r.valid_from || null, tags: Array.isArray(r.tags) ? r.tags : [],
      visibleRoles, visibleToCurrentRole: roleId ? visibleRoles.includes(roleId) : null,
    };
  });
  const filtered = query
    ? records.filter((r) => `${r.id} ${r.kind} ${r.assertion || ''} ${JSON.stringify(r.scope || {})}`.toLowerCase().includes(query))
    : records;
  return {
    roleId, query: query ? String(payload.query).trim() : '', total: records.length,
    count: Math.min(filtered.length, limit), items: filtered.slice(0, limit),
  };
}

function auditView(root, payload) {
  const nRaw = Number(payload.limit);
  const limit = Number.isInteger(nRaw) && nRaw > 0 ? Math.min(200, nRaw) : 40;
  const pick = (file) => readAudit(root, file).slice(-limit).map(compactAuditEntry);
  return { decisions: pick('decisions.log'), gates: pick('gates.log') };
}

const OPS = {
  context: async (payload, env) => {
    const { root, invocation, ctx, runtime } = env;
    const pluginConfig = runtime.pluginConfig || {};
    const storyOk = isStoryProject(root);
    let config = null;
    let configError = null;
    try { config = loadConfig(root, pluginConfig); } catch (err) { configError = errText(err); }
    const ledger = ledgerStatus(root);
    const acks = pendingAcksStatus(root);
    let proposals = [];
    try { proposals = listMemoryProposals(root); } catch { proposals = []; }
    return {
      sessionId: invocation && invocation.agent && invocation.agent.session && invocation.agent.session.id
        ? String(invocation.agent.session.id) : null,
      projectRoot: root, storyOk, roleId: safeRoleId(invocation, ctx),
      config: config ? configSummary(config) : null, configError,
      configParseError: config && config._fileError ? config._fileError : configError,
      ledger: { revision: ledger.revision, updatedAt: ledger.updatedAt, corrupt: ledger.corrupt, error: ledger.error },
      acksCorrupt: acks.corrupt, acksError: acks.error,
      pendingProposals: proposals.filter((p) => p.status === 'pending').length,
    };
  },
  overview: async (payload, env) => overviewView(env.root, env.runtime),
  'reading.book': async (payload, env) => readingBook(env.root),
  'reading.chapter': async (payload, env) => {
    const src = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const clean = {};
    for (const [k, v] of Object.entries(src)) if (k !== 'op') clean[k] = v;
    return readReadingChapter(env.root, clean);
  },
  'reading.progress': async (payload, env) => {
    const src = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const clean = {};
    for (const [k, v] of Object.entries(src)) if (k !== 'op') clean[k] = v;
    return applyReadingProgress(env.root, clean);
  },
  'reading.prefs': async (payload, env) => {
    const src = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const clean = {};
    for (const [k, v] of Object.entries(src)) if (k !== 'op') clean[k] = v;
    return saveReadingPrefs(env.root, clean);
  },
  'reading.mark': async (payload, env) => {
    const src = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const clean = {};
    for (const [k, v] of Object.entries(src)) if (k !== 'op') clean[k] = v;
    return markReadingKeys(env.root, clean);
  },
  doctor: async (payload, env) => {
    const report = await runDoctor(env.root, env.runtime.pluginConfig || {});
    return { report, text: formatDoctor(report, ''), healthy: report.healthy, warnings: report.warnings || [] };
  },
  structure: async (payload, env) => structureView(env.root, env.runtime, payload),
  roles: async (payload, env) => rolesView(env.root, env.runtime),
  ledger: async (payload, env) => ledgerView(env.root),
  'audit.recent': async (payload, env) => auditView(env.root, payload),
  clues: async (payload, env) => {
    const chapter = requireChapter(payload.chapter);
    const graph = buildDepGraph(env.root, chapter);
    return {
      chapter, title: graph.title, hasOutline: graph.hasOutline, outlineFile: graph.outlineFile,
      clues: graph.clues, timeline: graph.timeline, requiredScenes: graph.requiredScenes,
      readerKnown: graph.readerKnown, hidden: graph.hidden, hero: graph.hero, characters: graph.characters,
    };
  },
  'memory.search': async (payload, env) => memorySearch(env.root, env.invocation, env.ctx, payload),
  'memory.proposals': async (payload, env) => {
    const items = listMemoryProposals(env.root);
    return { items, pending: items.filter((p) => p.status === 'pending').length };
  },
  'memory.decide': async (payload, env) => decideMemoryProposal(env.root, {
    proposalId: payload.proposalId, decision: payload.decision, reason: payload.reason, by: 'author', channel: 'slash',
  }),
  pack: async (payload, env) => {
    const chapter = requireChapter(payload.chapter);
    const config = loadConfig(env.root, env.runtime.pluginConfig || {});
    const graph = buildDepGraph(env.root, chapter);
    const budgetRaw = Number(payload.budgetTokens);
    const budgetTokens = Number.isInteger(budgetRaw) && budgetRaw > 0 ? budgetRaw : config.taskPackBudgetTokens;
    const packed = packTaskPackage({
      projectRoot: env.root, depGraph: graph, budgetTokens, records: listRecords(env.root), config, roleId: 'inkwell-writer',
    });
    return {
      chapter, roleId: 'inkwell-writer', tokens: packed.tokens, budget: packed.budget,
      withinBudget: Boolean(packed.withinBudget), omissions: packed.omissions || [], packText: packed.text,
      hasOutline: graph.hasOutline, outlineFile: graph.outlineFile, clues: graph.clues.length,
      characters: graph.characters.length, requiredScenes: graph.requiredScenes.length,
    };
  },
  gate: async (payload, env) => {
    const { root } = env;
    const chapter = requireChapter(payload.chapter);
    const config = loadConfig(root, env.runtime.pluginConfig || {});
    const fd = payload.file || payload.stagingPath || payload.chapterPath;
    const abs = resolveInRoot(root, fd, { mustExist: true });
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw badRequest(`待检查草稿不存在：${fd}`);
    const storyCli = await env.getStoryCli(root).catch(() => null);
    const result = await evaluate(buildGateInput({
      projectRoot: root, chapterPath: abs, chapter, mode: payload.mode === 'revision' ? 'revision' : 'append',
      forCommit: payload.forCommit === true, config, storyCli,
    }));
    return {
      verdict: result.verdict, localFailure: Boolean(result.localFailure), findings: result.findings || [],
      canPromote: Boolean(result.canPromote), canCommit: Boolean(result.canCommit),
      coverageComplete: result.coverageComplete !== false, unavailableSteps: result.unavailableSteps || [],
      contentSha256: result.contentSha256 || null, stepStatuses: result.stepStatuses || {}, steps: result.steps || [],
      stepDefinitions: GATE_STEPS.map((s) => ({ id: s.id, title: s.title, gate: s.gate, commitOnly: Boolean(s.commitOnly) })),
      text: typeof result.text === 'string' ? result.text : '',
    };
  },
  submit: async (payload, env) => {
    const { root } = env;
    const chapter = requireChapter(payload.chapter);
    const config = loadConfig(root, env.runtime.pluginConfig || {});
    const abs = resolveInRoot(root, payload.stagingPath, { mustExist: true });
    const storyCli = await env.getStoryCli(root).catch(() => null);
    const result = await submitChapter({
      projectRoot: root, chapter, stagingPath: abs, mode: payload.mode === 'revision' ? 'revision' : 'append', config, storyCli,
    });
    return {
      ok: Boolean(result.ok), status: result.status || (result.ok ? 'submitted' : 'rejected'), verdict: result.verdict || null,
      remainingUnacked: result.remainingUnacked || 0,
      target: result.target || null, candidateId: result.candidateId || null, candidatePath: result.candidatePath || null,
      candidateSha256: result.candidateSha256 || null, findings: result.findings || [], reason: result.reason || '',
      inputSummary: result.inputSummary || null,
    };
  },
  ack: async (payload, env) => {
    const parsed = {
      reason: payload.reason, candidate: payload.candidateId || payload.candidate, chapter: payload.chapter,
      file: payload.file, all: payload.all === true, rule: payload.rules || payload.rule,
      scope: payload.scope, mode: payload.mode,
    };
    const result = await env.callCommand('inkwell-ack', parsed, env.invocation, env.root);
    if (result.kind === 'error') return { ok: false, error: { code: 'ACK_FAILED', message: String(result.text || '作者放行失败') } };
    return { ok: true, text: result.text, ...(result.data && typeof result.data === 'object' ? result.data : {}) };
  },
  commit: async (payload, env) => {
    const parsed = {
      candidate: payload.candidateId || payload.candidate, run: payload.runId || payload.run,
      chapter: payload.chapter, expectedRevision: payload.expectedRevision, summary: payload.summary,
    };
    const result = await env.callCommand('inkwell-commit', parsed, env.invocation, env.root);
    const data = result.data && typeof result.data === 'object' ? result.data : {};
    const out = {
      ok: result.kind === 'success', status: data.status || (result.kind === 'success' ? 'committed' : 'failed'),
      revision: data.revision, candidateId: data.candidateId, chapter: data.chapter, reason: data.reason,
      alreadyCommitted: data.alreadyCommitted === true, errorCode: data.errorCode, findings: data.findings,
      rollback: data.rollback, rolledBack: data.rolledBack, warnings: data.warnings, committed: data.committed,
      text: result.text,
    };
    if (result.kind === 'error' && !data.errorCode) out.errorCode = 'COMMIT_FAILED';
    return out;
  },
  'config.get': async (payload, env) => configView(env.root, env.runtime),
  'genres': async () => ({ items: listGenreStyles(), default: '通用长篇' }),
  'config.save': async (payload, env) => {
    const { root, runtime } = env;
    const payloadObj = asObject(payload, 'payload');
    const expected = payloadObj.expectedSha256;
    const read = readConfigFile(root);
    if (read.error) throw new InkwellError(ErrorCodes.CONFIG_INVALID, `墨井/config.json 无法解析（${read.error}），请先修复再保存`);
    if (read.exists) {
      if (typeof expected !== 'string' || !isSha256(expected)) {
        throw new InkwellError(ErrorCodes.CONFIG_INVALID, '保存配置必须提供当前文件的 expectedSha256（请先刷新配置）');
      }
    } else if (expected !== null && expected !== undefined && typeof expected !== 'string') {
      throw badRequest('expectedSha256 必须是字符串或 null');
    }
    const sha = typeof expected === 'string' ? expected : undefined;
    if (payloadObj.profile !== undefined) {
      if (payloadObj.patch !== undefined) throw badRequest('profile 与 patch 不能同时提交');
      const profile = String(payloadObj.profile);
      if (!['loose', 'standard', 'enforced'].includes(profile)) throw badRequest(`未知结构档：${profile}`);
      return { saved: true, result: saveProfile(root, profile, { expectedSha256: sha }), ...configView(root, runtime) };
    }
    const patch = validatePatch(payloadObj.patch);
    if (Object.keys(patch).length === 0) throw badRequest('配置补丁为空');
    return { saved: true, result: saveConfigPatch(root, patch, { expectedSha256: sha }), ...configView(root, runtime) };
  },
  'files.list': async (payload, env) => listDir(env.root, payload),
  'proposals.create': async (payload, env) => {
    const ps = await import('../core/proposal-service.js');
    return ps.createProposal(env.root, payload);
  },
  'proposals.list': async (payload, env) => {
    const ps = await import('../core/proposal-service.js');
    const items = ps.listProposals(env.root, payload.status ? { status: payload.status } : {});
    return { items, pending: items.filter((p) => p.status === 'pending').length };
  },
  'proposals.get': async (payload, env) => {
    const ps = await import('../core/proposal-service.js');
    return ps.getProposal(env.root, payload.proposalId);
  },
  'proposals.diff': async (payload, env) => {
    const ps = await import('../core/proposal-service.js');
    return ps.diffProposal(env.root, payload.proposalId);
  },
  'proposals.revise': async (payload, env) => {
    const ps = await import('../core/proposal-service.js');
    return ps.reviseProposal(env.root, payload.proposalId, payload);
  },
  'proposals.apply': async (payload, env) => {
    const ps = await import('../core/proposal-service.js');
    return ps.applyProposal(env.root, payload.proposalId, { ...payload, by: 'author' });
  },
  'proposals.reject': async (payload, env) => {
    const ps = await import('../core/proposal-service.js');
    return ps.rejectProposal(env.root, payload.proposalId, { ...payload, by: 'author' });
  },
  'vault.list': async (payload, env) => {
    const v = await import('../memory/vault.js');
    const dir = v.vaultDir(env.runtime && env.runtime.dshHome, env.runtime && env.runtime.pluginConfig && env.runtime.pluginConfig.preferenceVaultDir);
    return { dir, notes: v.listVaultNotes(dir).map(({ body, ...rest }) => ({ ...rest, excerpt: body.slice(0, 240) })) };
  },
  'vault.get': async (payload, env) => {
    const v = await import('../memory/vault.js');
    const dir = v.vaultDir(env.runtime && env.runtime.dshHome, env.runtime && env.runtime.pluginConfig && env.runtime.pluginConfig.preferenceVaultDir);
    const hit = v.listVaultNotes(dir).find((n) => n.id === payload.id);
    if (!hit) throw badRequest(`未找到偏好笔记：${String(payload.id)}`);
    return hit;
  },
  'vault.write': async (payload, env) => {
    const v = await import('../memory/vault.js');
    const dir = v.vaultDir(env.runtime && env.runtime.dshHome, env.runtime && env.runtime.pluginConfig && env.runtime.pluginConfig.preferenceVaultDir);
    return v.writeVaultNote(dir, { ...payload, projectId: payload.scope === 'book' ? env.root : null }, { by: 'author' });
  },
  'vault.withdraw': async (payload, env) => {
    const v = await import('../memory/vault.js');
    const dir = v.vaultDir(env.runtime && env.runtime.dshHome, env.runtime && env.runtime.pluginConfig && env.runtime.pluginConfig.preferenceVaultDir);
    return v.withdrawVaultNote(dir, payload.id, payload.reason || '');
  },
  'vault.reflect': async (payload, env) => {
    const r = await import('../memory/reflect.js');
    return r.reflect(env.root, payload);
  },
  'vault.ruminate': async (payload, env) => {
    const r = await import('../memory/reflect.js');
    return r.ruminate(env.root, { ...payload, dshHome: env.runtime && env.runtime.dshHome });
  },
  'vault.meditate': async (payload, env) => {
    const v = await import('../memory/vault.js');
    const r = await import('../memory/reflect.js');
    return r.meditate(env.root, { vaultDir: v.vaultDir(env.runtime && env.runtime.dshHome, env.runtime && env.runtime.pluginConfig && env.runtime.pluginConfig.preferenceVaultDir) });
  },
  'vault.search': async (payload, env) => {
    const v = await import('../memory/vault.js');
    const r = await import('../memory/retrieval.js');
    const dir = v.vaultDir(env.runtime && env.runtime.dshHome, env.runtime && env.runtime.pluginConfig && env.runtime.pluginConfig.preferenceVaultDir);
    return { hits: r.searchVault(dir, payload.query || '', { projectId: env.root, topK: payload.topK || 8 }) };
  },
  'versions.list': async (payload, env) => {
    const vs = await import('../core/version-service.js');
    return vs.listVersions(env.root, payload.targetPath || payload.path);
  },
  'versions.diff': async (payload, env) => {
    const vs = await import('../core/version-service.js');
    return vs.diffVersion(env.root, payload.targetPath || payload.path, payload.versionName);
  },
  'versions.restore': async (payload, env) => {
    const vs = await import('../core/version-service.js');
    return vs.restoreVersion(env.root, payload.targetPath || payload.path, payload.versionName, {
      expectedCurrentSha256: payload.expectedCurrentSha256, reason: payload.reason,
    });
  },
  'projects.list': async (payload, env) => {
    const pr = await import('../core/project-registry.js');
    return { items: pr.listProjects({ dshHome: env.runtime && env.runtime.dshHome }) };
  },
  'projects.rename': async (payload, env) => {
    const pr = await import('../core/project-registry.js');
    return pr.updateProject(env.root, { renameTo: payload.displayName }, { dshHome: env.runtime && env.runtime.dshHome });
  },
  'projects.archive': async (payload, env) => {
    const pr = await import('../core/project-registry.js');
    return pr.updateProject(env.root, { archived: payload.archived !== false }, { dshHome: env.runtime && env.runtime.dshHome });
  },
  'subagents.interrupt': async (payload, env) => {
    const id = typeof payload.childSessionId === 'string' ? payload.childSessionId.trim() : '';
    if (!id) throw badRequest('缺少 childSessionId');
    const sub = optionalService(env.ctx, 'subagents');
    if (sub && typeof sub.interruptByUser === 'function') {
      const r = await sub.interruptByUser(id);
      return { ok: true, interrupted: true, result: r === undefined ? null : r };
    }
    const sessions = optionalService(env.ctx, 'sessions');
    if (sessions && typeof sessions.abort === 'function') {
      await sessions.abort(id);
      return { ok: true, interrupted: true };
    }
    throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, '当前宿主未提供子代理中断服务，请在对应子会话中手动停止');
  },
  'inkwell.runs': async (payload, env) => {
    const active = env.runtime && env.runtime.delegation ? env.runtime.delegation.list(env.root) : [];
    const limit = Number.isInteger(payload.limit) && payload.limit > 0 ? Math.min(200, payload.limit) : 50;
    const recent = listDelegationRuns(env.root, { limit });
    return {
      active, recent,
      maxParallel: env.runtime && env.runtime.delegation ? env.runtime.delegation.maxParallel : null,
      maxDelegationsPerChapter: env.runtime && env.runtime.delegation ? env.runtime.delegation.maxDelegationsPerChapter : null,
      leaseMs: env.runtime && env.runtime.delegation ? env.runtime.delegation.leaseMs : null,
    };
  },
  'inkwell.cancel': async (payload, env) => {
    const wantAll = payload.all === true;
    const hasChapter = payload.chapter !== undefined && payload.chapter !== null && payload.chapter !== '';
    const chapter = hasChapter ? Number(payload.chapter) : null;
    if (hasChapter && (!Number.isInteger(chapter) || chapter < 1)) throw badRequest('chapter 必须是 ≥1 的整数');
    const runId = typeof payload.runId === 'string' && payload.runId.trim() ? payload.runId.trim() : null;
    if (!wantAll && chapter === null && !runId) throw badRequest('取消派单需指定 chapter、runId 或 all=true');
    const coordinator = env.runtime && env.runtime.delegation;
    const released = coordinator ? coordinator.cancel(env.root, { chapter, runId, all: wantAll }) : [];
    return { released, interrupted: released.length > 0 };
  },
  'project.init': async (payload, env) => {
    const obj = asObject(payload, 'payload');
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    if (!title) throw badRequest('书名不能为空');
    const parentRaw = typeof obj.parentDir === 'string' && obj.parentDir.trim() ? obj.parentDir.trim() : null;
    const dirName = typeof obj.dir === 'string' && obj.dir.trim() ? obj.dir.trim() : null;
    if (dirName && (/[\\/]/.test(dirName) || dirName === '.' || dirName === '..' || /[\x00-\x1f]/.test(dirName))) {
      throw badRequest('目录名不能包含路径分隔符');
    }
    const parent = path.resolve(parentRaw ? (path.isAbsolute(parentRaw) ? parentRaw : path.resolve(env.root, parentRaw)) : path.dirname(env.root));
    const target = dirName ? path.join(parent, dirName) : path.join(parent, title.replace(/[\\/:*?"<>|]/g, '_'));
    if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) throw badRequest(`父目录不存在：${parent}`);
    const { initProject } = await import('../core/init-project.js');
    const subGenre = typeof obj.subGenre === 'string' && obj.subGenre.trim() ? obj.subGenre.trim() : undefined;
    const res = await initProject({ projectRoot: target, dir: target, title, subGenre, pluginConfig: env.runtime.pluginConfig || {} });
    if (!res.ok) {
      throw new InkwellError(ErrorCodes.LEDGER_PROJECT_INVALID, res.reason || res.text || '开书失败', { storyInit: res.storyInit || null });
    }
    try {
      const pr = await import('../core/project-registry.js');
      pr.registerProject(res.projectRoot, { dshHome: env.runtime && env.runtime.dshHome, displayName: res.title });
    } catch { /* 注册表失败不覆盖开书结果 */ }
    return { ok: true, dir: res.dir, projectRoot: res.projectRoot, title: res.title, storyId: res.storyId, subGenre: res.subGenre || null, text: res.text };
  },
};

/**
 * 统一桥接入口。请求为 `{ op, ...payload }`；返回 JSON-safe 对象。
 * @param {object} request
 * @param {{root:string, invocation:object, ctx:object, runtime:object, callCommand:Function, getStoryCli:Function}} env
 */
export async function runUiBridge(request, env) {
  try {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw badRequest('请求必须是 JSON 对象');
    const op = typeof request.op === 'string' ? request.op.trim() : '';
    if (!op) throw badRequest('缺少 op');
    const handler = OPS[op];
    if (!handler) throw badRequest(`未知的墨井工作台操作：${String(op)}`);
    return { ok: true, data: await handler(request, env) };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: isInkwellError(err) ? err.code : ErrorCodes.UNEXPECTED,
        message: errText(err),
        ...(err && err.details !== undefined ? { details: err.details } : {}),
      },
    };
  }
}

export { EDITABLE_CONFIG, FILE_LIST_DIRS };
