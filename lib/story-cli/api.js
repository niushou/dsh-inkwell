/**
 * story CLI 高层封装。
 *
 * ★ 调用形态是**实测**出来的，不是猜的：
 *   - `story prose -`  从 stdin 读一段文本；不能同时给 --path（会报路径冲突）
 *   - `story voices - --path <root>`  需要项目上下文
 *   - 其余命令用 `--path <root>` 指定项目根
 *   - `--json` 输出契约：{ apiVersion, command, ok, data, diagnostics, writes }
 *
 * 每个方法先确认命令确实存在（能力探测），不存在就抛 STORY_CLI_CAP_MISSING，
 * 由判定链转成「unavailable」而不是崩溃。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { writeFileAtomic } from '../core/fs-atomic.js';
import { getCapabilities } from './probe.js';
import { runStoryCli } from './run.js';

const CACHE_MAX = 64;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.inkwell', '墨井', '.venv', 'dist', 'build', '__pycache__']);
const FINGERPRINT_MAX_FILES = 5000;
/** 单文件内容哈希记忆化（键 = 路径，值 = { stamp, hash }；目录树遍历每次都做，文件未变不重读）。 */
const fileHashMemo = new Map();
const loadedFileHashFiles = new Set();
let fileHashDiskDirty = false;
/** 目录条目列表缓存（键 = 目录绝对路径，值 = { stamp, entries }；目录 mtimeNs 变化才重新 readdir）。 */
const dirEntriesMemo = new Map();

function memoFileHash(full) {
  try {
    const st = fs.statSync(full, { bigint: true });
    const stamp = `${st.mtimeNs}:${st.size}:${st.ino}`;
    const hit = fileHashMemo.get(full);
    if (hit && hit.stamp === stamp) return hit.hash;
    const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    fileHashMemo.set(full, { stamp, hash });
    fileHashDiskDirty = true;
    while (fileHashMemo.size > 8192) fileHashMemo.delete(fileHashMemo.keys().next().value);
    return hash;
  } catch {
    return null;
  }
}

function memoDirEntries(dir) {
  try {
    const st = fs.statSync(dir, { bigint: true });
    const stamp = `${st.mtimeNs}:${st.size}:${st.ino}`;
    const hit = dirEntriesMemo.get(dir);
    if (hit && hit.stamp === stamp) return hit.entries;
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.isSymbolicLink())
      .map((e) => ({ name: e.name, dir: e.isDirectory(), file: e.isFile() }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    dirEntriesMemo.set(dir, { stamp, entries });
    while (dirEntriesMemo.size > 1024) dirEntriesMemo.delete(dirEntriesMemo.keys().next().value);
    return entries;
  } catch {
    return null;
  }
}

/**
 * 项目内容指纹：递归遍历项目文件（排除运行区/版本库）并汇总 SHA256。
 * 任何章节、设定、角色卡、连续性记录变动都会改变指纹，保证缓存严格按内容失效。
 */
function projectFingerprint(root) {
  try {
    const abs = path.resolve(root);
    if (!fs.statSync(abs).isDirectory()) return null;
    loadFileHashMemo(abs);
    const rows = [];
    let count = 0;
    const walk = (dir, rel) => {
      const entries = memoDirEntries(dir);
      if (!entries) return;
      for (const ent of entries) {
        if (count > FINGERPRINT_MAX_FILES) return;
        const relPath = rel ? `${rel}/${ent.name}` : ent.name;
        const full = path.join(dir, ent.name);
        if (ent.dir) {
          if (SKIP_DIRS.has(ent.name)) continue;
          walk(full, relPath);
        } else if (ent.file) {
          const hash = memoFileHash(full);
          if (hash === null) continue;
          count += 1;
          rows.push(`${relPath}:${hash}`);
        }
      }
    };
    walk(abs, '');
    if (count > FINGERPRINT_MAX_FILES) return null;
    if (fileHashDiskDirty) persistFileHashMemo(abs);
    return crypto.createHash('sha256').update(rows.join('\n')).digest('hex');
  } catch {
    return null;
  }
}

const DISK_CACHE_MAX = 256;

/** 持久化缓存目录：优先 `.inkwell/cache/story-cli`；没有 `.inkwell/` 但已有 `墨井/` 时退到 `墨井/cache/story-cli`（受保护控制区）。 */
function diskCacheDir(root) {
  if (!root) return null;
  const base = path.resolve(root);
  try {
    if (fs.statSync(path.join(base, '.inkwell')).isDirectory()) return path.join(base, '.inkwell', 'cache', 'story-cli');
  } catch { /* 继续尝试 墨井 */ }
  try {
    if (fs.statSync(path.join(base, '墨井')).isDirectory()) return path.join(base, '墨井', 'cache', 'story-cli');
  } catch { /* 两处工作区都不存在则不启用磁盘缓存 */ }
  return null;
}

function diskCacheFile(dir, key) {
  return path.join(dir, `${crypto.createHash('sha256').update(key).digest('hex')}.json`);
}

/** 载入项目级文件哈希记忆（键为绝对路径，值自带 stat 戳；文件戳变了就重读，绝不脏读）。 */
function loadFileHashMemo(root) {
  const dir = diskCacheDir(root);
  if (!dir) return;
  const file = path.join(dir, 'file-hashes.json');
  if (loadedFileHashFiles.has(file)) return;
  loadedFileHashFiles.add(file);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && parsed.v === 1 && parsed.entries && typeof parsed.entries === 'object') {
      for (const [k, v] of Object.entries(parsed.entries)) {
        if (k && v && typeof v.stamp === 'string' && typeof v.hash === 'string' && !fileHashMemo.has(k)) {
          fileHashMemo.set(k, { stamp: v.stamp, hash: v.hash });
        }
      }
    }
  } catch { /* 没有历史缓存或损坏：重算并重建 */ }
}

