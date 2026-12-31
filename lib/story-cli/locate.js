/**
 * 定位 story CLI（story-skills 项目的命令行工具）。
 *
 * 不硬编码「story CLI 一定在某处」：按候选列表逐个探测，找到即用。
 * 找不到不抛异常——上层会降级为「手工 checklist」模式。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const AGENTS_HOME = process.env.DSH_AGENTS_HOME || path.join(os.homedir(), '.agents');

export function candidatePaths(env = process.env) {
  const home = env.USERPROFILE || os.homedir();
  const agentsHome = env.DSH_AGENTS_HOME || path.join(home, '.agents');
  const list = [];

  if (env.INKWELL_STORY_CLI) list.push({ file: env.INKWELL_STORY_CLI, kind: 'script' });
  if (env.STORY_CLI) list.push({ file: env.STORY_CLI, kind: 'script' });

  list.push({ file: path.join(agentsHome, 'skills-sources', 'story-skills-main', 'bin', 'story.js'), kind: 'script' });
  list.push({ file: path.join(agentsHome, 'skills', 'story-maintenance', 'scripts', 'story.js'), kind: 'script' });
  list.push({ file: path.join(agentsHome, 'skills', 'story-maintenance', 'bin', 'story.js'), kind: 'script' });
  list.push({ file: path.join(agentsHome, 'skills-sources', 'story-skills-main', 'skills', 'story-maintenance', 'scripts', 'story.js'), kind: 'script' });
  list.push({ file: path.join(agentsHome, 'skills', 'plot-structure', '..', 'story-maintenance', 'scripts', 'story.js'), kind: 'script' });

  // Windows 上 PATH 里的 story 可执行文件
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const exe = path.join(dir, 'story.exe');
    const cmd = path.join(dir, 'story.cmd');
    const bin = path.join(dir, 'story');
    if (fs.existsSync(exe)) list.push({ file: exe, kind: 'binary' });
    else if (fs.existsSync(cmd)) list.push({ file: cmd, kind: 'binary' });
    else if (fs.existsSync(bin)) list.push({ file: bin, kind: 'binary' });
  }
  return list;
}

/**
 * 找出可用的 story CLI。
 * @returns {{ file: string, kind: string, interpreter: string|null }|null}
 */
export function locateStoryCli(env = process.env) {
  for (const candidate of candidatePaths(env)) {
    try {
      if (!fs.existsSync(candidate.file)) continue;
      const stat = fs.statSync(candidate.file);
      if (!stat.isFile()) continue;
      const interpreter = candidate.kind === 'script' ? resolveInterpreter(env) : null;
      return { file: path.resolve(candidate.file), kind: candidate.kind, interpreter };
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * 选择解释器。优先宿主自身的 node（本机 26.x，DSH 自带 24.x），其次系统 node。
 */
export function resolveInterpreter(env = process.env) {
  if (process.execPath && /node(\.exe)?$/i.test(process.execPath)) return process.execPath;
  const home = env.USERPROFILE || os.homedir();
  const sys = path.join(home, 'AppData', 'Local', 'Programs', 'nodejs', 'node.exe');
  if (fs.existsSync(sys)) return sys;
  const programFiles = path.join(env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe');
  if (fs.existsSync(programFiles)) return programFiles;
  return null;
}

export { AGENTS_HOME };
