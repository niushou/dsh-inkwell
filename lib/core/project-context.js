/**
 * 会话项目根绑定、角色解析与工具访问判定（宿主无关，纯函数/显式 runtime 注入）。
 *
 * 关键安全规则：
 *   · exec.agent 存在（真实模型调用）时，角色只能由 preset 服务按 session 解析，
 *     绝不采信 exec.agentPreset / exec.preset / args.roleId 等可伪造字段。
 *   · 会话首次绑定 canonical 项目根后，后续 args.projectRoot 若提供必须 realpath 位于绑定根内；
 *     纯单测（无 exec.agent、无 sessionKey）允许显式 projectRoot。
 *   · read 类工具不套写白名单；write 类工具检查全部目标路径（含 apply_patch 多文件）；
 *     shell 命令检查 `inkwell.mjs ack|promote|commit|init|config`、acks.json/快照/候选稿引用与真相源重定向。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG, normalizeConfig } from './config.js';
import { ErrorCodes, InkwellError } from './errors.js';
import { assertRealInside, isInside, resolveRealPath, toPosix } from './fs-safe.js';
import { classifyWriteTarget, truthSourceDirs } from './paths.js';
import {
  CONTROL_DIRS,
  TRUTH_SOURCE_FILES,
  canRoleRawFsWrite,
  canRoleReadPath,
  classifyControlTarget,
  isKnownRole,
  isProtectedControlFile,
} from './role-policy.js';

const objectIds = new WeakMap();
let nextObjectId = 1;

export function validatePluginConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG, k) && v !== undefined && v !== null) {
      out[k] = normalizeConfig({ [k]: v })[k];
    }
  }
  return out;
}

/**
 * 读取可选 Cordis 服务：真实 Context Proxy 只能通过 ctx.get() 取可选服务；
 * 普通单测 mock 可能没有 get()，才兼容直接属性。直接读取未注入属性在真实宿主会抛错，
 * 因此这里的属性回退仅在没有 get 方法时使用，或作为 ctx.get 返回 undefined 的兼容兜底。
 */
export function optionalService(ctx, serviceName) {
  if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) return null;
  try {
    if (typeof ctx.get === 'function') {
      const got = ctx.get(serviceName);
      if (got !== undefined && got !== null) return got;
    }
  } catch { /* 可选服务读取失败按不可用处理 */ }
  try {
    const direct = ctx[serviceName];
    return direct === undefined ? null : direct;
  } catch {
    return null;
  }
}

/**
 * 与宿主 dsh-skill-filesystem 对齐的技能根集合（realpath 去重）：
 * `$DSH_HOME/skills`、`$DSH_AGENTS_HOME/skills`、项目 `.dsh/skills` 与 `.agents/skills`、
 * 兼容本地 story-skills 检出根，并追加宿主 skills 服务可发现的运行时根与调用方显式提供的根。
 */
export function collectSkillRoots({ ctx = null, runtime = null, projectRoot = null, extraRoots = [] } = {}) {
  const home = process.env.USERPROFILE || process.env.HOME || process.cwd();
  const candidates = [];
  const dshHome = (runtime && runtime.dshHome) || process.env.DSH_HOME || path.join(home, '.dsh');
  candidates.push(path.join(dshHome, 'skills'));
  const agentsHome = process.env.DSH_AGENTS_HOME || path.join(home, '.agents');
  candidates.push(path.join(agentsHome, 'skills'));
  candidates.push(path.join(agentsHome, 'skills-sources', 'story-skills-main', 'skills'));
  const root = projectRoot || (runtime && runtime.lastRoot) || null;
  if (root) {
    candidates.push(path.join(path.resolve(root), '.dsh', 'skills'));
    candidates.push(path.join(path.resolve(root), '.agents', 'skills'));
  }
  try {
    const skills = optionalService(ctx, 'skills');
    if (skills) {
      if (typeof skills.listRoots === 'function') {
        const list = skills.listRoots();
        if (Array.isArray(list)) for (const r of list) if (typeof r === 'string') candidates.push(r);
      }
      if (Array.isArray(skills.roots)) for (const r of skills.roots) if (typeof r === 'string') candidates.push(r);
      if (typeof skills.resourceBase === 'string') candidates.push(skills.resourceBase);
      if (skills.layers && skills.layers.global && skills.layers.global.providers) {
        const providers = skills.layers.global.providers;
        const iter = typeof providers.values === 'function' ? providers.values() : [];
        for (const p of iter) {
          if (!p || typeof p !== 'object') continue;
          for (const r of [p.resourceBase, p.root, ...(Array.isArray(p.roots) ? p.roots : [])]) {
            if (typeof r === 'string') candidates.push(r);
          }
        }
      }
    }
  } catch { /* 宿主 skills 服务不可用时仍按默认根工作 */ }
  for (const r of extraRoots || []) if (typeof r === 'string') candidates.push(r);
  const out = [];
  const seen = new Set();
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.trim()) continue;
    const abs = path.resolve(c);
    let real = abs;
    try { real = resolveRealPath(abs); } catch { /* 不存在的根按词法路径去重 */ }
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(abs);
  }
  return out;
}

