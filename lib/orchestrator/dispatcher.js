/**
 * 派单器：把工作包给角色子代理。角色隔离在配置层完成（preset 的 plugins 列表 + toolName + allowedAgentPresets）；
 * 这里负责契约前置校验、启动退避、并发闸（默认 2）、超时回收、回执 schema/stopReason 校验与失败抛出。
 * 模型路由默认继承宿主当前会话（仅显式 job.agentOptions / config.subagentModelOverrides 才覆盖）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { validateJsonSchema } from '../subagent/json-schema.js';
import { supportsOutputSchema } from '../subagent/capabilities.js';
import { CONTRACTS_DIR, ROLE_PRESETS, readContract, validateContract, buildContractDispatchBlock } from './contracts.js';

export const DEFAULT_MAX_PARALLEL = 2;

/** 子代理名：1–32 位小写字母/数字/连字符，首字母为字母，lead 为根保留名。 */
export function isValidSubagentName(name) {
  return typeof name === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(name) && name !== 'lead';
}

/** 声明表（写手申报的产出结构）。 */
export function buildOutputSchema(contract) {
  const out = (contract && contract.output_contract) || {};
  const properties = {};
  const required = [];
  const add = (key, schema, description) => { properties[key] = { ...schema, description }; required.push(key); };
  if (out.summary_max_chars) add('summary', { type: 'string' }, `交付摘要，≤${out.summary_max_chars} 字`);
  if (Array.isArray(out.files) && out.files.length > 0) add('files', { type: 'array', items: { type: 'string' } }, `本次产出的文件路径：${out.files.join('、')}`);
  if (Array.isArray(out.required_sections) && out.required_sections.length > 0) {
    add('sections', {
      type: 'object',
      properties: Object.fromEntries(out.required_sections.map((s) => [s, { type: 'string' }])),
      additionalProperties: true,
    }, `必须包含的小节：${out.required_sections.join('、')}`);
  }
  properties.pending_decisions = { type: 'array', items: { type: 'string' }, description: '待作者裁决项（无则留空数组）' };
  properties.findings = {
    type: 'array',
    description: '审校发现（只登记，不自批）',
    items: {
      type: 'object',
      additionalProperties: true,
      required: ['severity', 'category', 'location', 'issue', 'fix'],
      properties: Object.fromEntries(['severity', 'category', 'location', 'evidence', 'issue', 'fix'].map((k) => [k, { type: 'string' }])),
    },
  };
  return { type: 'object', properties, required, additionalProperties: true };
}

/** 版本矩阵：DSH 0.3.0-rc.4/rc.5 仍有 SubagentStartRequest.outputSchema，0.4.0-rc.1/rc.2 移除；运行期不猜版本，仅 capabilities.outputSchema === true 传原生 schema，否则回退尾注 + 本地严格校验。 */

/** ContentBlock[] | string → 纯文本 */
export function contentBlocksToText(output) {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return '';
  return output
    .map((b) => (typeof b === 'string' ? b : (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : '')))
    .filter(Boolean)
    .join('\n');
}

const jsonFences = (src) => [...src.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]);
const parseJsonObject = (s) => {
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
};

/** 从一段自然语言里提取最后一个可解析的 JSON 对象（支持 ```json 代码块与裸对象）。 */
export function extractJsonObject(text) {
  const src = String(text || '');
  if (!src.trim()) return null;
  const blocks = jsonFences(src);
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const hit = parseJsonObject(blocks[i].trim()) || pickLargestObject(scanJsonObjects(blocks[i]));
    if (hit) return hit;
  }
  return pickLargestObject(scanJsonObjects(src));
}

function pickLargestObject(candidates) {
  let best = null;
  let bestLen = -1;
  for (const cand of candidates) {
    const value = cand.length > bestLen ? parseJsonObject(cand) : null;
    if (value) { best = value; bestLen = cand.length; }
  }
  return best;
}

/** 按括号配对扫描所有顶层 JSON 对象文本（正确跳过字符串内的括号与转义）。 */
function scanJsonObjects(s) {
  const out = [];
  for (let start = s.indexOf('{'); start !== -1; start = s.indexOf('{', start + 1)) {
    let depth = 0; let inString = false; let escape = false;
    for (let i = start; i < s.length; i += 1) {
      const ch = s[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}' && --depth === 0) { out.push(s.slice(start, i + 1)); break; }
    }
  }
  return out;
}

