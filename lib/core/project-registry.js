/**
 * 项目注册表（$DSH_HOME/inkwell/projects.json）：稳定 projectId、显示名、最近打开与软归档。
 * 只记录路径与元数据，不复制作品内容；文件锁 + 原子写，避免多会话并发损坏。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withFileLock, writeFileAtomic } from './fs-atomic.js';
import { ErrorCodes, InkwellError } from './errors.js';

function registryFile(dshHome) {
  const home = dshHome || process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh');
  return path.join(home, 'inkwell', 'projects.json');
}

function load(rootFile) {
  try {
    const data = JSON.parse(fs.readFileSync(rootFile, 'utf8'));
    if (data && Array.isArray(data.projects)) return data;
  } catch { /* 损坏时按空表重建，不覆盖原文件以外数据 */ }
  return { schema_version: 1, projects: [] };
}

function write(rootFile, data) {
  fs.mkdirSync(path.dirname(rootFile), { recursive: true });
  writeFileAtomic(rootFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function withRegistry(dshHome, fn) {
  const file = registryFile(dshHome);
  return withFileLock(`${file}.lock`, () => {
    const data = load(file);
    const result = fn(data, file);
    return result;
  });
}

export function registerProject(projectRoot, { dshHome, displayName, archived = false } = {}) {
  const abs = path.resolve(String(projectRoot || ''));
  return withRegistry(dshHome, (data, file) => {
    let entry = data.projects.find((p) => p && path.resolve(p.projectRoot) === abs);
    if (!entry) {
      entry = {
        projectId: crypto.randomUUID(), projectRoot: abs,
        displayName: displayName || path.basename(abs),
        archived: Boolean(archived), createdAt: new Date().toISOString(), lastOpenedAt: null,
      };
      data.projects.push(entry);
    } else {
      if (displayName) entry.displayName = displayName;
      if (archived !== undefined) entry.archived = Boolean(archived);
    }
    entry.lastOpenedAt = new Date().toISOString();
    write(file, data);
    return entry;
  });
}

export function listProjects({ dshHome, includeArchived = false } = {}) {
  const data = load(registryFile(dshHome));
  return data.projects.filter((p) => includeArchived || !p.archived)
    .sort((a, b) => String(b.lastOpenedAt || '').localeCompare(String(a.lastOpenedAt || '')));
}

export function getProject(projectRoot, { dshHome } = {}) {
  const abs = path.resolve(String(projectRoot || ''));
  return listProjects({ dshHome, includeArchived: true }).find((p) => path.resolve(p.projectRoot) === abs) || null;
}

export function updateProject(projectRoot, patch, { dshHome } = {}) {
  const abs = path.resolve(String(projectRoot || ''));
  if (patch && patch.renameTo !== undefined) {
    const name = String(patch.renameTo).trim();
    if (!name || name.length > 120) throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, '显示名不能为空且不得超过 120 字');
    patch = { ...patch, displayName: name };
  }
  return withRegistry(dshHome, (data, file) => {
    const entry = data.projects.find((p) => p && path.resolve(p.projectRoot) === abs);
    if (!entry) throw new InkwellError(ErrorCodes.UI_REQUEST_INVALID, `项目未登记：${abs}`);
    if (patch.displayName !== undefined) entry.displayName = String(patch.displayName);
    if (patch.archived !== undefined) entry.archived = Boolean(patch.archived);
    write(file, data);
    return entry;
  });
}