/** 当前根是否是 Inkwell story 项目（守卫仅在 story 项目内生效，避免干扰其它仓库）。 */
export function isInkwellProjectRoot(root) {
  if (!root) return false;
  try {
    const r = path.resolve(root);
    return fs.existsSync(path.join(r, 'story.md'))
      || fs.existsSync(path.join(r, '墨井', 'config.json'))
      || fs.existsSync(path.join(r, '墨井', 'audit', 'acks.json'))
      || fs.existsSync(path.join(r, '.inkwell', 'staging'));
  } catch {
    return false;
  }
}

export function toolNameOf(exec) {
  if (!exec || typeof exec !== 'object') return '';
  const direct = exec.name || exec.toolName || (exec.tool && exec.tool.name) || (exec.definition && exec.definition.name);
  if (typeof direct === 'string') return direct;
  if (typeof direct === 'function') return '';
  return '';
}

export function execArgsOf(exec) {
  if (!exec || typeof exec !== 'object') return {};
  const args = exec.arguments || exec.args || exec.input;
  return args && typeof args === 'object' && !Array.isArray(args) ? args : (typeof exec.input === 'string' ? { patch: exec.input } : {});
}

export function classifyToolKind(name) {
  const n = String(name || '').toLowerCase();
  if (!n || n.startsWith('inkwell_')) return 'other';
  if (/^(bash|shell|pwsh|powershell|cmd|exec|execute|run_command|run_shell|terminal|subprocess)$/.test(n)) return 'shell';
  if (/^(read|read_file|cat|ls|list|list_dir|glob|grep|search|find|view|head|tail|get_file)$/.test(n) || /^read_/.test(n)) return 'read';
  if (/^(write|edit|multiedit|apply_patch|write_file|edit_file|create|append|notebook_edit|str_replace|str_replace_editor|replace|save_file)$/.test(n)
    || /^(write|edit|create|append)_/.test(n)
    || /(delete|remove|move|rename|patch|truncate|chmod|copy)(_file|_files|_path|_paths)?$/.test(n)) return 'write';
  return 'other';
}

function asRoleId(v) {
  if (!v) return null;
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'object') return asRoleId(v.id || v.name || v.presetId);
  return null;
}

/** 角色解析核心：exec.agent 存在时只走 preset 服务，绝不读可伪造的 exec.agentPreset/preset。 */
export function resolveRoleIdCore(exec, service = null) {
  if (!exec || typeof exec !== 'object') return null;
  const agent = exec.agent && typeof exec.agent === 'object' ? exec.agent : null;
  if (!agent) {
    const direct = asRoleId(exec.agentPreset) || asRoleId(exec.preset) || asRoleId(exec.agentPresetId);
    if (direct) return direct;
  }
  if (service) {
    const session = (agent && (agent.session || agent.sessionId)) || exec.session || null;
    if (session && typeof service.presetForSession === 'function') {
      try {
        const found = asRoleId(service.presetForSession(session));
        if (found) return found;
      } catch { /* 服务差异，继续探测 remoteComposedPreset */ }
    }
    // 真实 registry 提供同步 composedPreset(ctx)；优先用它，避免把 remoteComposedPreset 的
    // Promise 当成角色对象（旧实现对 Promise 调 asRoleId 恒得 null）。
    if (agent && agent.ctx && typeof service.composedPreset === 'function') {
      try {
        const found = asRoleId(service.composedPreset(agent.ctx));
        if (found) return found;
      } catch { /* 继续兼容旧服务 */ }
    }
    if (agent && typeof service.remoteComposedPreset === 'function') {
      try {
        const found = asRoleId(service.remoteComposedPreset(agent));
        // 仅接受同步返回值；Promise 由 downlevel 兼容层忽略（真正的异步回退交由同步 API）。
        if (found && typeof found.then !== 'function') return found;
      } catch { /* ignore */ }
    }
  }
  return null;
}