function collectSchemaCandidates(text) {
  const out = [];
  const seen = new Set();
  const push = (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return;
    let key; try { key = JSON.stringify(v); } catch { return; }
    if (!seen.has(key)) { seen.add(key); out.push(v); }
  };
  const src = String(text || '');
  if (!src.trim()) return out;
  const blocks = jsonFences(src);
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    push(parseJsonObject(blocks[i].trim()));
    for (const raw of [...scanJsonObjects(blocks[i])].reverse()) push(parseJsonObject(raw));
  }
  push(extractJsonObject(src));
  for (const raw of [...scanJsonObjects(src)].reverse()) push(parseJsonObject(raw));
  return out;
}

/** 根据 outputSchema 生成给子代理看的「回执格式」尾注（替代未开启的原生 outputSchema 校验）。 */
export function buildReturnFormatNote(schema) {
  if (!schema || typeof schema !== 'object') return '';
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const keys = Object.keys(props);
  if (keys.length === 0) return '';
  const lines = ['【回执格式】完成全部工作后，最后一条消息只输出一个 JSON 对象（可在 ```json 代码块内），不要附加其它文字：'];
  for (const key of keys) {
    const p = props[key] || {};
    lines.push(`- ${key}（${p.type || 'any'}，${required.includes(key) ? '必填' : '选填'}）${p.description ? `：${p.description}` : ''}`);
  }
  lines.push('若某字段确实无内容：字符串填 ""，数组填 []。不要编造未实际产出的文件路径。');
  return lines.join('\n');
}

/** 解析并校验子代理回执：stopReason 必须为 completed（旧本地直调带 structured 除外），并按 outputSchema 严格校验。 */
export function parseSubagentResult(result, { outputSchema = null, requiredFindingsSchema = null } = {}) {
  if (!result || typeof result !== 'object') {
    return { ok: false, errorCode: ErrorCodes.SUBAGENT_INCOMPLETE, structured: null, text: null, stopReason: 'no-result', diagnostic: null, diagnosticText: '子代理无回执结果' };
  }
  const legacyStructured = result.structured && typeof result.structured === 'object' && !Array.isArray(result.structured) ? result.structured : null;
  const text = contentBlocksToText(result.output) || (typeof result.text === 'string' ? result.text : '') || (legacyStructured ? JSON.stringify(legacyStructured) : '');
  const stopReason = result.stopReason !== undefined && result.stopReason !== null ? result.stopReason : (legacyStructured ? 'completed' : 'unknown');
  const base = { text: text || null, stopReason, diagnostic: result.diagnostic ?? null };
  if (stopReason !== 'completed') {
    return { ok: false, errorCode: ErrorCodes.SUBAGENT_INCOMPLETE, structured: null, ...base, errors: [`子代理未正常完成（stopReason=${String(stopReason)}），拒绝采纳回执`] };
  }
  if (outputSchema && typeof outputSchema === 'object') {
    const candidates = legacyStructured ? [legacyStructured, ...collectSchemaCandidates(text)] : collectSchemaCandidates(text);
    let bestErrors = null;
    for (const cand of candidates) {
      const errs = validateJsonSchema(cand, outputSchema);
      if (errs.length === 0 && requiredFindingsSchema) {
        if (!Array.isArray(cand.findings)) errs.push('$.findings 缺失或不是数组');
        else cand.findings.forEach((item, idx) => errs.push(...validateJsonSchema(item, requiredFindingsSchema, `$.findings[${idx}]`)));
      }
      if (errs.length === 0) return { ok: true, structured: cand, ...base };
      if (!bestErrors || errs.length < bestErrors.length) bestErrors = errs;
    }
    return { ok: false, errorCode: ErrorCodes.SUBAGENT_SCHEMA_MISMATCH, structured: null, ...base, errors: bestErrors || ['未找到符合 outputSchema 的 JSON 回执'] };
  }
  return { ok: true, structured: legacyStructured || (text ? extractJsonObject(text) : null), ...base };
}

function isActivationLimitError(err) {
  return Boolean(err) && (err.code === 'ACTIVATION_LIMIT_REACHED' || (err.details && err.details.code === 'ACTIVATION_LIMIT_REACHED')
    || /ACTIVATION_LIMIT_REACHED/.test(String(err.message || '')));
}

function resolveSubagentName(job) {
  if (job.name !== undefined && job.name !== null) {
    if (!isValidSubagentName(job.name)) {
      throw new InkwellError(ErrorCodes.SUBAGENT_FAILED, `子代理名非法：${job.name}`, { hint: '1–32 位小写字母/数字/连字符，首字母为字母，且不能是 lead。' });
    }
    return job.name;
  }
  if (!job.namePrefix) return null;
  const rand = Math.random().toString(36).slice(2, 8).toLowerCase().replace(/[^a-z0-9]/g, '0');
  const raw = `${String(job.namePrefix).toLowerCase().replace(/[^a-z0-9-]/g, '-')}-c${job.chapter || 'x'}-${rand}`.replace(/^[^a-z]+/, 'a');
  const cand = raw.slice(0, 32);
  return isValidSubagentName(cand) ? cand : null;
}

