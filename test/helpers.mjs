/** 测试辅助：临时目录（绝不碰作者作品目录）。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const created = [];

export function tempDir(prefix = 'inkwell-test-') {
  // realpath.native 归一化：CI 的 TEMP 常是 8.3 短路径（如 C:\Users\RUNNER~1\...），
  // 只有 native 版本会展开成真实长路径，与 lib/core/fs-safe.js 的越界检查口径一致。
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

export function cleanupAll() {
  for (const dir of created) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
  created.length = 0;
}

process.on('exit', cleanupAll);

/** 建一个最小 story 项目骨架（不依赖 CLI，便于纯单元测试）。 */
export function makeProject(prefix = 'inkwell-proj-') {
  const root = tempDir(prefix);
  fs.mkdirSync(path.join(root, 'chapters'), { recursive: true });
  fs.mkdirSync(path.join(root, 'continuity'), { recursive: true });
  fs.mkdirSync(path.join(root, 'characters'), { recursive: true });
  fs.mkdirSync(path.join(root, '.inkwell', 'staging'), { recursive: true });
  fs.mkdirSync(path.join(root, '墨井', 'audit'), { recursive: true });
  fs.writeFileSync(path.join(root, 'story.md'), [
    '---',
    'title: 测试书',
    'schema-version: 2',
    'genre: 都市',
    'pov: third-person-limited',
    'tense: past',
    '---',
    '',
    '# 测试书',
    '',
    '## Synopsis',
    '',
    '测试用的最小项目。',
    '',
  ].join('\n'), 'utf8');
  return root;
}

/** 写一章正文（带 frontmatter）。 */
export function writeChapter(root, number, body, extra = {}) {
  const file = path.join(root, 'chapters', `chapter-${String(number).padStart(2, '0')}.md`);
  const entries = [
    ['title', `第${number}章`],
    ['number', String(number)],
    ['characters', extra.characters ? `[${[].concat(extra.characters).join(', ')}]` : '[]'],
    ['word-count', '0'],
    ...Object.entries(extra)
      .filter(([k]) => k !== 'characters')
      .map(([k, v]) => [k, Array.isArray(v) ? `[${v.join(', ')}]` : String(v)]),
  ];
  const fm = ['---', ...entries.map(([k, v]) => `${k}: ${v}`), '---', ''].join('\n');
  fs.writeFileSync(file, fm + body, 'utf8');
  return file;
}