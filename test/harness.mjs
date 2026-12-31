/**
 * 测试台（零依赖）。
 *
 * 支持嵌套 describe 栈、用例级超时、清理回调、过滤器与结构化 JSON 报告；
 * 每个用例记录 fullName（suitePath + name）与 bodyHash（归一化源码 sha256），
 * 供 check-test-parity.mjs 做 pass-to-pass 与测试体防篡改审计。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const suites = [];
const stack = [];
const FALLBACK_NAME = '(未命名分组)';

export class TestTimeoutError extends Error {
  constructor(timeoutMs, fullName) {
    super(`测试超时（${timeoutMs}ms）：${fullName}`);
    this.name = 'TestTimeoutError';
    this.code = 'TEST_TIMEOUT';
    this.timeoutMs = timeoutMs;
  }
}

export function normalizeBodySource(source) {
  return String(source)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+$/g, ''))
    .join('\n')
    .replace(/^\s+|\s+$/g, '');
}

export function hashTestBody(fn) {
  return crypto.createHash('sha256').update(normalizeBodySource(String(fn)), 'utf8').digest('hex');
}

export function describe(name, fn) {
  const parentPath = stack.length > 0 ? stack[stack.length - 1].path : [];
  const suite = { name: String(name), path: [...parentPath, String(name)], tests: [] };
  suites.push(suite);
  stack.push(suite);
  try {
    fn();
  } finally {
    stack.pop();
  }
}

export function test(name, fn) {
  let target = stack[stack.length - 1] || null;
  if (!target) {
    target = suites.find((s) => s.name === FALLBACK_NAME && s.path.length === 1 && s.isFallback)
      || (() => {
        const s = { name: FALLBACK_NAME, path: [FALLBACK_NAME], tests: [], isFallback: true };
        suites.push(s);
        return s;
      })();
  }
  const suitePath = target.path;
  target.tests.push({
    name: String(name),
    suite: suitePath.join(' > '),
    fullName: [...suitePath, String(name)].join(' > '),
    fn,
    bodyHash: typeof fn === 'function' ? hashTestBody(fn) : null,
  });
}

export { assert };

function serializeError(err) {
  if (err === null || err === undefined) return { message: String(err) };
  if (typeof err !== 'object') return { message: String(err) };
  const out = { message: String(err.message || String(err)) };
  if (err.code !== undefined) out.code = typeof err.code === 'string' ? err.code : String(err.code);
  if (err.name) out.name = String(err.name);
  if (err.stack) out.stack = String(err.stack);
  return out;
}

/**
 * 运行已注册用例。
 * @param {object} [options]
 * @param {string[]} [options.filters] fullName 子串（任一命中即执行）
 * @param {number} [options.timeoutMs] 单用例超时毫秒
 * @param {'text'|'json'} [options.reporter] json 模式下不写 stdout
 * @param {(line: string) => void} [options.onLine]
 */
export async function run(options = {}) {
  const filters = Array.isArray(options.filters)
    ? options.filters.map(String)
    : (options.filter ? [String(options.filter)] : []);
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : 30000;
  const reporter = options.reporter === 'json' ? 'json' : 'text';
  const onLine = typeof options.onLine === 'function' ? options.onLine : null;
  const emit = (line) => {
    if (onLine) onLine(line);
    if (reporter === 'text') process.stdout.write(line + '\n');
  };

  const startedAtMs = Date.now();
  let passed = 0;
  let failed = 0;
  let executed = 0;
  const registered = suites.reduce((acc, s) => acc + s.tests.length, 0);
  const failures = [];
  const tests = [];
  const runnerErrors = [];

  for (const suite of suites) {
    const selected = suite.tests.filter((t) => filters.length === 0 || filters.some((f) => t.fullName.includes(f)));
    if (selected.length === 0) continue;
    emit(`\n▌${suite.path.join(' > ')}`);
    for (const t of selected) {
      executed += 1;
      const t0 = Date.now();
      const cleanups = [];
      const controller = new AbortController();
      const context = {
        name: t.name,
        fullName: t.fullName,
        signal: controller.signal,
        timeoutMs,
        onCleanup(fn) {
          if (typeof fn === 'function') cleanups.push(fn);
        },
      };
      let timer = null;
      let testError = null;
      try {
        if (typeof t.fn !== 'function') throw new TypeError(`测试 ${t.fullName} 的回调不是函数`);
        await Promise.race([
          Promise.resolve().then(() => t.fn(context)),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new TestTimeoutError(timeoutMs, t.fullName));
            }, timeoutMs);
          }),
        ]);
      } catch (err) {
        testError = err;
      } finally {
        if (timer) clearTimeout(timer);
        for (let i = cleanups.length - 1; i >= 0; i -= 1) {
          try {
            await cleanups[i]();
          } catch (cleanErr) {
            if (!testError) testError = cleanErr;
          }
        }
      }
      const durationMs = Date.now() - t0;
      const errorPayload = testError ? serializeError(testError) : null;
      tests.push({
        suite: t.suite,
        name: t.name,
        fullName: t.fullName,
        status: testError ? 'failed' : 'passed',
        durationMs,
        bodyHash: t.bodyHash,
        ...(errorPayload ? { error: errorPayload } : {}),
      });
      if (testError) {
        failed += 1;
        failures.push({ suite: t.suite, test: t.name, fullName: t.fullName, error: errorPayload });
        emit(`  ✗ ${t.name}`);
      } else {
        passed += 1;
        emit(`  ✓ ${t.name}`);
      }
    }
  }

  const filtered = registered - executed;
  if (registered === 0) runnerErrors.push('未注册任何测试用例（cases 目录为空或全部 spec 加载失败）');
  if (filters.length > 0 && executed === 0) {
    runnerErrors.push(`--filter 未匹配任何测试：${filters.join(' | ')}（防止拼错过滤词导致假绿）`);
  }
  if (filters.length === 0 && executed !== registered) {
    runnerErrors.push(`无过滤器模式下执行数（${executed}）与注册数（${registered}）不一致`);
  }
  const runnerError = runnerErrors.length > 0 ? runnerErrors.join('；') : null;

  emit(`\n合计：${passed} 通过，${failed} 失败`);
  if (failures.length > 0) {
    emit('\n失败明细：');
    for (const f of failures) {
      emit(`\n[${f.suite}] ${f.test}\n${f.error && f.error.stack ? f.error.stack : (f.error ? f.error.message : String(f.error))}`);
    }
  }
  if (runnerError) {
    emit(`\n测试台异常：${runnerError}`);
  }

  return {
    passed,
    failed,
    executed,
    registered,
    filtered,
    totals: { passed, failed, executed, registered, filtered },
    filters,
    timeoutMs,
    durationMs: Date.now() - startedAtMs,
    failures,
    tests,
    ...(runnerError ? { runnerError } : {}),
  };
}
