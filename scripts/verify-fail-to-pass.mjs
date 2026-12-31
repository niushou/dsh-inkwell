#!/usr/bin/env node
/**
 * fail-to-pass 双轨证明脚本。
 *
 * 用法：
 *   node scripts/verify-fail-to-pass.mjs \
 *     --baseline-snapshot <pristine路径> \
 *     --specs <相对 test/cases 的 spec 文件，逗号分隔；或目录> \
 *     --grep <fullName 过滤子串> \
 *     [--worktree <修复后工作树路径>] \
 *     [--behavior-script <纯业务行为对照脚本 .mjs 路径>] \
 *     --out <证据输出目录>
 *
 * 双轨含义：
 *  (i) 把 pristine 复制到全新临时副本，只覆盖 test/run.mjs、harness.mjs、helpers.mjs 与指定 spec；
 *      业务代码（lib/、index.js、cli/、contracts/、cordis.patch.yml）保持 pristine 原版。
 *      用 --grep 跑测试，要求匹配数 > 0 且 failed > 0（pristine 红），worktree 同过滤条件 passed > 0 且 failed === 0。
 * (ii) 若 spec import 了 pristine 不存在的新模块（ERR_MODULE_NOT_FOUND 或 import 失败），
 *      额外提供 --behavior-script（直接 import pristine 既有业务导出、断言期望不变量）在 pristine 副本执行，
 *      要求该脚本 exit !== 0 且失败原因为业务断言失败（非 ERR_MODULE_NOT_FOUND），证明旧业务行为确实错误。
 *
 * 绝不修改 pristine 母本与 v5 备份目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

export function parseFtpArgs(argv) {
  const out = { baselineSnapshot: null, specs: [], grep: null, worktree: ROOT, behaviorScript: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    let key = token;
    let inline;
    if (token.startsWith('--') && token.includes('=')) {
      const idx = token.indexOf('=');
      key = token.slice(0, idx);
      inline = token.slice(idx + 1);
    }
    if (!['--baseline-snapshot', '--specs', '--grep', '--worktree', '--behavior-script', '--out'].includes(key)) {
      throw new Error(`未知参数：${token}`);
    }
    const v = inline !== undefined ? inline : argv[++i];
    if (!v) throw new Error(`${key} 缺少参数值`);
    if (key === '--specs') out.specs.push(...v.split(',').map((s) => s.trim()).filter(Boolean));
    else if (key === '--baseline-snapshot') out.baselineSnapshot = path.resolve(v);
    else if (key === '--grep') out.grep = v;
    else if (key === '--worktree') out.worktree = path.resolve(v);
    else if (key === '--behavior-script') out.behaviorScript = path.resolve(v);
    else if (key === '--out') out.out = path.resolve(v);
  }
  if (!out.baselineSnapshot || !out.grep || !out.out || out.specs.length === 0) {
    throw new Error('必须提供 --baseline-snapshot、--specs、--grep、--out');
  }
  return out;
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git') continue;
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

function resolveSpecList(specInputs, worktreeRoot) {
  const files = [];
  for (const item of specInputs) {
    const direct = path.resolve(item);
    const underCases = path.resolve(worktreeRoot, 'test', 'cases', item);
    const target = fs.existsSync(direct) ? direct : underCases;
    if (!fs.existsSync(target)) throw new Error(`spec 不存在：${item}（尝试 ${target}）`);
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      for (const f of fs.readdirSync(target).filter((n) => n.endsWith('.spec.mjs')).sort()) {
        files.push({ abs: path.join(target, f), rel: path.relative(worktreeRoot, path.join(target, f)).replace(/\\/g, '/') });
      }
    } else {
      // 统一映射到目标项目的 test/cases/<basename>，避免绝对路径越出工作树
      const rel = path.relative(worktreeRoot, target).replace(/\\/g, '/');
      files.push({ abs: target, rel: rel.startsWith('test/') ? rel : `test/cases/${path.basename(target)}` });
    }
  }
  return files;
}

function runTestsIn(cwd, grep, timeoutMs = 120000) {
  const jsonFile = path.join(cwd, `.ftp-report-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  const args = ['test/run.mjs', '--reporter', 'json', '--json-out', jsonFile, '--filter', grep];
  const res = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, NODE_ENV: 'test' },
  });
  let report = null;
  if (fs.existsSync(jsonFile)) {
    try { report = JSON.parse(fs.readFileSync(jsonFile, 'utf8')); } catch { /* ignore */ }
    try { fs.unlinkSync(jsonFile); } catch { /* ignore */ }
  }
  if (!report) {
    try { report = JSON.parse(res.stdout); } catch { /* ignore */ }
  }
  return {
    exitCode: res.status,
    signal: res.signal,
    report,
    stdoutTail: String(res.stdout || '').slice(-3000),
    stderrTail: String(res.stderr || '').slice(-3000),
  };
}

