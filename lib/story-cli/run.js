/**
 * 安全执行 story CLI。
 *
 * 纪律：绝对路径 + 明确解释器 + 超时 + 优先 --json；失败返回结构化结果，不抛栈。
 *
 * 性能：story CLI 的 bin/story.js 每启动一次 Node 进程约 300–350ms，而门禁一次要并发调用
 * prose / voices / mentions / names / continuity / clues 六个命令。当定位到的是 story-skills
 * 源码脚本（bin/story.js）且同包 src/cli.js 导出 runCli 时，只读命令直接在进程内调用
 * runCli(args, io)，实测 1–9ms/次（约 35–100 倍）。写命令、二进制、接口不匹配或进程内异常
 * 都自动回退到子进程执行，输出/退出码/JSON 契约与子进程完全一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ErrorCodes } from '../core/errors.js';

export const DEFAULT_TIMEOUT_MS = 60000;

/** 允许进程内执行的只读命令（不写项目、不依赖真实 stdin/stdout 文件描述符）。 */
const IN_PROCESS_COMMANDS = new Set([
  '--help', '-h', 'help', '--version', '-v', 'prose', 'voices', 'mentions', 'names',
  'continuity', 'clues', 'check', 'validate', 'wordcount', 'doctor', 'context',
  'knowledge', 'pacing', 'grid', 'next', 'report', 'list', 'timeline', 'links', 'compare',
]);

/** 入口路径 → Promise<runCli|null>（模块只 import 一次）。 */
const moduleCache = new Map();

function resolveInProcessEntry(located) {
  if (!located || located.kind !== 'script' || !located.file) return null;
  const entry = path.resolve(path.dirname(located.file), '..', 'src', 'cli.js');
  try {
    return fs.statSync(entry).isFile() ? entry : null;
  } catch {
    return null;
  }
}

function loadRunCli(entry) {
  if (!moduleCache.has(entry)) {
    moduleCache.set(entry, import(pathToFileURL(entry).href)
      .then((mod) => (typeof mod.runCli === 'function' ? mod.runCli : null))
      .catch(() => null));
  }
  return moduleCache.get(entry);
}

function captureStream(append) {
  return {
    write: (chunk) => {
      append(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    },
  };
}

/**
 * 尝试进程内执行只读命令；返回 null 表示不适用（交由子进程路径）。
 * @returns {Promise<{ok:boolean, code:number|null, stdout:string, stderr:string, error:string|null, data:any}|null>}
 */
async function runInProcess(located, finalArgs, { input, cwd }) {
  const command = finalArgs[0];
  if (!IN_PROCESS_COMMANDS.has(command)) return null;
  const entry = resolveInProcessEntry(located);
  if (!entry) return null;
  const runCli = await loadRunCli(entry);
  if (!runCli) return null;

  let stdout = '';
  let stderr = '';
  const io = {
    cwd: cwd || process.cwd(),
    stdout: captureStream((s) => { stdout += s; }),
    stderr: captureStream((s) => { stderr += s; }),
  };
  if (typeof input === 'string') io.readStdin = () => Buffer.from(input, 'utf8');

  let code;
  try {
    code = await runCli(finalArgs, io);
  } catch (err) {
    return {
      ok: false,
      code: null,
      stdout,
      stderr,
      error: (err && err.message ? err.message : String(err)),
      data: parseJson(stdout),
    };
  }
  const exitCode = typeof code === 'number' ? code : 0;
  if (exitCode === 0) {
    return { ok: true, code: 0, stdout, stderr, error: null, data: parseJson(stdout) };
  }
  return {
    ok: false,
    code: exitCode,
    stdout,
    stderr,
    error: (stderr.trim() || `story CLI 退出码 ${exitCode}`),
    data: parseJson(stdout),
  };
}

/**
 * @param {object} args
 * @param {{file:string, kind:string, interpreter:string|null}} args.located
 * @param {string[]} args.args CLI 参数
 * @param {string} [args.input] 送入 stdin 的文本
 * @param {number} [args.timeoutMs]
 * @param {boolean} [args.json] 是否请求 --json
 * @param {string} [args.cwd]
 */
export async function runStoryCli({ located, args, input, timeoutMs = DEFAULT_TIMEOUT_MS, json = false, cwd }) {
  if (!located || !located.file) {
    return { ok: false, code: null, stdout: '', stderr: '', error: ErrorCodes.STORY_CLI_NOT_FOUND, data: null };
  }
  const finalArgs = json && !args.includes('--json') ? [...args, '--json'] : [...args];

  const inProc = await runInProcess(located, finalArgs, { input, cwd });
  if (inProc) return inProc;

  return new Promise((resolve) => {
    const isScript = located.kind === 'script';
    const command = isScript ? (located.interpreter || process.execPath) : located.file;
    const commandArgs = isScript ? [located.file, ...finalArgs] : finalArgs;

    const child = execFile(
      command,
      commandArgs,
      { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const out = stdout || '';
        const errOut = stderr || '';
        if (err) {
          resolve({
            ok: false,
            code: typeof err.code === 'number' ? err.code : null,
            stdout: out,
            stderr: errOut,
            error: err.killed ? 'TIMEOUT' : (err.message || 'story CLI 执行失败'),
            data: parseJson(out),
          });
          return;
        }
        resolve({
          ok: true,
          code: 0,
          stdout: out,
          stderr: errOut,
          error: null,
          data: parseJson(out),
        });
      },
    );

    if (typeof input === 'string') {
      child.stdin.on('error', () => { /* CLI 提前退出时忽略 EPIPE */ });
      child.stdin.end(input, 'utf8');
    } else if (child.stdin) {
      child.stdin.end();
    }
  });
}

function parseJson(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
