#!/usr/bin/env node
/**
 * 测试台对抗自测：验证 runner 对失败、异步拒绝、超时挂死、空目录、错过滤词、import 崩溃均 fail-closed。
 *
 * 在 os.tmpdir() 下建全新假项目（复制 test/run.mjs / harness.mjs / helpers.mjs），
 * 每个场景用子进程真实执行，单个子进程硬超时上限 20s。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const baseTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'inkwell-selftest-'));

function makeFakeProject(label) {
  const dir = path.join(baseTemp, label);
  fs.mkdirSync(path.join(dir, 'test', 'cases'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  for (const f of ['run.mjs', 'harness.mjs', 'helpers.mjs']) {
    fs.copyFileSync(path.join(ROOT, 'test', f), path.join(dir, 'test', f));
  }
  return dir;
}

function writeSpec(proj, name, content) {
  fs.writeFileSync(path.join(proj, 'test', 'cases', name), content, 'utf8');
}

function runChild(proj, extraArgs = [], timeoutMs = 20000) {
  const t0 = Date.now();
  const res = spawnSync(process.execPath, ['test/run.mjs', '--reporter', 'json', ...extraArgs], {
    cwd: proj,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, NODE_ENV: 'test' },
  });
  const durationMs = Date.now() - t0;
  let json = null;
  try { json = JSON.parse(res.stdout); } catch { /* 非纯 JSON 时记录原文 */ }
  return { status: res.status, signal: res.signal, durationMs, stdout: res.stdout, stderr: res.stderr, json };
}

const results = [];
let allOk = true;
function record(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  if (!ok) allOk = false;
}

try {
  // (a) 全绿 spec（含嵌套 describe 与带 process.stdout 干扰输出的用例，验证 JSON 纯净度）
  {
    const p = makeFakeProject('all-pass');
    writeSpec(p, 'pass.spec.mjs', `
import { describe, test, assert } from '../harness.mjs';
describe('外层', () => {
  test('同步通过', () => { assert.equal(1 + 1, 2); });
  describe('内层', () => {
    test('异步通过且故意写 stdout', async () => {
      process.stdout.write('这是测试内部的 stdout 噪声\\n');
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(true);
    });
  });
});
`);
    const r = runChild(p);
    record('全绿 spec → exit 0 且 JSON 可解析、nested fullName 正确、通过数=2', (
      r.status === 0 && r.json && r.json.passed === 2 && r.json.failed === 0
      && r.json.tests.some((t) => t.fullName === '外层 > 内层 > 异步通过且故意写 stdout')
      && r.json.tests.every((t) => t.bodyHash && t.bodyHash.length === 64)
    ), { status: r.status, summary: r.json && { passed: r.json.passed, failed: r.json.failed, runnerError: r.json.runnerError }, parseOk: Boolean(r.json) });
  }

  // (b) 同步 throw + async reject → exit 1，JSON 记录 2 个 failed 全名
  {
    const p = makeFakeProject('sync-async-fail');
    writeSpec(p, 'fail.spec.mjs', `
import { describe, test, assert } from '../harness.mjs';
describe('失败组', () => {
  test('同步抛错', () => { throw new Error('SYNC_BOOM'); });
  test('异步拒绝', async () => { await Promise.resolve(); throw new Error('ASYNC_BOOM'); });
});
`);
    const r = runChild(p);
    const failedFullNames = r.json ? r.json.tests.filter((t) => t.status === 'failed').map((t) => t.fullName) : [];
    record('同步 throw + async reject → exit 1 且 JSON 含 2 个 failed 全名', (
      r.status === 1 && r.json && r.json.failed === 2 && r.json.passed === 0
      && failedFullNames.includes('失败组 > 同步抛错') && failedFullNames.includes('失败组 > 异步拒绝')
      && r.json.failures.every((f) => f.error && f.error.message)
    ), { status: r.status, failedFullNames, parseOk: Boolean(r.json) });
  }

  // (c) 永不 resolve 的 Promise + --timeout 500 → 10s 内 exit 1 且 error.code === 'TEST_TIMEOUT'，后续用例仍执行
  {
    const p = makeFakeProject('hang-timeout');
    writeSpec(p, 'hang.spec.mjs', `
import { describe, test } from '../harness.mjs';
describe('超时组', () => {
  test('永不 resolve 的 Promise', () => new Promise(() => {}));
  test('超时之后的下一个用例仍要执行', () => {});
});
`);
    const r = runChild(p, ['--timeout', '500']);
    const hangTest = r.json && r.json.tests.find((t) => t.name === '永不 resolve 的 Promise');
    record('永久 pending + --timeout 500 → 10s 内 exit 1 且记 TEST_TIMEOUT、后续用例继续跑', (
      r.status === 1 && r.durationMs < 10000 && r.json
      && r.json.failed === 1 && r.json.passed === 1 && r.json.executed === 2
      && hangTest && hangTest.error && hangTest.error.code === 'TEST_TIMEOUT'
    ), { status: r.status, durationMs: r.durationMs, hangError: hangTest && hangTest.error });
  }

  // (d) 空 cases/ 目录 → exit 1
  {
    const p = makeFakeProject('empty-cases');
    const r = runChild(p);
    record('空 cases 目录 → exit 1 且报 runnerError', (
      r.status === 1 && r.json && r.json.registered === 0 && typeof r.json.runnerError === 'string' && r.json.runnerError.length > 0
    ), { status: r.status, runnerError: r.json && r.json.runnerError });
  }

  // (e) 不存在的 --filter → exit 1
  {
    const p = makeFakeProject('bad-filter');
    writeSpec(p, 'ok.spec.mjs', `
import { describe, test } from '../harness.mjs';
describe('过滤', () => { test('存在', () => {}); });
`);
    const r = runChild(p, ['--filter', '不存在的名字xyz']);
    record('过滤词未命中 → exit 1（防拼错过滤词假绿）', (
      r.status === 1 && r.json && r.json.executed === 0 && typeof r.json.runnerError === 'string'
    ), { status: r.status, runnerError: r.json && r.json.runnerError });
  }

  // (f) spec import 抛错 / 语法错误 → exit 1 且 JSON 记录失败
  {
    const p = makeFakeProject('import-crash');
    writeSpec(p, 'broken.spec.mjs', `import { test } from '../harness.mjs';\nthrow new Error('TOP_LEVEL_IMPORT_CRASH');\n`);
    const r = runChild(p);
    record('spec 顶层 import 抛错 → exit 1 且计入 failed', (
      r.status === 1 && r.json && r.json.failed >= 1 && r.json.meta && r.json.meta.importFailures.length === 1
    ), { status: r.status, importFailures: r.json && r.json.meta && r.json.meta.importFailures });
  }

  // (g) 未知 CLI 参数 → exit 2
  {
    const p = makeFakeProject('bad-arg');
    writeSpec(p, 'ok.spec.mjs', `import { test } from '../harness.mjs'; test('a', () => {});\n`);
    const r = runChild(p, ['--unknown-flag']);
    record('未知命令行参数 → exit 2', r.status === 2, { status: r.status });
  }
} finally {
  try { fs.rmSync(baseTemp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
}

const report = { ok: allOk, results };
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
process.exitCode = allOk ? 0 : 1;