export function runFailToPass(opts) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inkwell-ftp-'));
  const pristineCopy = path.join(tempRoot, 'pristine-work');
  const copiedFiles = [];
  const evidence = {
    createdAt: new Date().toISOString(),
    grep: opts.grep,
    baselineSnapshot: opts.baselineSnapshot,
    worktree: opts.worktree,
    tempCopy: pristineCopy,
    copiedTestFiles: copiedFiles,
    pristineRun: null,
    worktreeRun: null,
    behaviorCheck: null,
    ok: false,
    failures: [],
  };

  try {
    copyTree(opts.baselineSnapshot, pristineCopy);
    // 只覆盖测试运行设施与指定 spec；lib/、index.js、cli/ 保持 pristine
    for (const f of ['test/run.mjs', 'test/harness.mjs', 'test/helpers.mjs']) {
      fs.copyFileSync(path.join(opts.worktree, f), path.join(pristineCopy, f));
      copiedFiles.push(f);
    }
    for (const spec of resolveSpecList(opts.specs, opts.worktree)) {
      const dest = path.join(pristineCopy, spec.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(spec.abs, dest);
      copiedFiles.push(spec.rel);
    }

    const pRun = runTestsIn(pristineCopy, opts.grep);
    evidence.pristineRun = {
      exitCode: pRun.exitCode,
      signal: pRun.signal,
      passed: pRun.report ? pRun.report.passed : null,
      failed: pRun.report ? pRun.report.failed : null,
      executed: pRun.report ? pRun.report.executed : null,
      runnerError: pRun.report ? (pRun.report.runnerError || null) : 'no-json-report',
      importFailures: pRun.report && pRun.report.meta ? pRun.report.meta.importFailures : null,
      failedTests: pRun.report ? pRun.report.tests.filter((t) => t.status === 'failed').map((t) => ({
        fullName: t.fullName,
        errorMessage: t.error ? t.error.message : null,
        errorCode: t.error && t.error.code ? t.error.code : null,
      })) : [],
      stdoutTail: pRun.stdoutTail.slice(-1200),
      stderrTail: pRun.stderrTail.slice(-1200),
    };

    if (!pRun.report) evidence.failures.push('pristine 副本运行未产生可解析 JSON 报告');
    else {
      if (!(pRun.report.executed > 0)) evidence.failures.push(`pristine --grep "${opts.grep}" 匹配用例数为 0（${pRun.report.runnerError || ''}）`);
      if (!(pRun.report.failed > 0)) evidence.failures.push(`pristine 上失败用例数未 > 0（failed=${pRun.report.failed}）`);
      if (pRun.exitCode === 0) evidence.failures.push('pristine 上 runner 退出码为 0，与失败预期矛盾');
    }

    // 检查 pristine 失败是否仅为模块不存在（纯 import 错误）
    const onlyModuleMissing = Boolean(pRun.report)
      && evidence.pristineRun.failedTests.length > 0
      && evidence.pristineRun.failedTests.every((t) => t.errorCode === 'ERR_MODULE_NOT_FOUND'
        || /Cannot find (module|package)/.test(String(t.errorMessage || '')));
    evidence.pristineOnlyModuleMissing = onlyModuleMissing;

    const wRun = runTestsIn(opts.worktree, opts.grep);
    evidence.worktreeRun = {
      exitCode: wRun.exitCode,
      passed: wRun.report ? wRun.report.passed : null,
      failed: wRun.report ? wRun.report.failed : null,
      executed: wRun.report ? wRun.report.executed : null,
      runnerError: wRun.report ? (wRun.report.runnerError || null) : 'no-json-report',
      failedTests: wRun.report ? wRun.report.tests.filter((t) => t.status === 'failed').map((t) => ({
        fullName: t.fullName,
        errorMessage: t.error ? t.error.message : null,
      })) : [],
    };
    if (!wRun.report || !(wRun.report.passed > 0) || wRun.report.failed !== 0 || wRun.exitCode !== 0) {
      evidence.failures.push('修复后工作树在同一 --grep 下未满足 passed > 0 且 failed === 0 且 exit 0');
    }

    if (opts.behaviorScript) {
      // 行为脚本放在 pristineCopy 之外，通过参数传 pristineCopy 绝对路径，import pristine 既有模块
      const bRes = spawnSync(process.execPath, [opts.behaviorScript, pristineCopy], {
        cwd: tempRoot,
        encoding: 'utf8',
        timeout: 120000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, NODE_ENV: 'test' },
      });
      let parsed = null;
      try { parsed = JSON.parse(bRes.stdout.trim().split('\n').pop()); } catch { /* 多行 JSON 时整体解析 */ }
      if (!parsed) {
        try { parsed = JSON.parse(bRes.stdout); } catch { /* ignore */ }
      }
      evidence.behaviorCheck = {
        exitCode: bRes.status,
        stdoutTail: String(bRes.stdout || '').slice(-4000),
        stderrTail: String(bRes.stderr || '').slice(-2000),
        parsed,
      };
      if (bRes.status === 0) evidence.failures.push('纯业务行为对照脚本在 pristine 上退出码为 0（未复现旧 bug）');
      if (bRes.status !== 0 && parsed && parsed.failedBusinessAssertions !== undefined && parsed.failedBusinessAssertions < 1) {
        evidence.failures.push('行为对照脚本无业务断言失败计数（failedBusinessAssertions < 1）');
      }
      if (bRes.status !== 0 && parsed && parsed.errorCode === 'ERR_MODULE_NOT_FOUND') {
        evidence.failures.push('行为对照脚本自身 import 失败（ERR_MODULE_NOT_FOUND），不构成行为证据');
      }
    } else if (onlyModuleMissing) {
      evidence.failures.push('pristine 失败全部来自 ERR_MODULE_NOT_FOUND，但未提供 --behavior-script 双轨业务行为证明');
    }

    evidence.ok = evidence.failures.length === 0;
    fs.mkdirSync(opts.out, { recursive: true });
    const outFile = path.join(opts.out, `ftp-${path.basename(opts.grep).replace(/[^\w一-龥-]+/g, '_').slice(0, 40)}-${Date.now()}.json`);
    evidence.outputFile = outFile;
    fs.writeFileSync(outFile, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
    return evidence;
  } finally {
    try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseFtpArgs(process.argv.slice(2));
    const result = runFailToPass(opts);
    process.stdout.write(JSON.stringify({
      ok: result.ok,
      failures: result.failures,
      pristine: result.pristineRun && { passed: result.pristineRun.passed, failed: result.pristineRun.failed, executed: result.pristineRun.executed },
      worktree: result.worktreeRun && { passed: result.worktreeRun.passed, failed: result.worktreeRun.failed },
      pristineOnlyModuleMissing: result.pristineOnlyModuleMissing,
      outputFile: result.outputFile,
    }, null, 2) + '\n');
    process.exitCode = result.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`verify-fail-to-pass 错误：${err.message}\n`);
    process.exitCode = 2;
  }
}
