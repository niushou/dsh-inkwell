/**
 * 版本恢复中心：读取 `.inkwell/versions/` 的不可变旧字节快照，比较差异并受控恢复。
 * 恢复前先快照当前稿、校验 CAS，绝不覆盖未预期修改。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ErrorCodes, InkwellError } from './errors.js';
import { withFileLock, writeFileAtomic } from './fs-atomic.js';
import { isInside, assertRealInside, toPosix } from './fs-safe.js';
import { sha256Hex } from './ack-store.js';
import { decisionsLogger } from './logger.js';

const ALLOWED_PREFIXES = ['大纲/', '设定/', 'characters/', 'chapters/', '正文/', 'style-sheet.md'];
const SNAP_RE = /^(\d+)-([0-9a-f]{12})\.md$/;

function resolveTarget(root, rel) {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.includes('..') || !ALLOWED_PREFIXES.some((p) => clean === p || clean.startsWith(p))) {
    throw new InkwellError(ErrorCodes.PATH_DENIED, `版本恢复目标不在允许范围：${rel}`);
  }
  const abs = path.resolve(root, clean);
  if (!isInside(abs, root)) throw new InkwellError(ErrorCodes.PATH_DENIED, `目标越出项目根：${rel}`);
  assertRealInside(root, abs, { allowNonExistent: true });
  return { rel: clean, abs };
}

function versionsDir(root, rel) {
  const parsed = path.posix.parse(rel);
  return path.join(root, '.inkwell', 'versions', parsed.dir, parsed.name);
}

function listSnapshots(root, rel) {
  const dir = versionsDir(root, rel);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const m = SNAP_RE.exec(name);
    if (!m) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const bytes = fs.readFileSync(file);
      out.push({ seq: Number(m[1]), name, file, sha256: sha256Hex(bytes), bytes: bytes.length, mtimeMs: st.mtimeMs });
    } catch { /* 跳过损坏快照 */ }
  }
  return out.sort((a, b) => b.seq - a.seq);
}

export function listVersions(root, targetPath) {
  const { rel, abs } = resolveTarget(root, targetPath);
  const current = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
  return {
    path: rel,
    currentSha256: current === null ? null : sha256Hex(current),
    versions: listSnapshots(root, rel).map(({ file, ...rest }) => ({ ...rest, path: rel })),
  };
}

function lineDiff(oldText, newText) {
  const a = String(oldText ?? '').split(/\r?\n/);
  const b = String(newText ?? '').split(/\r?\n/);
  const lines = [];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (a[i] !== b[i]) {
      if (a[i] !== undefined) lines.push(`- ${a[i]}`);
      if (b[i] !== undefined) lines.push(`+ ${b[i]}`);
    }
  }
  return lines.join('\n');
}

export function diffVersion(root, targetPath, versionName) {
  const { rel, abs } = resolveTarget(root, targetPath);
  const snap = listSnapshots(root, rel).find((v) => v.name === versionName);
  if (!snap) throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, `未找到版本快照：${versionName}`);
  const current = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
  return { path: rel, versionName, snapshotSha256: snap.sha256, diff: lineDiff(fs.readFileSync(snap.file, 'utf8'), current) };
}

export function restoreVersion(root, targetPath, versionName, { expectedCurrentSha256, reason = '' } = {}) {
  const projectRoot = path.resolve(String(root || ''));
  const { rel, abs } = resolveTarget(projectRoot, targetPath);
  return withFileLock(path.join(projectRoot, '.inkwell', 'versions', '.restore.lock'), () => {
    const snap = listSnapshots(projectRoot, rel).find((v) => v.name === versionName);
    if (!snap) throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, `未找到版本快照：${versionName}`);
    const current = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
    const currentSha = current === null ? null : sha256Hex(current);
    if (expectedCurrentSha256 && expectedCurrentSha256 !== currentSha) {
      throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID,
        `VERSION_CONFLICT：当前文件已被外部修改（期望 ${expectedCurrentSha256}，实际 ${currentSha}），拒绝恢复`,
        { expected: expectedCurrentSha256, actual: currentSha });
    }
    const restoreBytes = fs.readFileSync(snap.file);
    // 恢复前先保留当前稿快照，确保恢复动作可逆
    const dir = versionsDir(projectRoot, rel);
    fs.mkdirSync(dir, { recursive: true });
    if (current !== null) {
      const guardName = `${Date.now()}-before-restore-${snap.name}`;
      writeFileAtomic(path.join(dir, guardName), current);
    }
    writeFileAtomic(abs, restoreBytes);
    const finalSha = sha256Hex(fs.readFileSync(abs));
    decisionsLogger(projectRoot).write({
      kind: 'version-restored', path: rel, versionName, fromSha256: currentSha,
      restoredSha256: finalSha, reason: String(reason).slice(0, 2000), by: 'author', at: new Date().toISOString(),
    });
    return { path: rel, versionName, sha256: finalSha, restored: true };
  });
}
