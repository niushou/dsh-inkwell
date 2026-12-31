/**
 * 能力探测：跑一次 --help，解析出真实存在的命令集。
 *
 * 绝不硬编码命令表——story CLI 会升级，命令集合会变。
 * 探测结果缓存到 墨井/audit/story-cli-capabilities.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from '../core/paths.js';
import { locateStoryCli, resolveInterpreter } from './locate.js';
import { runStoryCli } from './run.js';

const COMMAND_LINE = /^ {2}([a-z][a-z0-9-]*)\b/;

/**
 * 从 --help 文本里解析命令名。
 * 只在 "Commands:" 段与 "Options:" 段之间扫描，避免把选项名当成命令。
 */
export function parseCommands(helpText) {
  if (typeof helpText !== 'string' || helpText === '') return [];
  const lines = helpText.split(/\r?\n/);
  let start = lines.findIndex((l) => /^\s*Commands:\s*$/.test(l));
  if (start === -1) start = 0;
  let end = lines.findIndex((l, i) => i > start && /^\s*Options:\s*$/.test(l));
  if (end === -1) end = lines.length;
  const names = new Set();
  for (const line of lines.slice(start + 1, end)) {
    const m = COMMAND_LINE.exec(line);
    if (m) names.add(m[1]);
  }
  return [...names].sort();
}

export function parseVersion(text) {
  if (typeof text !== 'string') return null;
  const m = /^\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/m.exec(text);
  return m ? m[1] : null;
}

/**
 * 探测 story CLI 能力。
 * @returns {Promise<{ available: boolean, file: string|null, interpreter: string|null,
 *   version: string|null, commands: string[], supportsJson: boolean, error: string|null }>}
 */
export async function probeStoryCli(options = {}) {
  const located = options.locate ? options.locate() : locateStoryCli();
  if (!located) {
    return {
      available: false,
      file: null,
      interpreter: null,
      version: null,
      commands: [],
      supportsJson: false,
      error: '未找到 story CLI（story-skills 项目）',
    };
  }
  const help = await runStoryCli({
    located,
    args: ['--help'],
    timeoutMs: options.timeoutMs ?? 20000,
  });
  if (!help.ok) {
    return {
      available: false,
      file: located.file,
      interpreter: located.interpreter,
      version: null,
      commands: [],
      supportsJson: false,
      error: help.error || help.stderr || 'story CLI --help 执行失败',
    };
  }
  const commands = parseCommands(help.stdout);
  const ver = await runStoryCli({
    located,
    args: ['--version'],
    timeoutMs: options.timeoutMs ?? 20000,
  });
  return {
    available: true,
    file: located.file,
    interpreter: located.interpreter,
    version: ver.ok ? parseVersion(ver.stdout) : null,
    commands,
    supportsJson: /--json/.test(help.stdout),
    error: null,
  };
}

/** 读取缓存的能力清单（没有则返回 null）。 */
export function readCapabilityCache(projectRoot) {
  const paths = inkwellPaths(projectRoot);
  const file = path.join(paths.audit, 'story-cli-capabilities.json');
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 写能力清单缓存。 */
export function writeCapabilityCache(projectRoot, capabilities) {
  const paths = inkwellPaths(projectRoot);
  fs.mkdirSync(paths.audit, { recursive: true });
  const file = path.join(paths.audit, 'story-cli-capabilities.json');
  fs.writeFileSync(file, JSON.stringify(capabilities, null, 2), 'utf8');
  return file;
}

/**
 * 取能力清单：优先缓存（TTL 内），否则重新探测。
 * @param {string} projectRoot
 * @param {object} [opts] { force, ttlMs }
 */
export async function getCapabilities(projectRoot, opts = {}) {
  const ttl = opts.ttlMs ?? 6 * 60 * 60 * 1000;
  if (!opts.force) {
    const cached = readCapabilityCache(projectRoot);
    if (cached && cached.probedAt && Date.now() - new Date(cached.probedAt).getTime() < ttl) {
      return cached;
    }
  }
  const capabilities = await probeStoryCli();
  capabilities.probedAt = new Date().toISOString();
  if (capabilities.available) {
    try { writeCapabilityCache(projectRoot, capabilities); } catch { /* 缓存失败不致命 */ }
  }
  return capabilities;
}

export { resolveInterpreter };
