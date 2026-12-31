/**
 * 调用 oh-story 的只读门禁脚本。
 *
 * 脚本是字节级原样拷贝（MIT，见 docs/LICENSES.md），只被调用、不被修改。
 * 执行方式：进程内执行（不再每次 fork 一个 Node 子进程——子进程启动约 100–250ms/次，
 * 是整条判定链的最大热点）。
 *   - check-outline-contract.js 是标准 CommonJS 模块（导出 verify），直接 require 调用；
 *   - check-degeneration.js / check-ai-patterns.js 是顶层过程式 CLI 脚本，
 *     用 vm.compileFunction 按源码版本编译一次并缓存，注入伪 process 捕获 stdout/退出码。
 * 语义与子进程执行一致：stdout JSON → raw/findings，非零退出码 → ok/code，异常 → error。
 * 纯函数式结果按「脚本版本 + 参数 + 目标文件内容 + 同目录 .deslop-whitelist」做 LRU 记忆化。
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../core/fs-atomic.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const VENDOR_DIR = path.join(HERE, 'vendor');

export const OH_SCRIPTS = Object.freeze({
  degeneration: 'check-degeneration.js',
  aiPatterns: 'check-ai-patterns.js',
  outlineContract: 'check-outline-contract.js',
});

const FAKE_PROCESS_PARAMS = ['process', 'require', 'module', 'exports', '__filename', '__dirname', 'console', 'Buffer'];
const RESULT_CACHE_MAX = 64;

/** scriptName → { stamp, fn } —— 编译缓存（源码 mtime+size 变化即失效）。 */
const compiledScripts = new Map();
/** cacheKey → result —— 纯函数式结果记忆化（LRU）。 */
const resultCache = new Map();
/** scriptName → module —— CommonJS 模块缓存（outline-contract）。 */
const requiredModules = new Map();

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function bookRootOf(file) {
  const parent = path.dirname(path.resolve(file));
  return path.basename(parent) === '正文' ? path.dirname(parent) : parent;
}

function scriptStamp(scriptFile) {
  const st = fs.statSync(scriptFile, { bigint: true });
  return `${st.mtimeNs}:${st.size}`;
}

function loadCompiled(scriptFile) {
  const stamp = scriptStamp(scriptFile);
  const cached = compiledScripts.get(scriptFile);
  if (cached && cached.stamp === stamp) return cached;
  let src = fs.readFileSync(scriptFile, 'utf8');
  if (src.startsWith('#!')) src = src.slice(src.indexOf('\n') + 1);
  const fn = vm.compileFunction(src, FAKE_PROCESS_PARAMS, { filename: scriptFile });
  const entry = { stamp, fn };
  compiledScripts.set(scriptFile, entry);
  return entry;
}

function loadOutlineContractModule(scriptFile) {
  const stamp = scriptStamp(scriptFile);
  const cached = requiredModules.get(scriptFile);
  if (cached && cached.stamp === stamp) return cached.mod;
  const req = createRequire(scriptFile);
  const mod = req(scriptFile);
  requiredModules.set(scriptFile, { stamp, mod });
  return mod;
}

function makeFakeProcess(scriptFile, args) {
  const out = [];
  const err = [];
  const proc = {
    argv: ['node', scriptFile, ...args],
    env: process.env,
    platform: process.platform,
    execPath: process.execPath,
    cwd: () => process.cwd(),
    exitCode: undefined,
    stdout: { write: (chunk) => { out.push(String(chunk)); return true; } },
    stderr: { write: (chunk) => { err.push(String(chunk)); return true; } },
    exit: (code) => {
      const e = new Error('__INKWELL_OH_EXIT__');
      e.inkwellOhExit = true;
      e.code = code === undefined || code === null ? 0 : code;
      throw e;
    },
  };
  return { proc, out, err };
}

function makeFakeConsole(err) {
  const push = (...parts) => { err.push(`${parts.map(String).join(' ')}\n`); };
  return { log: push, info: push, warn: push, error: push, debug: () => {} };
}

/** 进程内执行一个顶层过程式 vendor 脚本，返回 { stdout, stderr, exitCode, thrown }。 */
function runCompiledScript(scriptFile, args) {
  const { fn } = loadCompiled(scriptFile);
  const { proc, out, err } = makeFakeProcess(scriptFile, args);
  const req = createRequire(scriptFile);
  const mod = { exports: {}, filename: scriptFile };
  req.main = mod;
  let thrown = null;
  try {
    fn(proc, req, mod, mod.exports, scriptFile, path.dirname(scriptFile), makeFakeConsole(err), Buffer);
  } catch (e) {
    if (!(e && e.inkwellOhExit)) thrown = e;
  }
  const exitCode = proc.exitCode !== undefined
    ? proc.exitCode
    : (thrown ? null : 0);
  return { stdout: out.join(''), stderr: err.join(''), exitCode, thrown };
}

/** 进程内执行 outline-contract：等价于 `--json [--strict] <file>` 的 stdout 与退出码。 */
function runOutlineContract(scriptFile, args) {
  const mod = loadOutlineContractModule(scriptFile);
  const strict = args.includes('--strict');
  const files = args.filter((a) => !String(a).startsWith('-'));
  const reports = files.map((file) => mod.verify(file, null, { strict }));
  const raw = reports.length === 1 ? reports[0] : reports;
  return { stdout: JSON.stringify(raw), stderr: '', exitCode: reports.every((r) => r.ok) ? 0 : 1, thrown: null };
}

