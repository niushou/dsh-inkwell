/**
 * 统一派单核心（流水线与对话自由委派共用）：
 *  - 按角色契约强制注入契约块与触发记忆；
 *  - 项目级并发信号量绑定配置 maxParallel；
 *  - 按章单飞锁，避免同章多个写手同时落盘候选；
 *  - 租约生命周期绑定宿主 subagent/start|end 事件（FIFO 待绑定映射 + 宽限超时 + 过期兜底），
 *    兼容宿主原生 `dsh-tool-subagent` 的立即返回语义；
 *  - 每次委派落一份 per-run 运行档案（原子更新 events[]），留痕失败不阻断派单。
 */
import fs from 'node:fs';
import path from 'node:path';
import { CONTRACTS_DIR, buildContractDispatchBlock, readContract } from './contracts.js';
import { buildOutputSchema, buildReturnFormatNote } from './dispatcher.js';
import { buildReviewReturnNote } from '../plugin/review-protocol.js';
import { inkwellPaths } from '../core/paths.js';
import { writeFileAtomic } from '../core/fs-atomic.js';
import { decisionsLogger } from '../core/logger.js';
import { ErrorCodes, InkwellError } from '../core/errors.js';

export const DELEGATION_TOOLS = Object.freeze({
  inkwell_architect: 'inkwell-architect',
  inkwell_characterizer: 'inkwell-characterizer',
  inkwell_scout: 'inkwell-scout',
  inkwell_writer: 'inkwell-writer',
  inkwell_continuity: 'inkwell-continuity',
  inkwell_lint: 'inkwell-lint',
  inkwell_keeper: 'inkwell-keeper',
});

const CONTRACT_MARKER = '【角色契约与输入要求（派单器自动附加，优先遵守）】';
const RETURN_NOTE_MARKER = '【回执格式（派单器自动附加，必须遵守）】';
const DEFAULT_GRACE_MS = 5000;
const STAGING_NAME_RULE = '草稿命名：如写入 .inkwell/staging/，文件名须以角色前缀开头（writer=chapter-<三位章号>.md，architect=outline-*.md，characterizer=character-*.md），否则护栏拒绝写入。';

export function buildHandoffNote(role, contract) {
  if (role === 'inkwell-writer') {
    try {
      const schema = buildOutputSchema(contract);
      if (schema) {
        return [RETURN_NOTE_MARKER, buildReturnFormatNote(schema), '', STAGING_NAME_RULE].join('\n');
      }
    } catch { /* 契约异常时退回通用说明 */ }
    return [RETURN_NOTE_MARKER, '最终一条消息输出 JSON 对象：summary、files、sections（见 role 契约 output_contract）。', STAGING_NAME_RULE].join('\n');
  }
  if (role === 'inkwell-continuity' || role === 'inkwell-lint') {
    return [
      RETURN_NOTE_MARKER,
      buildReviewReturnNote(),
      '',
      '最终一条消息只保留上述 JSON 回执（不要前后加叙述）；提交审校结论请调用 inkwell_review_submit 或由主编汇总。',
    ].join('\n');
  }
  const out = contract && contract.output_contract && typeof contract.output_contract === 'object' ? contract.output_contract : {};
  const sections = Array.isArray(out.required_sections) ? out.required_sections.map((s) => String(s)).filter(Boolean) : [];
  const forbid = Array.isArray(out.forbid) ? out.forbid.map((s) => String(s)).filter(Boolean) : [];
  const lines = [RETURN_NOTE_MARKER, '最终一条消息输出 JSON 对象，须包含字段：summary、files；必填内容段：' + (sections.length > 0 ? sections.join('、') : '按契约要求') + '。'];
  if (forbid.length > 0) lines.push(`禁止：${forbid.join('；')}。`);
  lines.push(STAGING_NAME_RULE);
  return lines.join('\n');
}

