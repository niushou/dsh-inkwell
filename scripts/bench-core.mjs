#!/usr/bin/env node
/**
 * 核心热路径基准（可复现）：
 *   node scripts/bench-core.mjs [章节数，默认 60]
 *
 * 对比项：
 *   1. story CLI 调用：旧子进程路径（execFile，每次冷启动 Node）vs 现进程内 runCli；
 *   2. 完整判定链 evaluate：旧口径（6 个外部命令各自 fork 子进程）vs 现口径（进程内 + 按内容指纹缓存）。
 * 没有 story CLI 时自动跳过并退出 0（基准不是门禁）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { locateStoryCli } from '../lib/story-cli/locate.js';
import { StoryCli } from '../lib/story-cli/api.js';
import { runStoryCli } from '../lib/story-cli/run.js';
import { evaluate } from '../lib/gates/chain.js';

const execFileAsync = promisify(execFile);
const N = Math.max(1, Number(process.argv[2]) || 60);
const located = locateStoryCli();
if (!located) {
  console.log('未找到 story CLI，跳过基准。');
  process.exit(0);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inkwell-bench-'));
const body = '雨落在青石板上，巷口的灯忽明忽暗。她握紧那封信，指尖发白，心里盘算着明天的路该怎么走。老宋在门后咳了一声，没有说话。';
const time = async (fn, n = 1) => {
  const list = [];
  for (let i = 0; i < n; i += 1) {
    const s = performance.now();
    await fn(i);
    list.push(performance.now() - s);
  }
  list.sort((a, b) => a - b);
  return { median: list[Math.floor(n / 2)], min: list[0], list };
};
const ratio = (a, b) => (b > 0 ? `${(a / b).toFixed(1)}×` : '—');

try {
  execFileSync(process.execPath, [located.file, 'init', '基准书', '--dir', root, '--force'], { stdio: 'ignore' });
  for (let c = 1; c <= N; c += 1) {
    const lines = ['---', `title: 第${c}章`, `number: ${c}`, 'characters: []', 'word-count: 0', '---', ''];
    for (let i = 0; i < 20; i += 1) lines.push(`第${i + 1}段。${body}`, '');
    fs.writeFileSync(path.join(root, 'chapters', `chapter-${String(c).padStart(2, '0')}.md`), lines.join('\n'), 'utf8');
  }
  const file = path.join(root, 'chapters', 'chapter-01.md');
  const text = fs.readFileSync(file, 'utf8');
  const cmdOf = (located.kind === 'script' ? [located.interpreter || process.execPath, located.file] : [located.file]);
  const legacy = async (args, input) => {
    const child = execFile(cmdOf[0], [...cmdOf.slice(1), ...args, '--json'], { maxBuffer: 32 * 1024 * 1024 });
    if (typeof input === 'string') child.stdin.end(input, 'utf8');
    await new Promise((resolve) => child.on('close', resolve));
  };

  console.log(`场景：${N} 章项目，单章 ${text.length} 字符\n`);
  const helpLegacy = await time(() => legacy(['--help']), 5);
  const helpNew = await time(() => runStoryCli({ located, args: ['--help'] }), 5);
  console.log(`[1] story --help             旧子进程 ${helpLegacy.median.toFixed(1)}ms → 进程内 ${helpNew.median.toFixed(2)}ms  (${ratio(helpLegacy.median, helpNew.median)})`);

  const seq = [
    ['prose', ['prose', '-'], text], ['voices', ['voices', '-', '--path', root], text],
    ['mentions', ['mentions', '--path', root]], ['names', ['names', '沈舟', '--path', root]],
    ['continuity', ['continuity', '--path', root]], ['clues', ['clues', '--path', root]],
  ];
  const legacySix = await time(async () => { await Promise.all(seq.map(([, a, input]) => legacy(a, input))); }, 3);
  const clearCaches = () => {
    for (const rel of ['.inkwell/cache', '墨井/cache']) {
      try { fs.rmSync(path.join(root, rel), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  };
  clearCaches();
  const freshCli = await StoryCli.create({ projectRoot: root, force: true });
  const coldSix = await time(async () => {
    await Promise.all([freshCli.prose(text, root), freshCli.voices(text, root), freshCli.mentions(root), freshCli.names(root, ['沈舟']), freshCli.continuity(root), freshCli.clues(root)]);
  }, 1);
  const warmSix = await time(async () => {
    await Promise.all([freshCli.prose(text, root), freshCli.voices(text, root), freshCli.mentions(root), freshCli.names(root, ['沈舟']), freshCli.continuity(root), freshCli.clues(root)]);
  }, 5);
  console.log(`[2] 门禁 6 个外部命令          旧子进程并行 ${legacySix.median.toFixed(0)}ms → 进程内首次 ${coldSix.median.toFixed(0)}ms (${ratio(legacySix.median, coldSix.median)}) / 同状态复评 ${warmSix.median.toFixed(1)}ms (${ratio(legacySix.median, warmSix.median)})`);

  clearCaches();
  const fresh = await StoryCli.create({ projectRoot: root, force: true });
  const cold = await time(() => evaluate({ projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: fresh, forCommit: true }), 1);
  const warm = await time(() => evaluate({ projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: fresh, forCommit: true }), 5);
  console.log(`[3] 完整判定链 evaluate        冷启动（首次无缓存） ${cold.median.toFixed(0)}ms → 同状态复评 ${warm.median.toFixed(1)}ms  (${ratio(cold.median, warm.median)})`);
  console.log(`    相对旧子进程 6 命令并行：首次 ${ratio(legacySix.median, cold.median)}，复评 ${ratio(legacySix.median, warm.median)}`);

  // [4] 新进程冷启动（项目状态已知、命中磁盘内容指纹缓存）：子进程内只计时 create+evaluate
  const childScript = path.join(os.tmpdir(), `inkwell-bench-child-${process.pid}.mjs`);
  fs.writeFileSync(childScript, [
    `import { performance } from 'node:perf_hooks';`,
    `const { StoryCli } = await import(${JSON.stringify(new URL('../lib/story-cli/api.js', import.meta.url).href)});`,
    `const { evaluate } = await import(${JSON.stringify(new URL('../lib/gates/chain.js', import.meta.url).href)});`,
    `const t0 = performance.now();`,
    `const cli = await StoryCli.create({ projectRoot: ${JSON.stringify(root)}, force: false });`,
    `const res = await evaluate({ projectRoot: ${JSON.stringify(root)}, chapterPath: ${JSON.stringify(file)}, chapter: 1, strict: true, storyCli: cli, forCommit: true });`,
    `console.log(JSON.stringify({ ms: performance.now() - t0, verdict: res.verdict }));`,
  ].join('\n'), 'utf8');
  const childTimes = [];
  let childVerdict = null;
  try {
    for (let i = 0; i < 3; i += 1) {
      const out = execFileSync(process.execPath, [childScript], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      const parsed = JSON.parse(out.trim().split(/\r?\n/).pop());
      childTimes.push(parsed.ms);
      childVerdict = parsed.verdict;
    }
  } finally {
    try { fs.rmSync(childScript, { force: true }); } catch { /* ignore */ }
  }
  childTimes.sort((a, b) => a - b);
  const childMed = childTimes[Math.floor(childTimes.length / 2)] || 0;
  console.log(`[4] 新进程冷启动（已知状态）create+evaluate ${childMed.toFixed(1)}ms（verdict=${childVerdict}）→ 相对旧子进程 6 命令并行 ${ratio(legacySix.median, childMed)}`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
