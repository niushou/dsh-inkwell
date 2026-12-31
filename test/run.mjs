/**
 * 墨井回归测试入口。
 *
 *   node test/run.mjs [--filter <子串>]... [--timeout <ms>] [--reporter json|text] [--json-out <路径>]
 *
 * 所有用例都在临时目录里跑，绝不碰作者的作品目录。
 * 退出码：0 全绿；1 有失败/超时/0 注册/过滤词未命中/import 失败；2 命令行参数错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, run, test } from './harness.mjs';
import { cleanupAll } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const USAGE = [
  '墨井测试入口',
  '  --filter <子串>      只跑 fullName 包含子串的用例（可重复，任一命中即跑）',
  '  --timeout <ms>       单用例超时毫秒数（默认 30000）',
  '  --reporter <类型>    text（默认）或 json（stdout 纯 JSON）',
  '  --json-out <路径>    额外把 JSON 报告写入指定文件（自动创建父目录）',
  '  --help, -h           显示本帮助并退出 0',
].join('\n');

export function parseRunnerArgs(argv) {
  const out = { filters: [], timeoutMs: 30000, reporter: 'text', jsonOut: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    let key = token;
    let inlineValue;
    if (token.startsWith('--') && token.includes('=')) {
      const idx = token.indexOf('=');
      key = token.slice(0, idx);
      inlineValue = token.slice(idx + 1);
    }
    const takeValue = (label) => {
      const v = inlineValue !== undefined ? inlineValue : argv[++i];
      if (v === undefined || v === '') throw new Error(`${label} 缺少参数值`);
      return v;
    };
    if (key === '--help' || key === '-h') {
      out.help = true;
    } else if (key === '--filter') {
      out.filters.push(takeValue('--filter'));
    } else if (key === '--timeout') {
      const raw = takeValue('--timeout');
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`--timeout 必须是正整数毫秒：${raw}`);
      out.timeoutMs = n;
    } else if (key === '--reporter') {
      const v = takeValue('--reporter');
      if (v !== 'json' && v !== 'text') throw new Error(`--reporter 只支持 text 或 json：${v}`);
      out.reporter = v;
    } else if (key === '--json-out') {
      out.jsonOut = takeValue('--json-out');
    } else {
      throw new Error(`未知参数：${token}`);
    }
  }
  return out;
}

async function main() {
  let opts;
  try {
    opts = parseRunnerArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`参数错误：${err.message}\n\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    process.stdout.write(USAGE + '\n');
    process.exitCode = 0;
    return;
  }

  const casesDir = path.join(HERE, 'cases');
  let names = [];
  if (fs.existsSync(casesDir)) {
    names = fs.readdirSync(casesDir).filter((f) => f.endsWith('.spec.mjs')).sort();
  }

  const importFailures = [];
  for (const name of names) {
    const file = path.join(casesDir, name);
    try {
      await import(pathToFileURL(file).href);
    } catch (err) {
      importFailures.push({ file: name, error: err });
      describe(`spec-import ${name}`, () => {
        test(`import 失败：${name}`, () => {
          throw err;
        });
      });
    }
  }

  const isJson = opts.reporter === 'json';
  const realStdoutWrite = process.stdout.write.bind(process.stdout);
  const captured = [];
  if (isJson) {
    process.stdout.write = (chunk, encoding, cb) => {
      captured.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      const callback = typeof encoding === 'function' ? encoding : cb;
      if (typeof callback === 'function') callback();
      return true;
    };
  }

  let report;
  try {
    report = await run({ filters: opts.filters, timeoutMs: opts.timeoutMs, reporter: opts.reporter });
  } finally {
    if (isJson) process.stdout.write = realStdoutWrite;
    try { await cleanupAll(); } catch { /* 清理失败不覆盖测试结果 */ }
  }

  report.meta = {
    node: process.version,
    platform: process.platform,
    startedAt: new Date().toISOString(),
    specFiles: names,
    importFailures: importFailures.map((f) => ({ file: f.file, message: String(f.error && f.error.message || f.error) })),
  };
  if (captured.length > 0) {
    report.capturedStdout = captured.join('').slice(0, 4000);
  }

  const serialized = JSON.stringify(report, null, 2) + '\n';
  if (opts.jsonOut) {
    const outPath = path.resolve(opts.jsonOut);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, serialized, 'utf8');
  }
  if (isJson) {
    realStdoutWrite(serialized);
  }
  process.exitCode = (report.failed > 0 || report.runnerError || importFailures.length > 0) ? 1 : 0;
}

main().catch((err) => {
  process.stderr.write(`测试入口崩溃：${err && err.stack ? err.stack : err}\n`);
  process.exitCode = 1;
});
