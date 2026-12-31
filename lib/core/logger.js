/**
 * 结构化审计日志（JSONL）。
 *
 * 判定链的每一次判定、每一次放行、每一次作者裁决都要落审计。
 * 模型不能自批，所以审计是「谁在什么时候做了什么」的唯一证据。
 */
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from './paths.js';

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function nowIso() {
  return new Date().toISOString();
}

function appendLine(file, record) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
}

/** 通用 JSONL 审计器。 */
export class AuditLog {
  constructor(projectRoot, channel) {
    const paths = inkwellPaths(projectRoot);
    this.projectRoot = paths.root;
    this.file = path.join(paths.audit, channel);
  }

  write(record) {
    const entry = { at: nowIso(), ...record };
    appendLine(this.file, entry);
    return entry;
  }
}

export function gatesLogger(projectRoot) {
  return new AuditLog(projectRoot, 'gates.log');
}

export function decisionsLogger(projectRoot) {
  return new AuditLog(projectRoot, 'decisions.log');
}

export function memoryLogger(projectRoot) {
  return new AuditLog(projectRoot, 'memory.log');
}

/** 读回审计条数（用于体检与测试）。 */
export function readAudit(projectRoot, channel) {
  const paths = inkwellPaths(projectRoot);
  const file = path.join(paths.audit, channel);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try { return JSON.parse(line); } catch { return { raw: line }; }
    });
}