export function resolveSessionRole(exec, ctx = null, presetService = null) {
  const service = presetService || optionalService(ctx, 'agentPresets') || null;
  return resolveRoleIdCore(exec, service);
}

export function resolveEffectiveRoleId(exec, args = {}, ctx = null, presetService = null) {
  const resolved = resolveSessionRole(exec, ctx, presetService);
  if (exec && exec.agent) return resolved; // 模型调用绝不采信 args.roleId
  return resolved || (args && typeof args.roleId === 'string' ? args.roleId : null) || null;
}

export function sessionKeyOf(exec) {
  if (!exec || typeof exec !== 'object') return null;
  const agent = exec.agent && typeof exec.agent === 'object' ? exec.agent : null;
  const session = (agent && agent.session) || exec.session || null;
  if (session) {
    if (typeof session === 'string') return `s:${session}`;
    if (typeof session === 'object') {
      if (session.id !== undefined && session.id !== null) return `s:${String(session.id)}`;
      if (session.sessionId !== undefined && session.sessionId !== null) return `s:${String(session.sessionId)}`;
      if (!objectIds.has(session)) objectIds.set(session, `obj-${nextObjectId++}`);
      return objectIds.get(session);
    }
  }
  if (agent && agent.sessionId !== undefined && agent.sessionId !== null) return `s:${String(agent.sessionId)}`;
  if (exec.sessionId !== undefined && exec.sessionId !== null) return `s:${String(exec.sessionId)}`;
  return null;
}

export function sessionCwdOf(exec, ctx = null) {
  const agent = exec && exec.agent && typeof exec.agent === 'object' ? exec.agent : null;
  const session = agent && agent.session && typeof agent.session === 'object' ? agent.session : null;
  // 宿主当前工作目录由 workingDirectory 投影维护；header.cwd 只是创建时的原始项目目录。
  // 两者都优先于任何进程级 cwd。真实 Cordis 上绝不能直接读 ctx.cwd（未 inject 会抛错）。
  let liveCwd = null;
  const workingDirectory = optionalService(ctx, 'workingDirectory');
  if (workingDirectory && session && typeof workingDirectory.get === 'function') {
    try {
      const value = workingDirectory.get(session);
      if (typeof value === 'string' && value.trim()) liveCwd = value;
    } catch { /* 投影不可用时回退到 header/旧字段 */ }
  }
  const sessionHeader = session && session.header && typeof session.header === 'object' ? session.header : null;
  const execSession = exec && exec.session && typeof exec.session === 'object' ? exec.session : null;
  const execHeader = execSession && execSession.header && typeof execSession.header === 'object' ? execSession.header : null;
  const candidates = [
    liveCwd,
    sessionHeader && sessionHeader.cwd,
    session && session.cwd,
    agent && agent.cwd,
    execHeader && execHeader.cwd,
    execSession && execSession.cwd,
    exec && exec.cwd,
    // 兼容无 ctx.get 的旧 mock；真实 Cordis 的 ctx.get 已在上方提供 workingDirectory。
    ctx && typeof ctx.get !== 'function' ? ctx.cwd : null,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return path.resolve(c);
  }
  return null;
}

export function canonicalRoot(targetRoot, { mustExist = false } = {}) {
  const abs = path.resolve(targetRoot);
  if (mustExist) return assertRealInside(abs, abs, { allowNonExistent: false });
  try {
    return resolveRealPath(abs);
  } catch {
    return abs;
  }
}

function touchMapEntry(map, key, value, maxSize = 256) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

/**
 * 解析模型工具实际使用的项目根（会话绑定 + realpath 防跨项目/防链接逃逸）。
 * @param {object} args
 * @param {object} exec
 * @param {object} runtime 插件实例闭包 runtime（含 sessionBindings: Map）
 */
