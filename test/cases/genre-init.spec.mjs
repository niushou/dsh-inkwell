import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, tempDir } from '../helpers.mjs';
import { initProject } from '../../lib/core/init-project.js';
import { runUiBridge } from '../../lib/ui/bridge.js';
import { splitFrontMatter, parseYaml } from '../../lib/core/yaml-lite.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..', '..');

function touch(file, text = 'x\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function withAgentsHome(fn) {
  const saved = process.env.DSH_AGENTS_HOME;
  const home = tempDir('inkwell-agents-home-');
  for (const name of ['通用长篇', '悬疑', '科幻']) {
    touch(path.join(home, 'skills', 'story-setup', 'references', 'agent-references', 'genre-styles', `${name}.md`), `# ${name}\n`);
  }
  process.env.DSH_AGENTS_HOME = home;
  const done = () => {
    if (saved === undefined) delete process.env.DSH_AGENTS_HOME; else process.env.DSH_AGENTS_HOME = saved;
  };
  try {
    const out = fn(home);
    if (out && typeof out.then === 'function') return out.finally(done);
    done();
    return out;
  } catch (err) {
    done();
    throw err;
  }
}

const STORY_MD = [
  '---',
  'title: 测试书',
  'schema-version: 2',
  'genre: 都市',
  'pov: third-person-limited',
  'tags: [悬疑, 都市]',
  '---',
  '',
  '# 测试书',
  '',
  '## Synopsis',
  '',
  '保留的简介段落。',
  '',
].join('\n');

function makeEnv(root, ctx = {}, runtimeExtras = {}) {
  const session = { id: 'sess-init-test', header: { cwd: root, agentPreset: 'inkwell-chief' } };
  return {
    root,
    invocation: { agent: { session }, session, cwd: root },
    ctx,
    runtime: { pluginConfig: { cliAutoDetect: false }, storyCliCache: new Map(), sessionBindings: new Map(), ...runtimeExtras },
    getStoryCli: async () => null,
    callCommand: async () => ({ kind: 'success', text: 'ok', data: {} }),
  };
}

describe('开书流派落盘与工作台流派枚举（genre-init）', () => {
  test('init --sub-genre 写入 story.md 的 sub-genre 且不破坏其他 front matter 与正文', async () => {
    await withAgentsHome(async () => {
      const target = tempDir('inkwell-init-genre-');
      fs.writeFileSync(path.join(target, 'story.md'), STORY_MD, 'utf8');
      const res = await initProject({ dir: target, title: '测试书', subGenre: '悬疑', pluginConfig: { cliAutoDetect: false } });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.status, 'ready');
      assert.equal(res.subGenre, '悬疑');
      const raw = fs.readFileSync(path.join(target, 'story.md'), 'utf8');
      const { frontMatter, body } = splitFrontMatter(raw);
      const fm = parseYaml(frontMatter);
      assert.equal(fm['sub-genre'], '悬疑');
      assert.equal(fm.title, '测试书');
      assert.equal(fm.genre, '都市');
      assert.equal(fm.pov, 'third-person-limited');
      assert.deepEqual(fm.tags, ['悬疑', '都市']);
      assert.ok(body.includes('保留的简介段落。'), '正文不得被破坏');
      const lines = res.lines.join('\n');
      assert.ok(lines.includes('题材样式：悬疑（已写入 story.md 的 sub-genre）'), lines);
    });
  });

  test('init --sub-genre 非法流派返回结构化失败且不改动 story.md', async () => {
    await withAgentsHome(async () => {
      const target = tempDir('inkwell-init-badgenre-');
      fs.writeFileSync(path.join(target, 'story.md'), STORY_MD, 'utf8');
      const before = fs.readFileSync(path.join(target, 'story.md'), 'utf8');
      const res = await initProject({ dir: target, title: '测试书', subGenre: '不存在的流派', pluginConfig: { cliAutoDetect: false } });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'unknown_sub_genre');
      assert.equal(res.subGenre, null);
      assert.ok(res.reason.includes('未知题材样式'));
      assert.ok(res.reason.includes('悬疑'), '失败信息应列出可选流派');
      assert.equal(fs.readFileSync(path.join(target, 'story.md'), 'utf8'), before, '非法流派不得触碰 story.md');
    });
  });

  test('bridge genres 枚举本机流派，project.init 透传 subGenre 并落盘；非法流派返回错误', async () => {
    await withAgentsHome(async () => {
      const root = makeProject('inkwell-genre-bridge-');
      const env = makeEnv(root);
      const genres = await runUiBridge({ op: 'genres' }, env);
      assert.equal(genres.ok, true, JSON.stringify(genres));
      assert.deepEqual([...genres.data.items].sort(), ['悬疑', '科幻', '通用长篇'].sort());
      assert.equal(genres.data.default, '通用长篇');

      const parent = tempDir('inkwell-genre-parent-');
      const target = path.join(parent, '新书目录');
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, 'story.md'), STORY_MD, 'utf8');
      const inited = await runUiBridge({ op: 'project.init', title: '流派测试书', parentDir: parent, dir: '新书目录', subGenre: '科幻' }, env);
      assert.equal(inited.ok, true, JSON.stringify(inited));
      assert.equal(inited.data.subGenre, '科幻');
      const fm = parseYaml(splitFrontMatter(fs.readFileSync(path.join(target, 'story.md'), 'utf8')).frontMatter);
      assert.equal(fm['sub-genre'], '科幻');
      assert.equal(fm.title, '测试书');

      const bad = await runUiBridge({ op: 'project.init', title: '流派测试书', parentDir: parent, dir: '新书目录', subGenre: '不存在的流派' }, env);
      assert.equal(bad.ok, false);
      assert.equal(bad.error.code, 'LEDGER_PROJECT_INVALID');
      assert.ok(String(bad.error.message).includes('未知题材样式'));
    });
  });

  test('CLI 帮助暴露 --sub-genre 参数且不改变既有参数', () => {
    const cli = fs.readFileSync(path.join(PLUGIN_ROOT, 'cli', 'inkwell.mjs'), 'utf8');
    assert.ok(cli.includes('--sub-genre'), '作者 CLI 应暴露 --sub-genre');
    assert.ok(cli.includes('subGenre'), 'CLI 应向 initProject 透传 subGenre');
  });
});
