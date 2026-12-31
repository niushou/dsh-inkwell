/**
 * 用户级偏好 Vault（brainmaxxing 思路的墨井改造）：
 * `$DSH_HOME/inkwell-brain/` 下「一主题一文件」纯 Markdown，短 frontmatter + [[wikilinks]]，
 * `index.md` 为确定性重建的纯链接索引；Obsidian 可直接手改，无需重启。
 *
 * 硬约束：模型只可检索/提案，写入与撤回必须作者经受控通道完成。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withFileLock, writeFileAtomic } from '../core/fs-atomic.js';
import { ErrorCodes, InkwellError } from '../core/errors.js';
import { parseYaml, splitFrontMatter, joinFrontMatter } from '../core/yaml-lite.js';

export const DEFAULT_VAULT_NAME = 'inkwell-brain';
const SLUG_RE = /^[A-Za-z0-9\u4e00-\u9fff_-]{1,80}$/;
const STATUS = new Set(['active', 'superseded', 'withdrawn', 'draft']);
const SCOPE = new Set(['user', 'book']);

export function vaultDir(dshHome, override = null) {
  if (override && String(override).trim()) return path.resolve(String(override));
  const home = dshHome || process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh');
  return path.join(home, DEFAULT_VAULT_NAME);
}

const lockFile = (dir) => path.join(dir, '.vault.lock');

export function parseVaultNote(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const { frontMatter, body } = splitFrontMatter(raw);
  const fm = frontMatter !== null ? parseYaml(frontMatter) : {};
  const links = [...String(body || '').matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1].trim()).filter(Boolean);
  return {
    id: path.basename(file, '.md'), file,
    status: STATUS.has(fm.status) ? fm.status : 'draft',
    scope: SCOPE.has(fm.scope) ? fm.scope : 'user',
    projectId: fm.projectId ? String(fm.projectId) : null,
    tags: Array.isArray(fm.tags) ? fm.tags.map(String) : typeof fm.tags === 'string' ? [fm.tags] : [],
    title: fm.title ? String(fm.title) : path.basename(file, '.md'),
    updated: fm.updated ? String(fm.updated) : null,
    links, body: String(body || ''), frontMatter: fm,
    mtimeMs: fs.statSync(file).mtimeMs,
  };
}

export function listVaultNotes(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.md') || name === 'index.md' || name.startsWith('.')) continue;
    try {
      const st = fs.lstatSync(path.join(dir, name));
      if (st.isFile() && !st.isSymbolicLink()) out.push(parseVaultNote(path.join(dir, name)));
    } catch { /* 跳过坏文件 */ }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

function rebuildIndexLocked(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const notes = listVaultNotes(dir).filter((n) => n.status === 'active');
  const byScope = { user: [], book: [] };
  for (const n of notes) (byScope[n.scope] || byScope.user).push(n);
  const lines = ['# 偏好索引', '', '> 由墨井确定性重建；手动编辑会在下次刷新时被覆盖。', ''];
  for (const [scope, label] of [['user', '跨书偏好'], ['book', '书级偏好']]) {
    lines.push(`## ${label}`);
    if (byScope[scope].length === 0) lines.push('- （无）');
    else for (const n of byScope[scope]) lines.push(`- [[${n.id}]] — ${n.title}${n.projectId ? ` (${n.projectId})` : ''}`);
    lines.push('');
  }
  fs.writeFileSync(path.join(dir, 'index.md'), `${lines.join('\n')}\n`, 'utf8');
  return { count: notes.length, file: path.join(dir, 'index.md') };
}

/** 确定性重建纯链接 index.md（不写 frontmatter，Obsidian 友好）。 */
export function rebuildVaultIndex(dir) {
  return withFileLock(lockFile(dir), () => rebuildIndexLocked(dir));
}

/** 作者写入/修订一条偏好笔记；status=withdrawn 表示撤回（不再进入检索与注入）。 */
export function writeVaultNote(dir, input = {}, { by = 'author' } = {}) {
  if (by !== 'author') throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, '偏好 Vault 只能由作者本人写入或撤回');
  const id = String(input.id || '').trim();
  if (!SLUG_RE.test(id)) throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, `偏好主题名非法（仅中文/字母/数字/下划线/连字符）：${id}`);
  const status = input.status || 'active';
  if (!STATUS.has(status)) throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, `未知偏好状态：${status}`);
  const scope = input.scope || 'user';
  if (!SCOPE.has(scope)) throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, `未知偏好作用域：${scope}`);
  const body = String(input.body || '').trim();
  if (!body && status === 'active') throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, '偏好正文不能为空');
  return withFileLock(lockFile(dir), () => {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.md`);
    const prev = fs.existsSync(file) ? parseVaultNote(file) : null;
    const fm = {
      status, scope,
      ...(scope === 'book' && input.projectId ? { projectId: String(input.projectId) } : {}),
      ...(input.title ? { title: String(input.title) } : {}),
      tags: Array.isArray(input.tags) ? input.tags.map(String) : (input.tags ? [String(input.tags)] : (prev ? prev.tags : [])),
      updated: new Date().toISOString(),
      evidence: Array.isArray(input.evidence) ? input.evidence : (prev && prev.frontMatter.evidence) || [],
      proposalSha256: crypto.createHash('sha256').update(body).digest('hex'),
    };
    writeFileAtomic(file, joinFrontMatter(fm, `${body}\n`), 'utf8');
    rebuildIndexLocked(dir);
    return parseVaultNote(file);
  });
}

export function withdrawVaultNote(dir, id, reason = '') {
  const note = writeVaultNote(dir, { id, status: 'withdrawn', body: reason || '作者已撤回该偏好', scope: 'user' });
  return note;
}