/** 派单器：ctx = { subagents, parent, signal, maxParallel=2, timeoutMs=600000, sleep, config, provider, contractsDir } */
export class Dispatcher {
  constructor(ctx = {}) {
    this.subagents = ctx.subagents || null;
    this.parent = ctx.parent || null;
    this.signal = ctx.signal || new AbortController().signal;
    this.maxParallel = ctx.maxParallel ?? (ctx.config && ctx.config.maxParallel) ?? DEFAULT_MAX_PARALLEL;
    this.timeoutMs = ctx.timeoutMs ?? (ctx.config && ctx.config.subagentTimeoutMs) ?? 600000;
    this.config = ctx.config || {};
    this.provider = ctx.provider || this.config.subagentProvider || 'spawn';
    this.contractsDir = ctx.contractsDir || CONTRACTS_DIR;
    this.sleep = typeof ctx.sleep === 'function' ? ctx.sleep : ((ms) => new Promise((r) => { setTimeout(r, ms); }));
    this.active = 0; this.queue = [];
    this.chapterLocks = new Map(); this.degraded = !this.subagents;
  }
  /** 能力探测：宿主是否提供 subagents 运行时。 */
  get available() {
    return Boolean(this.subagents && typeof this.subagents.startActivation === 'function');
  }
  /** 并发占用观测（宿主提供则用宿主的，并补齐 running/occupied/limit）。 */
  capacity() {
    if (this.available && typeof this.subagents.capacityOf === 'function' && this.parent) {
      try {
        const c = this.subagents.capacityOf(this.parent);
        if (c && typeof c === 'object') {
          const occ = Number(c.running ?? c.occupied ?? this.active);
          return { ...c, running: occ, occupied: occ, limit: Number(c.limit ?? this.maxParallel), source: c.source || 'host' };
        }
      } catch { /* 观测失败不致命 */ }
    }
    return { running: this.active, occupied: this.active, limit: this.maxParallel, source: 'dispatcher' };
  }
  async acquire() {
    if (this.active < this.maxParallel) { this.active += 1; return; }
    await new Promise((resolve) => { this.queue.push(resolve); });
  }
  release() {
    const next = this.queue.shift();
    if (next) next();
    else this.active = Math.max(0, this.active - 1);
  }
  /** 同一章节同一时刻只允许一个写手激活。 */
  async withChapterLock(chapter, fn) {
    const key = String(chapter);
    while (this.chapterLocks.has(key)) await this.chapterLocks.get(key);
    let release; const gate = new Promise((resolve) => { release = resolve; });
    this.chapterLocks.set(key, gate);
    try { return await fn(); } finally { this.chapterLocks.delete(key); release(); }
  }
  _resolveContract(job) {
    let contract = job.contract;
    if (contract === undefined && job.role) {
      const file = path.join(this.contractsDir, `${job.role}.contract.yaml`);
      if (fs.existsSync(file)) contract = readContract(file);
    }
    const errors = [];
    if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
      errors.push(`缺少角色契约文件（角色 ${job.role || '(未指定)'}）`);
    } else {
      const expectedRole = job.role && Object.prototype.hasOwnProperty.call(ROLE_PRESETS, job.role) ? job.role : null;
      errors.push(...validateContract(contract, expectedRole));
      if (job.preset && contract.preset && job.preset !== contract.preset) errors.push(`派单 preset（${job.preset}）与角色契约 preset（${contract.preset}）不一致`);
    }
    if (errors.length > 0) {
      throw new InkwellError(ErrorCodes.CONTRACT_INVALID, `角色契约校验未通过，已拒绝派单：${errors.join('；')}`, { role: job.role || null, errors });
    }
    return contract;
  }
  /** 派一个角色：job = { role, preset, name, namePrefix, label, taskPackage, cwd, outputSchema, chapter, ... } */
  async dispatch(job = {}) {
    const contract = this._resolveContract(job);
    if (!this.available) {
      throw new InkwellError(ErrorCodes.SUBAGENT_FAILED, '宿主未提供 subagents 运行时，无法派单', {
        role: job.role, hint: '检查 subagent provider/preset 是否挂载，或由作者手动切换会话模型后重试。',
      });
    }
    const resolvedName = resolveSubagentName(job);
    const run = async () => {
      await this.acquire();
      try {
        if (this.signal && this.signal.aborted) {
          throw new InkwellError(ErrorCodes.SUBAGENT_FAILED, '派单前调用已被中止（signal.aborted）', { role: job.role });
        }
        const schema = job.outputSchema || null;
        const provider = job.provider || this.provider || 'spawn';
        const agentPreset = job.preset || contract.preset || ROLE_PRESETS[job.role] || undefined;
        const useNativeSchema = Boolean(schema) && supportsOutputSchema(this.subagents, provider);
        const contractBlock = buildContractDispatchBlock(contract, { projectRoot: job.cwd && path.isAbsolute(job.cwd) ? job.cwd : undefined });
        const handoff = typeof job.handoffNote === 'string' && job.handoffNote.trim() ? job.handoffNote : '';
        const note = (useNativeSchema || handoff) ? '' : (typeof job.formatNote === 'string' && job.formatNote.trim() ? job.formatNote : buildReturnFormatNote(schema));
        const promptText = [contractBlock, job.taskPackage || '', ...(handoff ? [handoff] : []), ...(note ? [note] : [])].join('\n\n');
        const req = {
          provider, label: job.label || `${job.role || 'role'} 任务`, agentPreset, cwd: job.cwd,
          delivery: 'caller', parent: this.parent, signal: this.signal, prompt: [{ type: 'text', text: promptText }],
        };
        if (resolvedName) req.name = resolvedName;
        if (useNativeSchema) req.outputSchema = schema;
        const agentOptions = job.agentOptions || (job.role && this.config.subagentModelOverrides && this.config.subagentModelOverrides[job.role]) || null;
        if (agentOptions && typeof agentOptions === 'object' && Object.keys(agentOptions).length > 0) req.agentOptions = { ...agentOptions };
        const maxRetries = Number.isInteger(job.maxRetries) ? job.maxRetries : 3;
        let activation = null;
        for (let attempt = 0; ; attempt += 1) {
          try {
            activation = await this.subagents.startActivation(req);
            break;
          } catch (err) {
            if (isActivationLimitError(err) && attempt < maxRetries && !(this.signal && this.signal.aborted)) {
              await this.sleep(500 * (2 ** attempt) + Math.floor(Math.random() * 100));
              continue;
            }
            if (err instanceof InkwellError) throw err;
            throw new InkwellError(ErrorCodes.SUBAGENT_FAILED, `启动子代理失败：${err && err.message ? err.message : String(err)}`, {
              role: job.role, provider, causeCode: err && err.code ? err.code : null,
            });
          }
        }
        const timeoutMs = Number(job.timeoutMs ?? this.timeoutMs);
        let timer = null;
        const timeoutPromise = new Promise((_, reject) => {
          if (!(timeoutMs > 0 && Number.isFinite(timeoutMs))) return;
          timer = setTimeout(() => {
            reject(new InkwellError(ErrorCodes.SUBAGENT_TIMEOUT, `子代理执行超时（${timeoutMs}ms）：${job.role}`, { role: job.role, timeoutMs }));
          }, timeoutMs);
          if (timer && typeof timer.unref === 'function') timer.unref();
        });
        try {
          const result = await Promise.race([Promise.resolve(activation && activation.result), timeoutPromise]);
          const parsed = parseSubagentResult(result, { outputSchema: schema, requiredFindingsSchema: job.requiredFindingsSchema || null });
          if (!parsed.ok) {
            throw new InkwellError(parsed.errorCode || ErrorCodes.SUBAGENT_FAILED, `子代理回执未通过校验（${job.role}）：${(parsed.errors || [parsed.stopReason]).join('；')}`, {
              role: job.role, stopReason: parsed.stopReason, errors: parsed.errors || [], diagnostic: parsed.diagnostic,
            });
          }
          return {
            ok: true, role: job.role, name: resolvedName || (result && result.name) || null,
            structured: parsed.structured, text: parsed.text, stopReason: parsed.stopReason, diagnostic: parsed.diagnostic,
          };
        } catch (err) {
          if (err && err.code === ErrorCodes.SUBAGENT_TIMEOUT) {
            try { if (activation && typeof activation.dispose === 'function') await activation.dispose(); } catch { /* ignore */ }
          }
          throw err;
        } finally {
          if (timer) clearTimeout(timer);
        }
      } finally {
        this.release();
      }
    };
    if (job.chapter !== undefined && job.chapter !== null) return this.withChapterLock(job.chapter, run);
    return run();
  }
  /** 并行派多个角色（评审环节：continuity + lint）。 */
  async dispatchParallel(jobs) {
    const results = await Promise.allSettled(jobs.map((job) => this.dispatch(job)));
    return results.map((r, i) => ({
      job: jobs[i], ok: r.status === 'fulfilled', value: r.status === 'fulfilled' ? r.value : null, error: r.status === 'rejected' ? r.reason : null,
    }));
  }
}
