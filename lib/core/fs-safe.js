/**
 * 路径归一化与前缀判定。
 *
 * 门禁的「真相源目录保护」完全建立在本模块之上，所以这里的判定必须是
 * 纯路径的、可离线单测的、不依赖任何宿主 API 的。
 */
import fs from 'node:fs';
import path from 'node:path';
import { InkwellError, ErrorCodes } from './errors.js';

const IS_WINDOWS = process.platform === 'win32';

/** 统一为 POSIX 分隔符，便于跨平台比较与日志展示。 */
export function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

/** 归一化为可比较的绝对路径。Windows 下大小写不敏感，统一小写。 */
export function normalizePath(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new InkwellError(ErrorCodes.PATH_DENIED, 'path must be a non-empty string');
  }
  const abs = path.resolve(input);
  const norm = path.normalize(abs);
  return IS_WINDOWS ? norm.toLowerCase() : norm;
}

/** 归一化为展示用绝对路径（保留大小写与原生分隔符）。 */
export function displayPath(input) {
  return path.normalize(path.resolve(input));
}

/**
 * 判定 child 是否位于 parent 之内（含相等）。
 *
 * 关键点：必须按分隔符边界比较，否则「正文」会误判包含「正文备份」。
 */
export function isInside(child, parent) {
  const c = normalizePath(child);
  const p = normalizePath(parent);
  if (c === p) return true;
  const boundary = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(boundary);
}

/** 若 child 在 parent 内，返回相对路径（POSIX）；否则返回 null。 */
export function relativeInside(child, parent) {
  if (!isInside(child, parent)) return null;
  return toPosix(path.relative(path.resolve(parent), path.resolve(child)));
}

/**
 * 把相对路径安全地解析到 root 之下。
 * 绝对路径与任何形式的目录逃逸（..）一律拒绝。
 */
export function safeResolve(root, relative) {
  if (typeof relative !== 'string' || relative.trim() === '') {
    throw new InkwellError(ErrorCodes.PATH_DENIED, 'relative path must be a non-empty string');
  }
  const rel = relative.trim();
  if (path.isAbsolute(rel) || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.startsWith('\\\\')) {
    throw new InkwellError(ErrorCodes.PATH_ESCAPE, 'absolute paths are not allowed here', { relative: rel });
  }
  const rootAbs = path.resolve(root);
  const target = path.resolve(rootAbs, rel);
  if (!isInside(target, rootAbs)) {
    throw new InkwellError(ErrorCodes.PATH_ESCAPE, 'path escapes its root', {
      relative: rel,
      resolved: displayPath(target),
      root: displayPath(rootAbs),
    });
  }
  return target;
}

/** 文件扩展名（不含点），小写。 */
export function extname(p) {
  return path.extname(p).replace(/^\./, '').toLowerCase();
}

function stripWinExtendedPrefix(p) {
  const s = String(p);
  if (s.startsWith('\\\\?\\UNC\\')) return `\\\\${s.slice(8)}`;
  if (s.startsWith('\\\\?\\')) return s.slice(4);
  return s;
}

function lstatSafe(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/**
 * 解析目标路径的真实位置（realpath）：取最近已存在祖先的 fs.realpathSync.native，
 * 再拼回剩余未落盘路径段。可解开 symlink/junction 与 Windows 8.3 短名、去 `\\?\` 前缀。
 * 祖先链上若遇到断链或符号链接环路则抛 PATH_ESCAPE。
 */
export function resolveRealPath(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    throw new InkwellError(ErrorCodes.PATH_DENIED, 'targetPath 必须为非空字符串');
  }
  const abs = path.resolve(stripWinExtendedPrefix(targetPath));
  const tail = [];
  let cursor = abs;
  for (let depth = 0; depth < 256; depth += 1) {
    const st = lstatSafe(cursor);
    if (st) {
      let realAncestor;
      try {
        realAncestor = fs.realpathSync.native(cursor);
      } catch (err) {
        throw new InkwellError(ErrorCodes.PATH_ESCAPE, `路径真实解析失败（可能是断链或符号链接环路）：${err.message}`, { path: cursor });
      }
      return path.resolve(stripWinExtendedPrefix(realAncestor), ...tail.reverse());
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.push(path.basename(cursor));
    cursor = parent;
  }
  throw new InkwellError(ErrorCodes.PATH_ESCAPE, '找不到任何已存在的祖先目录以解析 realpath', { path: abs });
}

/**
 * realpath 包含性校验：target 解析链接后必须位于 projectRoot 的 realpath 之内（含相等）。
 * 同时逐段检查已存在路径组件，发现指向项目外的符号链接/junction 立即抛 PATH_ESCAPE。
 *
 * @returns {string} 目标的 realpath 绝对路径
 */
export function assertRealInside(projectRoot, targetPath, { allowNonExistent = true } = {}) {
  const rootAbs = path.resolve(stripWinExtendedPrefix(projectRoot));
  if (!lstatSafe(rootAbs)) {
    throw new InkwellError(ErrorCodes.PATH_DENIED, `项目根目录不存在：${rootAbs}`, { root: rootAbs });
  }
  const rootReal = resolveRealPath(rootAbs);
  const targetAbs = path.isAbsolute(targetPath)
    ? path.resolve(stripWinExtendedPrefix(targetPath))
    : path.resolve(rootReal, targetPath);

  const targetStat = lstatSafe(targetAbs);
  if (!allowNonExistent && (!targetStat || !fs.existsSync(targetAbs))) {
    throw new InkwellError(ErrorCodes.PATH_DENIED, `目标路径不存在或为断链：${targetAbs}`, { path: targetAbs });
  }

  // 逐段从目标 realpath 祖先往回走到项目根，确认没有中途的链接把路径引到外面
  const targetReal = resolveRealPath(targetAbs);
  if (!isInside(targetReal, rootReal)) {
    throw new InkwellError(ErrorCodes.PATH_ESCAPE, '目标路径经符号链接/junction 解析后越出项目根目录', {
      target: targetReal,
      root: rootReal,
      input: targetAbs,
    });
  }

  const rel = path.relative(rootAbs, targetAbs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    let cursor = rootAbs;
    for (const seg of rel.split(path.sep)) {
      cursor = path.join(cursor, seg);
      const st = lstatSafe(cursor);
      if (!st) break;
      if (st.isSymbolicLink()) {
        const linkReal = resolveRealPath(cursor);
        if (!isInside(linkReal, rootReal)) {
          throw new InkwellError(ErrorCodes.PATH_ESCAPE, `路径中的符号链接/junction 指向项目根之外：${cursor} → ${linkReal}`, {
            link: cursor,
            target: linkReal,
            root: rootReal,
          });
        }
      }
    }
  }

  return targetReal;
}
