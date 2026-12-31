/**
 * 跨进程文件锁与原子写入（同步 API，兼容同步 saveAck/saveProfile 调用方）。
 * 同步 `fn` 在 withFileLock 返回前释放锁；异步 `fn`（返回 Promise）在 settle 后释放。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ErrorCodes, InkwellError } from './errors.js';

const sharedWait = typeof SharedArrayBuffer === 'function'
  ? new Int32Array(new SharedArrayBuffer(4))
  : null;

export function sleepSync(ms) {
  const duration = Math.max(1, Math.ceil(ms));
  if (sharedWait) {
    try { Atomics.wait(sharedWait, 0, 0, duration); return; } catch { /* 某些宿主禁用 Atomics.wait 时退回自旋 */ }
  }
  const end = Date.now() + duration;
  while (Date.now() < end) { /* bounded spin */ }
}

function newToken() {
  return `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
}

/** 原子创建锁文件（O_CREAT|O_EXCL）；已存在返回 false。 */
function createLockFile(lockFile, token) {
  try {
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() }), { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (err) {
    if (err && err.code === 'EEXIST') return false;
    throw err;
  }
}

/** 清理超 staleMs 的陈旧锁；返回是否清理了（清理后调用方立即重试）。 */
function clearStaleLock(lockFile, staleMs) {
  try {
    if (Date.now() - fs.statSync(lockFile).mtimeMs > staleMs) {
      try { fs.unlinkSync(lockFile); } catch { /* 并发清理竞态忽略 */ }
      return true;
    }
  } catch { /* stat 时锁刚释放 */ }
  return false;
}

function releaseLock(lockFile, token) {
  try {
    let owner = null;
    try { owner = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch { /* 锁文件损坏视为可清理 */ }
    if (!owner || owner.token === token) fs.unlinkSync(lockFile);
  } catch { /* 释放尽力而为 */ }
}

function lockTimeoutError(lockFile, timeoutMs) {
  return new InkwellError(ErrorCodes.LOCK_TIMEOUT, `获取文件锁超时（${timeoutMs}ms）：${lockFile}`, { lockFile });
}

/**
 * 独占文件锁（锁文件 `${targetFile}.lock`，`open('wx')` 原子创建）。
 * 超 staleMs 的陈旧锁才清理；获取超时抛 LOCK_TIMEOUT。
 */
export function withFileLock(targetFile, fn, { timeoutMs = 5000, staleMs = 30000, retryDelayMs = 20 } = {}) {
  const lockFile = `${targetFile}.lock`;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const token = newToken();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (createLockFile(lockFile, token)) break;
    if (clearStaleLock(lockFile, staleMs)) continue;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw lockTimeoutError(lockFile, timeoutMs);
    sleepSync(Math.min(retryDelayMs, remaining));
  }
  let released = false;
  const release = () => { if (!released) { released = true; releaseLock(lockFile, token); } };
  try {
    const result = fn();
    if (result && typeof result.then === 'function') return Promise.resolve(result).finally(release);
    release();
    return result;
  } catch (err) {
    release();
    throw err;
  }
}

/**
 * 异步独占文件锁：与 withFileLock 共用同一 `${targetFile}.lock` 锁文件（跨进程互斥兼容），
 * 但抢锁退避使用非阻塞 setTimeout，避免同进程内并发调用在锁内 `await` 时被 Atomics.wait 卡死。
 */
export async function withFileLockAsync(targetFile, fn, { timeoutMs = 20000, staleMs = 30000, retryDelayMs = 20 } = {}) {
  const lockFile = `${targetFile}.lock`;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const token = newToken();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (createLockFile(lockFile, token)) break;
    if (clearStaleLock(lockFile, staleMs)) continue;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw lockTimeoutError(lockFile, timeoutMs);
    await new Promise((resolve) => setTimeout(resolve, Math.min(retryDelayMs, remaining)));
  }
  let released = false;
  const release = () => { if (!released) { released = true; releaseLock(lockFile, token); } };
  try {
    return await fn();
  } finally {
    release();
  }
}

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * 原子写文件：目标同目录唯一临时文件 → 写入 + fsyncSync → close → 同卷 renameSync。
 * Windows 上杀软/索引短暂占用目标导致 EPERM/EACCES 时做有限指数退避重试；绝不退化成非原子的直接覆写。
 */
export function writeFileAtomic(targetFile, content, options = {}) {
  const dir = path.dirname(targetFile);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(targetFile)}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  const data = typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content, null, 2);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, data, options);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tmp, targetFile);
        return;
      } catch (err) {
        if (!err || !RETRYABLE_RENAME_CODES.has(err.code) || attempt >= 7) throw err;
        sleepSync(Math.min(200, 10 * (2 ** attempt)));
      }
    }
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}