function persistFileHashMemo(root) {
  const dir = diskCacheDir(root);
  if (!dir) return;
  fileHashDiskDirty = false;
  try {
    const prefix = `${path.resolve(root)}${path.sep}`;
    const entries = {};
    for (const [k, v] of fileHashMemo) {
      if (k.startsWith(prefix)) entries[k] = v;
    }
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(path.join(dir, 'file-hashes.json'), JSON.stringify({ v: 1, entries }), 'utf8');
  } catch { /* 持久化失败不影响判定结果 */ }
}

function readDiskCache(dir, key, stamp) {
  try {
    const parsed = JSON.parse(fs.readFileSync(diskCacheFile(dir, key), 'utf8'));
    if (!parsed || parsed.v !== 1 || parsed.key !== key || parsed.stamp !== stamp || !('data' in parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeDiskCache(dir, key, stamp, data) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(diskCacheFile(dir, key), JSON.stringify({ v: 1, key, stamp, data }), 'utf8');
    const names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    if (names.length > DISK_CACHE_MAX) {
      const files = names.map((n) => {
        const f = path.join(dir, n);
        let m = 0;
        try { m = fs.statSync(f).mtimeMs; } catch { /* 交给过期文件清理 */ }
        return [f, m];
      }).sort((a, b) => a[1] - b[1]);
      for (const [f] of files.slice(0, names.length - DISK_CACHE_MAX)) {
        try { fs.unlinkSync(f); } catch { /* 并发清理忽略 */ }
      }
    }
  } catch { /* 缓存写失败不影响门禁结果 */ }
}

export class StoryCli {
  constructor({ located, capabilities }) {
    this.located = located;
    this.capabilities = capabilities;
    this.commands = new Set(capabilities.commands || []);
    this._cache = new Map();
    this.cliStamp = (() => {
      try {
        const st = fs.statSync(located.file, { bigint: true });
        return `${capabilities.version || ''}:${st.mtimeNs}:${st.size}`;
      } catch {
        return `${capabilities.version || ''}:${(located && located.file) || ''}`;
      }
    })();
  }

  /** 计算项目内容指纹（供同一次门禁评估内多个命令共享，避免重复遍历目录）。 */
  fingerprint(root) {
    return projectFingerprint(root);
  }

  /**
   * 进程内只读命令结果记忆化：键 = 命令 + 参数 + 输入哈希 + 项目内容指纹 + CLI 版本戳。
   * 一级内存 LRU；二级磁盘缓存（`.inkwell/cache/story-cli`，按内容指纹寻址）让新进程冷启动也能命中。
   */
  async _cachedProjectRun(root, command, args, opts = {}, precomputedFp = null) {
    const fp = precomputedFp ?? (root ? projectFingerprint(root) : null);
    if (!fp) return this.run(command, args, opts);
    const inputHash = typeof opts.input === 'string'
      ? crypto.createHash('sha256').update(opts.input).digest('hex') : '';
    const key = [command, ...args, inputHash, fp, this.cliStamp].join('\u0001');
    if (this._cache.has(key)) {
      const hit = this._cache.get(key);
      this._cache.delete(key);
      this._cache.set(key, hit);
      return structuredClone(hit);
    }
    const dir = diskCacheDir(root);
    if (dir) {
      const persisted = readDiskCache(dir, key, this.cliStamp);
      if (persisted) {
        const hit = { ok: true, code: 0, stdout: '', stderr: '', error: null, data: persisted.data };
        this._cache.set(key, structuredClone(hit));
        while (this._cache.size > CACHE_MAX) this._cache.delete(this._cache.keys().next().value);
        return hit;
      }
    }
    const result = await this.run(command, args, opts);
    this._cache.set(key, structuredClone(result));
    while (this._cache.size > CACHE_MAX) this._cache.delete(this._cache.keys().next().value);
    if (dir) writeDiskCache(dir, key, this.cliStamp, result.data === undefined ? null : result.data);
    return result;
  }

  static async create(options = {}) {
    const capabilities = await getCapabilities(options.projectRoot || process.cwd(), options);
    return new StoryCli({
      located: { file: capabilities.file, kind: 'script', interpreter: capabilities.interpreter },
      capabilities,
    });
  }

  get available() {
    return this.capabilities.available === true;
  }

  has(command) {
    return this.commands.has(command);
  }

  require(command) {
    if (!this.available) {
      throw new InkwellError(ErrorCodes.STORY_CLI_NOT_FOUND, 'story CLI 不可用', { command });
    }
    if (!this.has(command)) {
      throw new InkwellError(ErrorCodes.STORY_CLI_CAP_MISSING, `story CLI 不支持命令 ${command}`, {
        command,
        available: [...this.commands].slice(0, 40),
      });
    }
  }

  async run(command, args = [], opts = {}) {
    this.require(command);
    const result = await runStoryCli({
      located: this.located,
      args: [command, ...args],
      input: opts.input,
      timeoutMs: opts.timeoutMs,
      json: opts.json !== false,
      cwd: opts.cwd,
    });
    if (!result.ok && !opts.allowFailure) {
      throw new InkwellError(ErrorCodes.STORY_CLI_FAILED, `story ${command} 执行失败`, {
        command,
        stderr: String(result.stderr || '').slice(0, 2000),
        diagnostics: result.data && result.data.diagnostics ? result.data.diagnostics : null,
        error: result.error,
      });
    }
    return result;
  }

  /** 章节上下文（预算化）。返回 { sections, omitted, estimatedTokens }。 */
  async context(projectRoot, chapterId, budgetTokens = 6000) {
    const r = await this.run('context', [String(chapterId), '--path', projectRoot, '--budget', String(budgetTokens)]);
    return r.data;
  }

  /** 角色在某一章知道什么。 */
  async knowledge(projectRoot, characterId, chapterId) {
    const r = await this.run('knowledge', [String(characterId), '--at', String(chapterId), '--path', projectRoot]);
    return r.data;
  }

  /** 连续性合同检查（项目级）。 */
  async continuity(projectRoot, fp = null) {
    const r = await this._cachedProjectRun(projectRoot, 'continuity', ['--path', projectRoot], {}, fp);
    return r.data;
  }

  /** 伏笔公平性网格（项目级）。 */
  async clues(projectRoot, fp = null) {
    const r = await this._cachedProjectRun(projectRoot, 'clues', ['--path', projectRoot], {}, fp);
    return r.data;
  }

  /** 文风 lint：把一段文本送进 stdin。传入 projectRoot 时在项目上下文里跑（读到本书 style-sheet/规则）并记忆化。 */
  async prose(text, projectRoot = null, fp = null) {
    const input = String(text == null ? '' : text);
    if (projectRoot) {
      const r = await this._cachedProjectRun(projectRoot, 'prose', ['-'], { input, cwd: projectRoot }, fp);
      return r.data;
    }
    const r = await this.run('prose', ['-'], { input });
    return r.data;
  }

  /** 角色口吻指纹：需要项目上下文。 */
  async voices(text, projectRoot, fp = null) {
    const r = await this._cachedProjectRun(projectRoot, 'voices', ['-', '--path', projectRoot], { input: String(text == null ? '' : text) }, fp);
    return r.data;
  }

  /** 隐藏实体审计（项目级）。 */
  async mentions(projectRoot, extra = [], fp = null) {
    const r = await this._cachedProjectRun(projectRoot, 'mentions', [...extra, '--path', projectRoot], {}, fp);
    return r.data;
  }

  /** 命名冲突检查（项目级）。 */
  async names(projectRoot, names = [], fp = null) {
    const r = await this._cachedProjectRun(projectRoot, 'names', [...names, '--path', projectRoot], {}, fp);
    return r.data;
  }

  /** 重建索引。 */
  async reindex(projectRoot) {
    const r = await this.run('reindex', ['--path', projectRoot]);
    return r.data;
  }

  /** 字数统计。 */
  async wordcount(projectRoot) {
    const r = await this._cachedProjectRun(projectRoot, 'wordcount', ['--path', projectRoot]);
    return r.data;
  }

  /** 项目体检。 */
  async doctor(projectRoot) {
    const r = await this._cachedProjectRun(projectRoot, 'doctor', ['--path', projectRoot]);
    return r.data;
  }

  /** 全量检查。 */
  async check(projectRoot, extra = []) {
    const r = await this._cachedProjectRun(projectRoot, 'check', [...extra, '--path', projectRoot]);
    return r.data;
  }

  /** 节奏形状。 */
  async pacing(projectRoot) {
    const r = await this._cachedProjectRun(projectRoot, 'pacing', ['--path', projectRoot]);
    return r.data;
  }

  /** 剧情网格。 */
  async grid(projectRoot) {
    const r = await this._cachedProjectRun(projectRoot, 'grid', ['--path', projectRoot]);
    return r.data;
  }

  /** 下一步建议。 */
  async next(projectRoot) {
    const r = await this._cachedProjectRun(projectRoot, 'next', ['--path', projectRoot]);
    return r.data;
  }
}