export function chapterFromDispatchPrompt(prompt) {
  const text = String(prompt || '');
  const m = /第\s*(\d+)\s*章/.exec(text) || /chapter[\s_-]*0*(\d+)/i.exec(text);
  return m ? Number(m[1]) : null;
}

/** 构造带角色契约块与触发记忆的派单提示词；重复调用幂等。 */
export function buildDelegatedPrompt({ toolName, prompt, projectRoot, skillsRoots, genre, memoryBlock }) {
  const role = DELEGATION_TOOLS[toolName];
  const body = String(prompt || '');
  if (!role || body.includes(CONTRACT_MARKER)) return body;
  const short = role.replace(/^inkwell-/, '');
  const file = path.join(CONTRACTS_DIR, `${short}.contract.yaml`);
  if (!fs.existsSync(file)) return body;
  const contract = readContract(file);
  if (!contract || contract.preset !== role) return body;
  const block = buildContractDispatchBlock(contract, { projectRoot, skillsRoots, genre });
  const handoff = buildHandoffNote(role, contract);
  return [block, memoryBlock, body, handoff].filter(Boolean).join('\n\n');
}

/** 运行留痕（兼容旧接口；新代码使用 DelegationCoordinator 的 per-run 档案）。 */
export function recordDelegationRun(projectRoot, info) {
  try {
    const dir = path.join(inkwellPaths(projectRoot).work, 'delegations');
    fs.mkdirSync(dir, { recursive: true });
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    writeFileAtomic(path.join(dir, `${id}.json`), `${JSON.stringify({ id, at: new Date().toISOString(), ...info }, null, 2)}\n`, 'utf8');
    return id;
  } catch { return null; }
}

function runFilePath(projectRoot, id) {
  return path.join(inkwellPaths(projectRoot).work, 'delegations', 'runs', `${id}.json`);
}