export function resolveToolProjectRoot(args = {}, exec = {}, runtime = null, ctx = null) {
  const key = sessionKeyOf(exec);
  const cwd = sessionCwdOf(exec, ctx);
  const rawProjectRoot = args && args.projectRoot !== undefined && args.projectRoot !== null && String(args.projectRoot).trim() !== ''
    ? String(args.projectRoot)
    : null;

  if (key && runtime && runtime.sessionBindings instanceof Map) {
    const existingBound = runtime.sessionBindings.get(key);
    if (existingBound) {
      // 会话实时工作目录优先：若宿主把会话切到另一故事项目，更新绑定而不是沿用旧根。
      if (cwd && !rawProjectRoot && path.resolve(cwd) !== path.resolve(existingBound)) {
        let liveBound = null;
        try { liveBound = canonicalRoot(cwd, { mustExist: true }); } catch { /* 保持旧绑定 */ }
        if (liveBound && isInkwellProjectRoot(liveBound)) {
          runtime.sessionBindings.set(key, liveBound);
          return liveBound;
        }
      }
      if (rawProjectRoot) {
        const candAbs = path.isAbsolute(rawProjectRoot) ? path.resolve(rawProjectRoot) : path.resolve(cwd || existingBound, rawProjectRoot);
        const candReal = resolveRealPath(candAbs);
        if (!isInside(candReal, existingBound)) {
          throw new InkwellError(ErrorCodes.PATH_DENIED, `参数 projectRoot（${candReal}）越出当前会话已绑定的项目根（${existingBound}），拒绝跨项目访问`, {
            boundRoot: existingBound,
            requested: candReal,
          });
        }
        return assertRealInside(existingBound, candReal, { allowNonExistent: false });
      }
      return existingBound;
    }
    const initialAbs = rawProjectRoot
      ? (path.isAbsolute(rawProjectRoot) ? path.resolve(rawProjectRoot) : path.resolve(cwd || process.cwd(), rawProjectRoot))
      : (cwd || path.resolve(process.cwd()));
    if (exec && exec.agent && rawProjectRoot && cwd) {
      try {
        assertRealInside(cwd, initialAbs, { allowNonExistent: false });
      } catch (err) {
        throw new InkwellError(
          ErrorCodes.PATH_DENIED,
          `参数 projectRoot（${initialAbs}）越出当前会话工作目录（${cwd}），拒绝首次调用即跨项目绑定；请先切到 story 项目会话。`,
          { sessionCwd: cwd, requested: initialAbs, cause: err && err.message ? err.message : String(err) },
        );
      }
    }
    const bound = canonicalRoot(initialAbs, { mustExist: Boolean(exec && exec.agent) });
    touchMapEntry(runtime.sessionBindings, key, bound);
    return bound;
  }

  if (rawProjectRoot) {
    return cwd && !path.isAbsolute(rawProjectRoot) ? path.resolve(cwd, rawProjectRoot) : path.resolve(rawProjectRoot);
  }
  return cwd || path.resolve(process.cwd());
}

/** 从 write/edit/apply_patch 等参数提取全部目标文件路径。 */
export function extractTargetPaths(exec) {
  const args = execArgsOf(exec);
  const found = [];
  for (const k of ['path', 'file_path', 'filePath', 'target', 'filepath', 'filename', 'notebook_path',
    'dest', 'destination', 'newPath', 'new_path', 'oldPath', 'old_path', 'sourcePath', 'source_path', 'destPath', 'dest_path']) {
    if (typeof args[k] === 'string' && args[k].trim()) found.push(args[k].trim());
  }
  if (Array.isArray(args.paths)) {
    for (const p of args.paths) if (typeof p === 'string' && p.trim()) found.push(p.trim());
  }
  if (Array.isArray(args.files)) {
    for (const item of args.files) {
      const p = item && typeof item === 'object' ? (item.path || item.file_path || item.filePath) : null;
      if (typeof p === 'string' && p.trim()) found.push(p.trim());
    }
  }
  // 真实 @deepseek-ai/dsh-tool-fs apply_patch 的参数名是 input（不是 patch）。
  // 保留旧 patch/text/diff 形状仅用于兼容历史调用/测试，宿主真实路径以 input 为准。
  const patchSources = [args.input, args.patch, args.text, args.diff];
  if (typeof exec.input === 'string') patchSources.push(exec.input);
  for (const raw of patchSources) {
    if (typeof raw !== 'string' || !raw) continue;
    const re = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$/gm;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const p = m[1].trim();
      if (p) found.push(p);
    }
    const mv = /^\*\*\*\s+Move\s+to:\s*(.+)$/gm;
    while ((m = mv.exec(raw)) !== null) {
      const p = m[1].trim();
      if (p) found.push(p);
    }
    const diffRe = /^(?:---|\+\+\+)\s+([ab]\/.+?)(?:\t.*)?$/gm;
    while ((m = diffRe.exec(raw)) !== null) {
      const p = m[1].replace(/^[ab]\//, '').trim();
      if (p && p !== '/dev/null') found.push(p);
    }
  }
  return [...new Set(found)];
}

