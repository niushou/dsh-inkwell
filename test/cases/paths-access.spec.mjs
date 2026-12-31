import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, tempDir } from '../helpers.mjs';
import { guardWriteIntent, guardRoleScope } from '../../index.js';
import { classifyWriteTarget, ROLE_WRITE_SCOPE } from '../../lib/core/paths.js';
import { mergeConfig, normalizeConfig, loadConfig } from '../../lib/core/config.js';

const PLUGIN_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLI_PATH = path.join(PLUGIN_ROOT, 'cli', 'inkwell.mjs');
const CORDIS_PATCH = path.join(PLUGIN_ROOT, 'cordis.patch.yml');

async function importNew(rel) {
  try {
    return await import(new URL(rel, import.meta.url).href);
  } catch (err) {
    throw new Error(`缺少新版模块（${rel}）：${err && err.message ? err.message : String(err)}`);
  }
}

function runCli(args, cwd) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: cwd || PLUGIN_ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, NO_COLOR: '1' },
  });
  return { code: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('W2 路径与角色矩阵', () => {
  test('assertRealInside 拒绝指向项目外的 junction 逃逸与链接内不存在的新路径', async () => {
    const fsSafe = await importNew('../../lib/core/fs-safe.js');
    assert.equal(typeof fsSafe.assertRealInside, 'function', 'fs-safe 必须导出 assertRealInside');

    const root = makeProject();
    const outside = tempDir('inkwell-outside-');
    fs.mkdirSync(path.join(outside, 'chapters'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'chapters', 'secret.md'), '外部敏感文件', 'utf8');

    const linkOut = path.join(root, 'escape-junction');
    fs.symlinkSync(outside, linkOut, 'junction');

    assert.throws(() => fsSafe.assertRealInside(root, path.join(linkOut, 'chapters', 'secret.md')),
      (e) => e && e.code === 'PATH_ESCAPE');
    assert.throws(() => fsSafe.assertRealInside(root, path.join(linkOut, 'brand-new-dir', 'new.md')),
      (e) => e && e.code === 'PATH_ESCAPE');

    const deny = guardWriteIntent({
      name: 'write',
      arguments: { path: path.join(linkOut, 'notes.md'), content: '越界写入' },
      agent: { session: 'sess-escape' },
    }, {}, root);
    assert.ok(typeof deny === 'string' && deny.length > 0, `经 junction 写出项目外必须拒绝：${String(deny)}`);

    const okInside = fsSafe.assertRealInside(root, path.join(root, '.inkwell', 'staging', 'draft-ok.md'));
    assert.ok(fs.realpathSync.native(root) && typeof okInside === 'string');
  });

  test('项目内指向 chapters 的 junction 穿透写入被 realpath 识别为真相源拒绝', () => {
    const root = makeProject();
    const linkIn = path.join(root, '.inkwell', 'staging', 'backdoor-to-chapters');
    fs.symlinkSync(path.join(root, 'chapters'), linkIn, 'junction');
    const target = path.join(linkIn, 'chapter-99.md');

    const denied = guardWriteIntent({ name: 'write', arguments: { path: target, content: '穿透正文' } }, {}, root);
    assert.ok(typeof denied === 'string' && denied.includes('真相源'),
      `junction 指向 chapters 的写入必须被识别为真相源并拒绝，实际：${String(denied)}`);
    assert.ok(!fs.existsSync(path.join(root, 'chapters', 'chapter-99.md')));
  });

  test('单文件真相源、配置/锁文件与事务控制目录全部禁止原始写入（含 apply_patch 多文件）', () => {
    const root = makeProject();
    const mustDeny = [
      path.join(root, 'story.md'),
      path.join(root, 'style-sheet.md'),
      path.join(root, '墨井', 'config.json'),
      path.join(root, '墨井', 'config.json.lock'),
      path.join(root, '墨井', 'audit', 'acks.json'),
      path.join(root, '墨井', 'audit', 'acks.json.lock'),
      path.join(root, '墨井', 'ledger', '.commit.lock'),
      path.join(root, '.inkwell', 'versions', 'chapter-01', '1-abc.md'),
      path.join(root, '.inkwell', 'candidates', 'cand-1.md'),
      path.join(root, '.inkwell', 'submitted', 'archived.md'),
      path.join(root, 'chapters', 'chapter-01.md'),
      path.join(root, 'characters', '林澈.md'),
      path.join(root, 'plot', '主线.md'),
    ];
    for (const target of mustDeny) {
      const denied = guardWriteIntent({ name: 'write', arguments: { path: target, content: 'x' } }, {}, root);
      assert.ok(typeof denied === 'string' && denied.length > 0, `原始写入必须拒绝：${target}`);
      const editDenied = guardWriteIntent({ name: 'edit', arguments: { file_path: target } }, {}, root);
      assert.ok(typeof editDenied === 'string' && editDenied.length > 0, `edit 也必须拒绝：${target}`);
    }

    const patch = [
      '*** Begin Patch',
      '*** Update File: .inkwell/staging/ok-draft.md',
      '+草稿更新',
      '*** Update File: 墨井/audit/acks.json',
      '+{"fake":true}',
      '*** End Patch',
    ].join('\n');
    const patchDeny = guardWriteIntent({ name: 'apply_patch', arguments: { patch } }, {}, root);
    assert.ok(typeof patchDeny === 'string' && patchDeny.length > 0, 'apply_patch 混合合法与非法目标必须整批拒绝');

    assert.equal(guardWriteIntent({ name: 'write', arguments: { path: path.join(root, '.inkwell', 'staging', 'only.md') } }, {}, root), null);
  });

  test('角色读写矩阵分离：审校可读正文与细纲不可写真相源，各角色仅写专属工作区', async () => {
    const policy = await importNew('../../lib/core/role-policy.js');
    assert.deepEqual([...policy.ROLE_IDS].sort(), [
      'inkwell-architect', 'inkwell-characterizer', 'inkwell-chief', 'inkwell-continuity',
      'inkwell-keeper', 'inkwell-lint', 'inkwell-scout', 'inkwell-writer',
    ].sort());
    assert.equal(typeof policy.canRoleReadPath, 'function');
    assert.equal(typeof policy.canRoleRawFsWrite, 'function');

    const root = makeProject();
    for (const role of ['inkwell-continuity', 'inkwell-lint']) {
      for (const rel of ['chapters/a.md', '大纲/o.md', 'characters/c.md', 'continuity/c.md', 'plot/p.md']) {
        assert.equal(policy.canRoleReadPath(root, role, path.join(root, rel)), true,
          `${role} 必须能读 ${rel}（消除审校读不了正文死锁）`);
      }
      assert.equal(policy.canRoleRawFsWrite(root, role, path.join(root, 'chapters/a.md')), false);
    }
    for (const role of ['inkwell-chief', 'inkwell-architect', 'inkwell-characterizer', 'inkwell-scout', 'inkwell-writer', 'inkwell-continuity', 'inkwell-lint', 'inkwell-keeper']) {
      assert.equal(policy.canRoleReadPath(root, role, path.join(root, '墨井/memory/m.md')), false,
        `${role} 不得 raw fs 读墨井/memory（四视投影只能走 inkwell_memory_search）`);
    }

    const p = (rel) => path.join(root, rel);
    assert.equal(policy.canRoleRawFsWrite(root, 'inkwell-writer', p('.inkwell/staging/c1.md')), true);
    assert.equal(policy.canRoleRawFsWrite(root, 'inkwell-writer', p('.inkwell/work/writer/note.md')), true);
    assert.equal(policy.canRoleRawFsWrite(root, 'inkwell-writer', p('.inkwell/work/chief/note.md')), false);
    assert.equal(policy.canRoleRawFsWrite(root, 'inkwell-architect', p('大纲/细纲_第001章.md')), false, 'architect 细纲须走受控工具而非 raw fs');
    assert.equal(policy.canRoleRawFsWrite(root, 'inkwell-architect', p('.inkwell/staging/outline/细纲_第001章.md')), true);
    assert.equal(policy.canRoleRawFsWrite(root, 'inkwell-characterizer', p('characters/林澈.md')), false);
    assert.equal(policy.canRoleRawFsWrite(root, 'inkwell-characterizer', p('.inkwell/work/characterizer/林澈.md')), true);
    assert.equal(policy.canRoleRawFsWrite(root, 'inkwell-keeper', p('账本/state.json')), false);
    assert.equal(policy.canRoleRawFsWrite(root, 'inkwell-keeper', p('.inkwell/work/keeper/review.md')), true);
    assert.equal(policy.canRoleRawFsWrite(root, 'inkwell-chief', p('墨井/audit/acks.json')), false);
    assert.equal(policy.canRoleRawFsWrite(root, 'inkwell-chief', p('.inkwell/work/chief/task.md')), true);

    const guardW = guardRoleScope({
      name: 'write',
      arguments: { path: p('参考资料/ref.md') },
      agent: { session: 'sess-writer-raw' },
    }, {}, root, null, { presetForSession: () => 'inkwell-writer' });
    assert.ok(typeof guardW === 'string' && guardW.includes('inkwell-writer'));
    assert.ok(ROLE_WRITE_SCOPE['inkwell-writer']);
  });

  test('cordis.patch.yml 中全部 8 个角色 preset 均不挂载 shell/bash/pwsh 工具', () => {
    const text = fs.readFileSync(CORDIS_PATCH, 'utf8');
    const chunks = text.split(/\r?\n(?= {2,4}- id: preset-inkwell-)/).filter((c) => c.trimStart().startsWith('- id: preset-inkwell-'));
    assert.equal(chunks.length, 8, `cordis.patch.yml 应含 8 个角色 preset 段，实际 ${chunks.length}`);

    const seenIds = new Set();
    for (const chunk of chunks) {
      const idMatch = chunk.match(/^\s+id:\s*([a-z0-9-]+)\s*$/m);
      assert.ok(idMatch, `preset 段缺少 config.id：${chunk.slice(0, 80)}`);
      seenIds.add(idMatch[1]);
      const pluginIds = [...chunk.matchAll(/^\s+- id:\s*([^\s#]+)\s*$/gm)].map((m) => m[1]);
      const pluginNames = [...chunk.matchAll(/^\s+name:\s*['"]?(@deepseek-ai\/[^\s'"]+)/gm)].map((m) => m[1]);
      for (const pid of pluginIds) {
        assert.ok(!/^(bash|shell|pwsh|powershell|terminal|cmd|exec)$/i.test(pid), `${idMatch[1]} 不得挂 shell 工具插件 id=${pid}`);
      }
      for (const pname of pluginNames) {
        assert.ok(!/dsh-tool-(bash|shell|pwsh|powershell|terminal|exec)/i.test(pname), `${idMatch[1]} 不得挂 shell 插件 ${pname}`);
      }
    }
    assert.ok(seenIds.has('inkwell-chief') && seenIds.has('inkwell-writer') && seenIds.has('inkwell-lint'));
  });

  test('proseDir 单层安全校验、数字空串跳过、真相源自定义目录拦截与配置 CAS', async () => {
    assert.equal(normalizeConfig({ proseDir: '正文手稿' }).proseDir, '正文手稿');
    for (const bad of ['../outside', 'a/b', 'a\\b', '.', '..', '.inkwell', '墨井', 'C:\\evil', 'bad|name']) {
      assert.equal(normalizeConfig({ proseDir: bad }).proseDir, 'chapters', `非法 proseDir 必须回退 chapters：${bad}`);
    }
    assert.equal(normalizeConfig({ root: 'C:\\abs\\other' }).root, DEFAULT_ROOT_VALUE());
    assert.equal(mergeConfig({ maxParallel: 4 }, { maxParallel: '' }).maxParallel, 4, '数字空串不得覆盖已有数值');
    assert.equal(mergeConfig({ maxParallel: 4 }, { maxParallel: '   ' }).maxParallel, 4);

    const root = makeProject();
    fs.mkdirSync(path.join(root, '正文手稿'), { recursive: true });
    const customTarget = path.join(root, '正文手稿', 'chapter-02.md');
    assert.equal(classifyWriteTarget(root, customTarget, { proseDir: '正文手稿' }).blocked, true);
    assert.ok(String(guardWriteIntent({ name: 'write', arguments: { path: customTarget } }, { proseDir: '正文手稿' }, root) || '').includes('真相源'));

    const cfgMod = await importNew('../../lib/core/config.js');
    assert.equal(typeof cfgMod.saveConfigPatch, 'function', 'config.js 必须导出 saveConfigPatch');
    assert.equal(typeof cfgMod.saveProfile, 'function');
    assert.equal(typeof cfgMod.readConfigFile, 'function');

    const saved = cfgMod.saveConfigPatch(root, { strict: false, maxParallel: 4 });
    assert.equal(saved.config.strict, false);
    assert.equal(loadConfig(root).maxParallel, 4);
    const beforeSha = cfgMod.readConfigFile(root).sha256;
    cfgMod.saveConfigPatch(root, { maxParallel: 5 }, { expectedSha256: beforeSha });
    assert.throws(
      () => cfgMod.saveConfigPatch(root, { maxParallel: 6 }, { expectedSha256: beforeSha }),
      (e) => e && e.code === 'CONFIG_CONFLICT',
    );
    assert.throws(() => cfgMod.saveConfigPatch(root, { unknownHackKey: 1 }), (e) => e && e.code === 'CONFIG_INVALID');
    assert.equal(loadConfig(root).maxParallel, 5, '冲突与非法补丁不得破坏原配置');

    fs.writeFileSync(path.join(root, '墨井', 'config.json'), '{ bad json', 'utf8');
    assert.ok(typeof loadConfig(root)._fileError === 'string' && loadConfig(root)._fileError.length > 0);
  });

  test('CLI init 幂等建骨架与配置、config 独立布尔开关 --k=v 与 --no- 形式生效', () => {
    const parent = tempDir('inkwell-cli-init-');
    const bookDir = path.join(parent, '新书甲');
    const init1 = runCli(['init', '--title=青石渡口', '--dir', bookDir, '--json'], parent);
    assert.equal(init1.code, 0, `init 失败：${init1.stdout}\n${init1.stderr}`);
    assert.ok(fs.existsSync(path.join(bookDir, '墨井', 'config.json')));
    const cfgPath = path.join(bookDir, '墨井', 'config.json');
    const firstText = fs.readFileSync(cfgPath, 'utf8');
    assert.ok(JSON.parse(firstText).strict === true);

    const init2 = runCli(['init', '--title', '青石渡口', '--dir', bookDir], parent);
    assert.equal(init2.code, 0);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), firstText, '重复 init 不得覆盖已有墨井配置');

    const setOn = runCli(['config', '--project', bookDir, '--outline-contract=true', '--hero-required=true'], parent);
    assert.equal(setOn.code, 0, `config 设置失败：${setOn.stdout}`);
    assert.equal(loadConfig(bookDir).outlineContractStrict, true);
    assert.equal(loadConfig(bookDir).heroJourneyRequired, true);

    const setOff = runCli(['config', '--project', bookDir, '--outline-contract=false'], parent);
    assert.equal(setOff.code, 0, `config 关闭失败：${setOff.stdout}`);
    assert.equal(loadConfig(bookDir).outlineContractStrict, false);
    assert.equal(loadConfig(bookDir).heroJourneyRequired, true, '独立开关互不影响其它布尔键');

    const noStrict = runCli(['config', '--project', bookDir, '--no-strict'], parent);
    assert.equal(noStrict.code, 0, `--no-strict 失败：${noStrict.stdout}`);
    assert.equal(loadConfig(bookDir).strict, false);
  });
});

function DEFAULT_ROOT_VALUE() {
  return normalizeConfig({}).root;
}