function writeRunSnapshot(projectRoot, lease) {
  try {
    const file = runFilePath(projectRoot, lease.id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const { timer, file: _file, ...safe } = lease;
    writeFileAtomic(file, `${JSON.stringify({ ...safe, projectRoot, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
    lease.file = file;
  } catch { /* 留痕失败不阻断派单 */ }
}

function auditLease(projectRoot, kind, payload) {
  try { decisionsLogger(projectRoot).write({ kind, at: new Date().toISOString(), ...payload }); } catch { /* ignore */ }
}

/**
 * 待绑定映射：工具调用成功返回后先进入 pending 队列，等宿主 `subagent/start` 事件按 FIFO 绑定 runId；
 * `subagent/end` 按 runId 释放；超过宽限期未绑定由 expire 回收。
 */
export class DelegationTracker {
  constructor({ graceMs = DEFAULT_GRACE_MS } = {}) {
    this.graceMs = Math.max(500, Number(graceMs) || DEFAULT_GRACE_MS);
    this.pending = [];
    this.byRun = new Map();
  }

  /** 工具成功返回后进入待绑定队列；返回宽限期截止时间戳。 */
  markPending(projectKey, leaseId, now = Date.now()) {
    if (!this.pending.some((p) => p.leaseId === leaseId)) this.pending.push({ projectKey, leaseId, at: now });
    return now + this.graceMs;
  }

  isPending(leaseId) {
    return this.pending.some((p) => p.leaseId === leaseId);
  }

  /** 绑定最早的 pending 租约；没有 pending 时从 active 候选中取最早 acquisition 的一笔（start 事件可能先于 post-execute）。 */
  bindStart(info = {}, activeCandidates = []) {
    const runId = info && (info.runId || info.id) ? String(info.runId || info.id) : '';
    if (!runId) return null;
    let hit = this.pending.shift() || null;
    if (!hit && Array.isArray(activeCandidates) && activeCandidates.length > 0) {
      hit = [...activeCandidates].sort((a, b) => a.acquiredAt - b.acquiredAt)[0];
    }
    if (!hit) return null;
    this.pending = this.pending.filter((p) => p.leaseId !== hit.leaseId);
    const binding = {
      projectKey: hit.projectKey,
      leaseId: hit.leaseId,
      runId,
      parentSessionId: (info && info.parentSessionId) || null,
      childSessionId: (info && info.id) || (info && info.childSessionId) || null,
    };
    this.byRun.set(runId, { projectKey: binding.projectKey, leaseId: binding.leaseId });
    return binding;
  }

  releaseByRun(runId) {
    const key = String(runId || '');
    const hit = this.byRun.get(key);
    if (!hit) return null;
    this.byRun.delete(key);
    return hit;
  }

  expire(now = Date.now()) {
    const expired = [];
    this.pending = this.pending.filter((p) => {
      if (p.at + this.graceMs <= now) { expired.push(p); return false; }
      return true;
    });
    return expired;
  }

  removeLease(leaseId) {
    this.pending = this.pending.filter((p) => p.leaseId !== leaseId);
    for (const [runId, hit] of this.byRun) if (hit.leaseId === leaseId) this.byRun.delete(runId);
  }

  size() {
    return this.pending.length;
  }
}

export class DelegationCoordinator {
  constructor({ maxParallel = 2, leaseMs = 180000, graceMs = DEFAULT_GRACE_MS, maxDelegationsPerChapter = 8 } = {}) {
    this.maxParallel = Math.max(1, Math.min(8, Number(maxParallel) || 2));
    this.leaseMs = Math.max(10000, Number(leaseMs) || 180000);
    this.maxDelegationsPerChapter = Math.max(1, Number(maxDelegationsPerChapter) || 8);
    this.graceMs = Math.max(500, Number(graceMs) || DEFAULT_GRACE_MS);
    this.tracker = new DelegationTracker({ graceMs: this.graceMs });
    this.states = new Map();
    this.byId = new Map();
    this.graceTimers = new Map();
    this.seq = 0;
    this.interrupter = null;
  }

  /** 注册宿主中断回调：租约过期时尝试中断对应子代理（无能力则仅审计）。 */
  setInterrupter(fn) {
    this.interrupter = typeof fn === 'function' ? fn : null;
  }

  #interrupt(lease) {
    if (!this.interrupter) return false;
    try {
      const ok = this.interrupter({
        id: lease.id, runId: lease.runId, childRunId: lease.childRunId,
        projectRoot: lease.projectRoot, roleId: lease.roleId, chapter: lease.chapter,
      });
      return ok !== false;
    } catch { return false; }
  }

  #state(key, create = false) {
    let state = this.states.get(key);
    if (!state && create) {
      state = { leases: new Map(), chapters: new Map(), attempts: new Map() };
      this.states.set(key, state);
    }
    return state || null;
  }

  #clearTimer(leaseId) {
    const timer = this.graceTimers.get(leaseId);
    if (timer) {
      clearTimeout(timer);
      this.graceTimers.delete(leaseId);
    }
  }

  #expireLeaseTimers(state, key, now) {
    const expired = [];
    for (const lease of state.leases.values()) {
      if (lease.until <= now) expired.push(lease.id);
    }
    for (const id of expired) this.release(key, id, { reason: 'lease-expired', outcome: 'timeout' });
  }

  activeCount(projectRoot) {
    const key = path.resolve(projectRoot || '');
    const state = this.#state(key);
    if (!state) return 0;
    this.#expireLeaseTimers(state, key, Date.now());
    return state.leases.size;
  }

  acquire(projectRoot, { chapter = null, toolName = '', runId = null } = {}) {
    const key = path.resolve(projectRoot || '');
    const state = this.#state(key, true);
    const now = Date.now();
    this.#expireLeaseTimers(state, key, now);
    if (state.leases.size >= this.maxParallel) {
      throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID,
        `项目并行子代理已达上限（maxParallel=${this.maxParallel}），请等待当前子代理完成后再派单`,
        { maxParallel: this.maxParallel, active: state.leases.size });
    }
    if (chapter !== null && state.chapters.has(chapter)) {
      throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID,
        `第 ${chapter} 章已有子代理运行中，按章单飞锁拒绝重复派单`, { chapter });
    }
    const attempts = chapter === null ? 0 : (state.attempts.get(chapter) || 0);
    if (chapter !== null && attempts >= this.maxDelegationsPerChapter) {
      throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID,
        `第 ${chapter} 章派单次数已达上限（maxDelegationsPerChapter=${this.maxDelegationsPerChapter}），请人工介入或调高配置`,
        { chapter, max: this.maxDelegationsPerChapter, attempts, code: 'DELEGATION_BUDGET_EXCEEDED' });
    }
    this.seq += 1;
    const id = `deleg-${this.seq}`;
    const lease = {
      id,
      kind: 'delegation-run',
      projectRoot: key,
      chapter,
      roleId: DELEGATION_TOOLS[toolName] || null,
      toolName: toolName || '',
      runId,
      childRunId: null,
      parentSessionId: null,
      state: 'active',
      acquiredAt: now,
      releasedAt: null,
      durationMs: null,
      releaseReason: null,
      outcome: null,
      until: now + this.leaseMs,
      contractInjected: null,
      contractBlockBytes: 0,
      memoryBlockBytes: 0,
      promptBytes: 0,
      genreStyle: null,
      receiptValid: null,
      receiptErrors: [],
      events: [{ type: 'acquire', at: new Date(now).toISOString() }],
    };
    state.leases.set(id, lease);
    if (chapter !== null) {
      state.chapters.set(chapter, lease);
      state.attempts.set(chapter, attempts + 1);
    }
    this.byId.set(id, { key, lease });
    writeRunSnapshot(key, lease);
    const timer = setTimeout(() => {
      try { this.release(key, id, { reason: 'lease-expired', outcome: 'timeout' }); } catch { /* ignore */ }
    }, this.leaseMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    lease.timer = timer;
    let released = false;
    return {
      id,
      release: (opts) => {
        if (released) return;
        released = true;
        this.release(key, id, typeof opts === 'object' && opts !== null ? opts : { reason: opts || 'released' });
      },
    };
  }

  update(projectRoot, id, patch = {}) {
    const hit = this.byId.get(id);
    if (!hit) return false;
    const key = hit.key;
    const lease = hit.lease;
    if (!lease || lease.state === 'released') return false;
    Object.assign(lease, patch);
    writeRunSnapshot(key, lease);
    return true;
  }

  /** 工具成功返回后挂起等待 subagent/start 绑定（已绑定或已释放时为空操作）。 */
  markPending(projectRoot, id) {
    const hit = this.byId.get(id);
    if (!hit) return false;
    const lease = hit.lease;
    if (!lease || lease.state !== 'active') return false;
    lease.state = 'pending-bind';
    const deadline = this.tracker.markPending(hit.key, id);
    lease.events.push({ type: 'pending-bind', at: new Date().toISOString() });
    writeRunSnapshot(hit.key, lease);
    this.#clearTimer(id);
    const timer = setTimeout(() => {
      try {
        if (lease.state === 'pending-bind') this.release(hit.key, id, { reason: 'grace-timeout', outcome: 'unbound' });
      } catch { /* ignore */ }
    }, Math.max(500, deadline - Date.now()));
    if (timer && typeof timer.unref === 'function') timer.unref();
    this.graceTimers.set(id, timer);
    return true;
  }

  /** 绑定宿主 subagent/start 事件到待绑定（或刚通过 pre-execute 的 active）租约。 */
  bindStart(info = {}) {
    for (const expired of this.tracker.expire()) {
      this.release(expired.projectKey, expired.leaseId, { reason: 'grace-timeout', outcome: 'unbound' });
    }
    const activeCandidates = [];
    for (const [key, state] of this.states) {
      for (const lease of state.leases.values()) {
        if (lease.state === 'active' && !lease.childRunId) activeCandidates.push({ projectKey: key, leaseId: lease.id, acquiredAt: lease.acquiredAt });
      }
    }
    const binding = this.tracker.bindStart(info, activeCandidates);
    if (!binding) return null;
    const hit = this.byId.get(binding.leaseId);
    if (!hit) return null;
    const lease = hit.lease;
    this.#clearTimer(binding.leaseId);
    lease.state = 'bound';
    lease.runId = binding.runId;
    lease.childRunId = binding.childSessionId || binding.runId;
    lease.parentSessionId = binding.parentSessionId || null;
    lease.events.push({
      type: 'subagent-start', at: new Date().toISOString(),
      runId: binding.runId, childSessionId: binding.childSessionId, parentSessionId: binding.parentSessionId,
    });
    writeRunSnapshot(hit.key, lease);
    return lease;
  }

  findByRun(runId) {
    const hit = this.tracker.byRun.get(String(runId || ''));
    if (!hit) return null;
    const entry = this.byId.get(hit.leaseId);
    return entry && entry.lease ? entry.lease : null;
  }

  releaseByRun(runId, opts = {}) {
    const hit = this.tracker.releaseByRun(runId);
    if (!hit) return false;
    return this.release(hit.projectKey, hit.leaseId, {
      reason: 'subagent-end',
      outcome: opts.outcome || 'completed',
      extra: opts.extra,
      receiptValid: opts.receiptValid,
      receiptErrors: opts.receiptErrors,
    });
  }

  release(projectRoot, id, opts = {}) {
    const hit = this.byId.get(id);
    if (!hit) return false;
    const key = hit.key;
    const state = this.#state(key);
    const lease = hit.lease;
    if (!state || !lease || lease.state === 'released') {
      this.byId.delete(id);
      return false;
    }
    this.#clearTimer(id);
    if (lease.timer) {
      try { clearTimeout(lease.timer); } catch { /* ignore */ }
      lease.timer = null;
    }
    const now = Date.now();
    const timedOut = opts.reason === 'lease-expired';
    if (timedOut) this.#interrupt(lease);
    state.leases.delete(id);
    if (lease.chapter !== null && state.chapters.get(lease.chapter)?.id === id) state.chapters.delete(lease.chapter);
    this.tracker.removeLease(id);
    this.byId.delete(id);
    lease.state = 'released';
    lease.releasedAt = now;
    lease.durationMs = now - lease.acquiredAt;
    lease.releaseReason = opts.reason || 'released';
    lease.outcome = opts.outcome || null;
    if (opts.receiptValid !== undefined) lease.receiptValid = opts.receiptValid;
    if (Array.isArray(opts.receiptErrors)) lease.receiptErrors = opts.receiptErrors;
    lease.events.push({
      type: 'release', at: new Date(now).toISOString(),
      reason: lease.releaseReason, outcome: lease.outcome,
      ...(opts.extra && typeof opts.extra === 'object' ? { detail: opts.extra } : {}),
    });
    writeRunSnapshot(key, lease);
    const auditKind = lease.releaseReason === 'lease-expired' ? 'lease-timeout' : (lease.releaseReason === 'grace-timeout' ? 'delegation-grace-timeout' : null);
    if (auditKind) {
      auditLease(key, auditKind, {
        leaseId: id, roleId: lease.roleId, toolName: lease.toolName, chapter: lease.chapter,
        runId: lease.runId, interrupted: timedOut,
      });
    }
    return true;
  }

  /** 主动取消（作者 /inkwell-cancel 或 bridge op）：按 runId / chapter / 全量释放匹配租约并尝试中断。 */
  cancel(projectRoot = null, { chapter = null, runId = null, all = false } = {}) {
    const released = [];
    const wantRun = runId !== null && runId !== undefined && runId !== '' ? String(runId) : null;
    for (const [key, state] of this.states) {
      if (projectRoot && path.resolve(projectRoot) !== key) continue;
      for (const lease of [...state.leases.values()]) {
        if (wantRun && lease.runId !== wantRun && lease.childRunId !== wantRun && lease.id !== wantRun) continue;
        if (!wantRun && chapter !== null && lease.chapter !== chapter) continue;
        if (!wantRun && chapter === null && !all) continue;
        const leased = { ...lease };
        try { this.#interrupt(leased); } catch { /* ignore */ }
        if (this.release(key, lease.id, { reason: 'user-interrupt', outcome: 'interrupted' })) {
          released.push(lease.id);
          auditLease(key, 'user-interrupt', { leaseId: lease.id, roleId: lease.roleId, toolName: lease.toolName, chapter: lease.chapter, runId: lease.runId });
        }
      }
    }
    return released;
  }

  /** 列出活跃租约（按项目根过滤；不提供则列全部）。 */
  list(projectRoot = null) {
    const key = projectRoot ? path.resolve(projectRoot) : null;
    const out = [];
    for (const [stateKey, state] of this.states) {
      if (key && stateKey !== key) continue;
      this.#expireLeaseTimers(state, stateKey, Date.now());
      for (const lease of state.leases.values()) {
        out.push({
          id: lease.id, projectRoot: stateKey, roleId: lease.roleId, toolName: lease.toolName,
          chapter: lease.chapter, state: lease.state, acquiredAt: lease.acquiredAt, until: lease.until,
          runId: lease.runId, childRunId: lease.childRunId, parentSessionId: lease.parentSessionId,
          contractInjected: lease.contractInjected,
        });
      }
    }
    return out;
  }
}

/** 读取项目留痕：per-run 档案（runs/）与历史兼容文件，按取得时间倒序截取。 */
export function listDelegationRuns(projectRoot, { limit = 50 } = {}) {
  const workDir = path.join(inkwellPaths(projectRoot).work, 'delegations');
  const out = [];
  const collect = (dir, legacy) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, e.name), 'utf8'));
        if (!parsed || typeof parsed !== 'object') continue;
        out.push({
          id: parsed.id || e.name.replace(/\.json$/, ''),
          legacy,
          projectRoot: parsed.projectRoot || path.resolve(projectRoot),
          roleId: parsed.roleId || null,
          toolName: parsed.toolName || null,
          chapter: parsed.chapter ?? null,
          state: parsed.state || (legacy ? 'legacy' : 'unknown'),
          acquiredAt: parsed.acquiredAt || parsed.at || null,
          releasedAt: parsed.releasedAt || null,
          durationMs: parsed.durationMs ?? null,
          releaseReason: parsed.releaseReason || null,
          outcome: parsed.outcome || null,
          runId: parsed.runId || null,
          childRunId: parsed.childRunId || null,
          parentSessionId: parsed.parentSessionId || null,
          contractInjected: parsed.contractInjected ?? null,
          contractBlockBytes: parsed.contractBlockBytes ?? null,
          memoryBlockBytes: parsed.memoryBlockBytes ?? null,
          promptBytes: parsed.promptBytes ?? null,
          genreStyle: parsed.genreStyle || null,
          receiptValid: parsed.receiptValid ?? null,
          receiptErrors: Array.isArray(parsed.receiptErrors) ? parsed.receiptErrors : [],
          events: Array.isArray(parsed.events) ? parsed.events : [],
        });
      } catch { /* 损坏留痕跳过 */ }
    }
  };
  collect(path.join(workDir, 'runs'), false);
  collect(workDir, true);
  out.sort((a, b) => String(b.acquiredAt || '').localeCompare(String(a.acquiredAt || '')));
  return out.slice(0, limit);
}