/** 路径 → { stamp, hash }：文件未变时复用哈希，避免每次缓存查找都重读正文。 */
const fileHashCache = new Map();

function contentHashOf(file) {
  try {
    const st = fs.statSync(file, { bigint: true });
    if (!st.isFile()) return 'not-a-file';
    const stamp = `${st.mtimeNs}:${st.size}`;
    const hit = fileHashCache.get(file);
    if (hit && hit.stamp === stamp) return hit.hash;
    const hash = sha256Hex(fs.readFileSync(file));
    fileHashCache.set(file, { stamp, hash });
    while (fileHashCache.size > 256) fileHashCache.delete(fileHashCache.keys().next().value);
    return hash;
  } catch {
    return 'missing';
  }
}

function cacheKeyFor(scriptFile, args) {
  const parts = [scriptFile, scriptStamp(scriptFile), args.join('\u0000')];
  for (const arg of args) {
    if (String(arg).startsWith('-')) continue;
    const abs = path.resolve(String(arg));
    parts.push(abs, contentHashOf(abs));
    const wl = path.join(bookRootOf(abs), '.deslop-whitelist');
    parts.push(wl, contentHashOf(wl));
  }
  return parts.join('\u0001');
}

function cacheGet(key) {
  if (!resultCache.has(key)) return null;
  const value = resultCache.get(key);
  resultCache.delete(key);
  resultCache.set(key, value);
  return value;
}

function cacheSet(key, value) {
  resultCache.set(key, value);
  while (resultCache.size > RESULT_CACHE_MAX) resultCache.delete(resultCache.keys().next().value);
}

/** 项目级持久化缓存目录（`.inkwell/cache/oh` 或 `墨井/cache/oh`；受保护控制区）。 */
function ohDiskCacheDir(cacheRoot) {
  if (!cacheRoot) return null;
  const base = path.resolve(cacheRoot);
  try {
    if (fs.statSync(path.join(base, '.inkwell')).isDirectory()) return path.join(base, '.inkwell', 'cache', 'oh');
  } catch { /* 尝试 墨井 */ }
  try {
    if (fs.statSync(path.join(base, '墨井')).isDirectory()) return path.join(base, '墨井', 'cache', 'oh');
  } catch { /* 无工作区不启用磁盘缓存 */ }
  return null;
}

function readDiskOhResult(dir, key) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, `${sha256Hex(key)}.json`), 'utf8'));
    if (!parsed || parsed.v !== 1 || parsed.key !== key || !parsed.result || typeof parsed.result !== 'object') return null;
    return parsed.result;
  } catch {
    return null;
  }
}

function writeDiskOhResult(dir, key, result) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(path.join(dir, `${sha256Hex(key)}.json`), JSON.stringify({ v: 1, key, result }), 'utf8');
  } catch { /* 缓存写失败不影响判定 */ }
}

function toResult(executed) {
  const out = executed.stdout || '';
  let raw = null;
  try { raw = JSON.parse(out); } catch { raw = null; }
  if (executed.thrown) {
    return { ok: false, code: null, findings: [], raw: null, error: (executed.thrown.message || String(executed.thrown)).slice(0, 1000) };
  }
  const code = executed.exitCode === undefined ? 0 : executed.exitCode;
  if (raw === null && code !== 0) {
    return {
      ok: false,
      code,
      findings: [],
      raw: null,
      error: (executed.stderr || `门禁脚本退出码 ${code}`).trim().slice(0, 1000),
    };
  }
  if (raw === null) {
    // 与子进程口径一致：退出码 0 但无 JSON 输出仍算执行成功（findings 为空）。
    return { ok: true, code, findings: [], raw: null, error: null };
  }
  return {
    ok: true,
    code,
    findings: Array.isArray(raw && raw.findings) ? raw.findings : [],
    raw,
    error: null,
  };
}

/**
 * @param {string} scriptName vendor 目录下的文件名
 * @param {string[]} args
 * @returns {Promise<{ ok: boolean, code: number|null, findings: object[], raw: object|null, error: string|null }>}
 */
export async function runOhScript(scriptName, args, options = {}) {
  const scriptFile = path.join(VENDOR_DIR, scriptName);
  if (!fs.existsSync(scriptFile)) {
    return { ok: false, code: null, findings: [], raw: null, error: `门禁脚本缺失：${scriptName}` };
  }
  try {
    if (scriptName === OH_SCRIPTS.outlineContract) {
      return toResult(runOutlineContract(scriptFile, args));
    }
    const key = cacheKeyFor(scriptFile, args);
    const hit = cacheGet(key);
    if (hit) {
      return { ...hit, findings: hit.findings.map((f) => ({ ...f })) };
    }
    const diskDir = ohDiskCacheDir(options.cacheRoot);
    if (diskDir) {
      const persisted = readDiskOhResult(diskDir, key);
      if (persisted) {
        cacheSet(key, persisted);
        return { ...persisted, findings: persisted.findings.map((f) => ({ ...f })) };
      }
    }
    const result = toResult(runCompiledScript(scriptFile, args));
    if (result.ok) {
      cacheSet(key, result);
      if (diskDir) writeDiskOhResult(diskDir, key, result);
    }
    return { ...result, findings: result.findings.map((f) => ({ ...f })) };
  } catch (err) {
    return {
      ok: false,
      code: null,
      findings: [],
      raw: null,
      error: (err && err.message ? err.message : String(err)).slice(0, 1000),
    };
  }
}