function fileIdentityOf(absPath) {
  try {
    const st = fs.statSync(absPath, { bigint: true });
    if (!st.isFile()) return null;
    return { key: `${st.dev}:${st.ino}`, nlink: st.nlink };
  } catch {
    return null;
  }
}

function collectIdentityKeys(targetAbs, out, budget = { remaining: 20000 }) {
  let lstat;
  try { lstat = fs.lstatSync(targetAbs); } catch { return; }
  if (lstat.isSymbolicLink()) return;
  if (lstat.isFile()) {
    if (budget.remaining <= 0) return;
    budget.remaining -= 1;
    const id = fileIdentityOf(targetAbs);
    if (id) out.add(id.key);
    return;
  }
  if (!lstat.isDirectory()) return;
  let entries;
  try { entries = fs.readdirSync(targetAbs, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (budget.remaining <= 0) break;
    collectIdentityKeys(path.join(targetAbs, e.name), out, budget);
  }
}

/**
 * 路径型真相源守卫无法区分硬链接：同一文件对象在项目内可有第二个路径名。
 * 仅当目标本身是多链接文件（nlink > 1）时才扫描受保护目录并比较 dev/ino，避免常态开销。
 * memoryOnly=true 时仅比较 `墨井/memory`（供读守卫识别硬链接记忆别名）。
 */
function sharesIdentityWithProtected(root, absPath, { config = {}, memoryOnly = false } = {}) {
  const targetId = fileIdentityOf(absPath);
  if (!targetId || !targetId.nlink || BigInt(targetId.nlink) <= 1n) return false;
  const rootAbs = path.resolve(root);
  const identities = new Set();
  const budget = { remaining: 20000 };
  const protectedDirs = memoryOnly
    ? [path.join(rootAbs, '墨井', 'memory')]
    : [
      ...truthSourceDirs(rootAbs, (config && config.proseDir) || DEFAULT_CONFIG.proseDir),
      ...CONTROL_DIRS.map((d) => path.resolve(rootAbs, d)),
    ];
  for (const d of protectedDirs) collectIdentityKeys(d, identities, budget);
  if (!memoryOnly) {
    for (const rel of TRUTH_SOURCE_FILES) {
      const id = fileIdentityOf(path.resolve(rootAbs, rel));
      if (id) identities.add(id.key);
    }
  }
  return identities.has(targetId.key);
}

/** 写守卫用：目标是否是受保护真相源/控制文件的硬链接别名。 */
export function isProtectedFileAlias(root, absPath, config = {}) {
  return sharesIdentityWithProtected(root, absPath, { config, memoryOnly: false });
}

/**
 * 角色读守卫（供 pre-execute / guard 与 evaluateToolAccess 共用）。
 * 仅在 Inkwell story 项目且发起者为真实 Agent 时启用；对 read/glob/grep 等读取目标执行：
 *   - `墨井/memory` 一律不得 raw 读取（只能走 inkwell_memory_search 的四视投影）；
 *   - 其它路径按 ROLE_READ_SCOPE；
 *   - 目录/文件都要经过 realpath 与硬链接身份检查，避免链接别名绕过。
 */
const SKILL_READ_EXTS = new Set(['.md', '.txt', '.json', '.yaml', '.yml']);
const SECRET_SEG_RE = /^(?:\.env.*|.*(?:secret|credential|token|api[-_]?key|password).*)$/i;

/** 构造技能只读例外的实时策略（realpath 缓存，宿主服务就绪后惰性重建）。 */
export function buildSkillReadPolicy(roots, roleSkills) {
  const realRoots = new Map();
  for (const root of roots || []) {
    try { realRoots.set(root, resolveRealPath(root)); } catch { /* 不存在的根不启用 */ }
  }
  return { roots: [...realRoots.keys()], realRoots, roleSkills: roleSkills || {} };
}

/** 角色契约批准的技能参考文件只读例外（realpath 限定、扩展名白名单、禁密钥与符号链接逃逸）。 */
export function isApprovedSkillRead(abs, realAbs, roleId, skillPolicy) {
  if (!skillPolicy || !roleId || !abs || !realAbs) return false;
  const allowed = skillPolicy.roleSkills && skillPolicy.roleSkills[roleId];
  if (!Array.isArray(allowed) || allowed.length === 0) return false;
  if (!SKILL_READ_EXTS.has(path.extname(abs).toLowerCase())) return false;
  if (abs.split(/[\\/]/).some((s) => SECRET_SEG_RE.test(s))) return false;
  for (const root of skillPolicy.roots || []) {
    const realRoot = (skillPolicy.realRoots && skillPolicy.realRoots.get(root)) || root;
    if (!isInside(realAbs, realRoot) || realAbs === realRoot) continue;
    const lexRel = toPosix(path.relative(path.resolve(root), abs));
    if (lexRel.startsWith('..') || path.isAbsolute(lexRel)) return false;
    const skill = lexRel.split('/')[0];
    if (!allowed.includes(skill)) return false;
    return true;
  }
  return false;
}

export function guardReadIntent(exec, config = {}, projectRoot, ctx = null, presetService = null, skillPolicy = null) {
  if (!exec || !exec.agent) return null;
  if (classifyToolKind(toolNameOf(exec)) !== 'read') return null;
  const root = path.resolve(projectRoot || '.');
  if (!isInkwellProjectRoot(root)) return null;
  const roleId = resolveSessionRole(exec, ctx, presetService);
  if (!roleId || !isKnownRole(roleId)) {
    return `未识别发起调用的角色（${roleId || 'unknown'}），按最小权限拒绝读取项目文件；请在墨井角色 preset 会话中操作。`;
  }
  const name = toolNameOf(exec);
  const targets = extractTargetPaths(exec);
  if (targets.length === 0) {
    return `读取工具 ${name || 'read'} 未指定可读路径；项目内读取必须显式给出允许范围内的 path/file_path（禁止无路径的全项目搜索）。`;
  }
  let realRoot = root;
  try { realRoot = resolveRealPath(root); } catch { /* 回退词法根 */ }
  for (const raw of targets) {
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    let realAbs = abs;
    try { realAbs = resolveRealPath(abs); } catch { /* 目标不存在等情况下仍按词法检查 */ }
    for (const [candidateAbs, candidateRoot] of [[abs, root], [realAbs, realRoot]]) {
      const memoryDir = path.join(candidateRoot, '墨井', 'memory');
      // 目标是 memory 本身/其祖先（如项目根）时会枚举到隐藏记忆，同样拒绝；
      // 细粒度投影只能由 inkwell_memory_search 提供。
      if (isInside(candidateAbs, memoryDir) || isInside(memoryDir, candidateAbs)) {
        return `墨井/memory 不能经原始文件工具读取（${raw}）；请改用 inkwell_memory_search，按角色四视投影返回允许的记忆。`;
      }
      const inboxDir = path.join(candidateRoot, '.inkwell', 'memory-inbox');
      if (isInside(candidateAbs, inboxDir) || isInside(inboxDir, candidateAbs)) {
        return `.inkwell/memory-inbox 不能经原始文件工具读取（${raw}）；记忆提案只能由模型工具 inkwell_memory_propose 写入，并由作者显式裁决。`;
      }
      const proposalsDir = path.join(candidateRoot, '.inkwell', 'proposals');
      if (isInside(candidateAbs, proposalsDir) || isInside(proposalsDir, candidateAbs)) {
        return `.inkwell/proposals 不能经原始文件工具读写（${raw}）；方案变更只能由受控工具提案、由作者批准。`;
      }
      if (isApprovedSkillRead(abs, realAbs, roleId, skillPolicy)) continue;
      if (sharesIdentityWithProtected(candidateRoot, candidateAbs, { config, memoryOnly: false })) {
        return `目标路径 ${raw} 是受保护文件（真相源/控制文件/记忆）的硬链接别名，按 fail-closed 拒绝读取；请使用项目内正常路径。`;
      }
      if (!canRoleReadPath(candidateRoot, roleId, candidateAbs)) {
        const rel = path.relative(candidateRoot, candidateAbs).replace(/\\/g, '/') || raw;
        return `角色 ${roleId} 无权读取该路径（${rel}）；raw fs 读取仅限本角色可读范围，墨井记忆请用 inkwell_memory_search。`;
      }
    }
  }
  return null;
}

/** 从 patch 参数提取目标；无显式路径时返回空数组。 */
function shellCommandOf(exec) {
  const args = execArgsOf(exec);
  const v = args.command || args.cmd || args.script || args.input;
  return typeof v === 'string' ? v : '';
}

function resolveTargetAbs(raw, projectRoot) {
  const cleaned = String(raw || '').trim().replace(/^["']+|["']+$/g, '');
  if (!cleaned || cleaned === '/dev/null') return null;
  return path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(projectRoot, cleaned);
}

/** 提取 shell 重定向输出目标（`>`、`>>`、tee、Set-Content/Out-File -Path）。 */
export function extractShellWriteTargets(command, projectRoot) {
  const norm = String(command || '').replace(/\\/g, '/');
  const targets = [];
  const pushRaw = (raw) => {
    const abs = resolveTargetAbs(raw, projectRoot);
    if (abs) targets.push(abs);
  };
  const redirectRe = /(?:^|[^>])>>?\s*("[^"]+"|'[^']+'|[^\s|;&>]+)/g;
  let m;
  while ((m = redirectRe.exec(norm)) !== null) pushRaw(m[1]);
  const teeRe = /\btee\s+(?:-[a-z]+\s+)*("[^"]+"|'[^']+'|[^\s|;&]+)/gi;
  while ((m = teeRe.exec(norm)) !== null) pushRaw(m[1]);
  const psRe = /\b(?:Set-Content|Add-Content|Out-File)\b[^|;&]*?(?:-Path\s+|:-?path\s+)?("[^"]+"|'[^']+'|[^\s|;&-][^\s|;&]*)/gi;
  while ((m = psRe.exec(norm)) !== null) pushRaw(m[1]);
  return [...new Set(targets)];
}

/** Shell 旁路检查：返回拒绝原因字符串或 null。 */
export function guardShellCommand(command, projectRoot, { proseDir } = {}) {
  const cmd = String(command || '');
  if (!cmd.trim()) return null;
  const norm = cmd.replace(/\\/g, '/');

  if (/inkwell\.mjs["']?\s+(?:(?:--?[\w-]+)(?:=(?:"[^"]*"|'[^']*'|\S+))?\s+)*(?:ack|promote|commit|init|config)(?=\s|$|["'])/i.test(norm)) {
    return '禁止通过 shell 调用作者专属子命令（inkwell.mjs 的 ack/promote/commit/init/config 仅供作者本人在终端执行）。请改用受控工具提交，或把待放行项如实汇报给作者。';
  }

  if (/(acks\.json|\.inkwell\/versions|\.inkwell\/candidates|墨井\/ledger\/\.commit\.lock)/i.test(norm)) {
    return '禁止通过 shell 读写墨井放行凭据（acks.json）、不可变快照（.inkwell/versions）或候选区（.inkwell/candidates）。模型永不自批。';
  }

  for (const target of extractShellWriteTargets(cmd, projectRoot)) {
    const ctrl = classifyControlTarget(projectRoot, target);
    if (ctrl.blocked) return `${ctrl.reason}（shell 重定向目标被拒绝）。`;
    const cfg = { proseDir };
    const cls = classifyWriteTargetSafe(projectRoot, target, cfg);
    if (cls.blocked) {
      return `真相源目录/文件（${cls.relative}）禁止经 shell 重定向写入，只能经墨井受控工具与判定链写入（草稿请先写到 .inkwell/staging/ 并调用 inkwell_submit_chapter）。`;
    }
  }

  // 常见写动词直接指向真相源目录（rm/del/mv/cp/Remove-Item/Copy-Item 等）
  const writeVerbRe = /\b(rm|del|rmdir|mv|move|cp|copy|ren|rename|remove-item|move-item|copy-item|set-content|add-content|out-file)\b/i;
  for (const segment of norm.split(/[;&|\n]/)) {
    if (!writeVerbRe.test(segment)) continue;
    const tokens = segment.split(/\s+/).map((t) => t.replace(/^["']+|["']+$/g, '')).filter(Boolean);
    for (const tok of tokens) {
      if (tok.startsWith('-')) continue;
      const abs = resolveTargetAbs(tok, projectRoot);
      if (!abs) continue;
      if (isProtectedControlFile(projectRoot, abs)) {
        return `禁止经 shell 修改受保护控制文件（${abs}）。`;
      }
      const cls = classifyWriteTargetSafe(projectRoot, abs, { proseDir });
      if (cls.blocked) {
        return `真相源目录（${cls.relative}）禁止经 shell 写入或删除，只能经墨井受控工具写入。`;
      }
    }
  }
  return null;
}

function classifyWriteTargetSafe(projectRoot, abs, config) {
  return classifyWriteTarget(projectRoot, abs, config);
}

/**
 * 统一工具访问判定（供 pre-execute 钩子、ctx.tools.guard 终局护栏与模型工具自鉴权调用）。
 */
export function evaluateToolAccess({
  exec, config = {}, projectRoot, ctx = null, runtime = null, presetService = null, resolveRoot = null,
}) {
  const root = path.resolve(projectRoot);
  const name = toolNameOf(exec);
  if (!name || name.startsWith('inkwell_')) return { allowed: true, reason: null };

  const kind = classifyToolKind(name);
  if (kind === 'read') {
    const reason = guardReadIntent(exec, config, root, ctx, presetService);
    return reason ? { allowed: false, reason } : { allowed: true, reason: null };
  }
  if (kind === 'other') return { allowed: true, reason: null };

  if (kind === 'shell') {
    if (exec && exec.agent) {
      return {
        allowed: false,
        reason: '墨井角色会话禁止直接调用 shell/terminal 工具；请在受控工具中执行，或由作者在终端操作。',
      };
    }
    const reason = guardShellCommand(shellCommandOf(exec), root, { proseDir: config && config.proseDir });
    return reason ? { allowed: false, reason } : { allowed: true, reason: null };
  }

  // kind === 'write'
  const targets = extractTargetPaths(exec);
  const roleId = resolveSessionRole(exec, ctx, presetService);

  for (const raw of targets) {
    const abs = resolveTargetAbs(raw, root);
    if (!abs) continue;

    // 1. 真相源目录/单文件（同时检查词法路径与 realpath 目标，防项目内 symlink 指入真相源）
    const lexicalCls = classifyWriteTargetSafe(root, abs, config || {});
    let realAbs = abs;
    let realRoot = root;
    try {
      realAbs = resolveRealPath(abs);
      realRoot = resolveRealPath(root);
    } catch { /* 根不存在时退回词法判断 */ }
    const realCls = classifyWriteTargetSafe(realRoot, realAbs, config || {});
    if (lexicalCls.blocked || realCls.blocked) {
      const rel = lexicalCls.relative || realCls.relative || raw;
      return {
        allowed: false,
        reason: `真相源目录/文件（${rel}）只能经墨井工具写入：正文用 inkwell_submit_chapter，细纲用 inkwell_submit_outline，设定/角色用 inkwell_submit_setting。草稿请写到 .inkwell/staging/。`,
      };
    }

    // 2. 控制文件 / 仅事务可写目录（acks.json、config.json、versions、candidates、submitted）
    const lexicalCtrl = classifyControlTarget(root, abs);
    const ctrl = lexicalCtrl.blocked ? lexicalCtrl : classifyControlTarget(realRoot, realAbs);
    if (ctrl.blocked) {
      return { allowed: false, reason: `${ctrl.reason}。` };
    }

    // 3. 会话模型调用额外防符号链接逃逸出项目根
    if (exec && exec.agent) {
      try {
        assertRealInside(root, abs, { allowNonExistent: true });
      } catch (err) {
        return {
          allowed: false,
          reason: `目标路径经真实路径解析越出当前会话项目根或包含外部符号链接（fail-closed）：${err && err.message ? err.message : String(err)}`,
        };
      }
    }

    // 4. 角色 raw fs 写集（真相源已在上面拦截；历史委托集合 guardRoleScope 再细判）
    if (exec && exec.agent) {
      if (!roleId) {
        return {
          allowed: false,
          reason: '未识别发起调用的角色（未知角色按最小权限处理），拒绝写入项目文件；请写到会话允许的位置或由主编派发受控任务。',
        };
      }
      if (!isKnownRole(roleId)) {
        return { allowed: false, reason: `未知角色 ${roleId} 无权写入项目文件。` };
      }
    }
  }

  if (targets.length > 0) {
    const scopeDenial = roleScopeDenial(exec, roleId, root, targets, config);
    if (scopeDenial) return { allowed: false, reason: scopeDenial };
  }

  return { allowed: true, reason: null };
}

/** 非真相源目标的 raw fs 角色写集判定（真相源由外层 guardWriteIntent 负责）。 */
export function roleScopeDenial(exec, roleId, projectRoot, targets, config) {
  for (const raw of targets) {
    const abs = resolveTargetAbs(raw, projectRoot);
    if (!abs) continue;
    if (classifyWriteTargetSafe(projectRoot, abs, config).blocked) continue;
    if (exec && exec.agent && !roleId) {
      return `角色 ${roleId || 'unknown'} 未能通过会话服务确认，拒绝写入项目路径 ${raw}（最小权限原则）。`;
    }
    if (!roleId) continue;
    if (canRoleRawFsWrite(projectRoot, roleId, abs)) continue;
    return `角色 ${roleId} 无权写入该路径（${raw}）；raw fs 仅允许写入该角色专属工作区/草稿暂存区，真相源请改用受控墨井工具。`;
  }
  return null;
}
