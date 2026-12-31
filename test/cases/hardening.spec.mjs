import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, writeChapter, tempDir } from '../helpers.mjs';

async function importNew(rel) {
  try {
    return await import(new URL(rel, import.meta.url).href);
  } catch (err) {
    throw new Error(`无法加载 ${rel}：${err && err.message ? err.message : String(err)}`);
  }
}

describe('加固回归：边界条件、路径安全与口径一致', () => {
  test('自定义 proseDir：写入与读取（listChapters/readChapter/commit）口径一致', async () => {
    const { listChapters, readChapter, chaptersDirOf } = await importNew('../../lib/ledger/story-project.js');
    const { promoteStagingFile } = await importNew('../../lib/ledger/candidates.js');
    const { normalizeConfig } = await importNew('../../lib/core/config.js');
    const root = makeProject('hard-prosedir-');
    fs.writeFileSync(path.join(root, '墨井', 'config.json'), JSON.stringify({ proseDir: '正文手稿' }), 'utf8');
    assert.equal(chaptersDirOf(root), path.join(root, '正文手稿'));
    const staging = path.join(root, '.inkwell', 'staging', 'draft-01.md');
    fs.writeFileSync(staging, '---\ntitle: 第1章\nnumber: 1\n---\n\n正文。\n', 'utf8');
    const res = promoteStagingFile({ root, chapter: 1, sourcePath: staging, mode: 'append', config: normalizeConfig({ proseDir: '正文手稿' }) });
    assert.equal(res.ok, true, res.reason || '');
    assert.ok(fs.existsSync(path.join(root, '正文手稿', 'chapter-01.md')));
    const listed = listChapters(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].fileNumber, 1);
    assert.ok(readChapter(root, 1).body.includes('正文'));
    assert.equal(readChapter(root, 1).file, path.join(root, '正文手稿', 'chapter-01.md'));
  });

  test('proseDir 校验拒绝保留名与隐藏目录，避免把正文写进结构目录', async () => {
    const { normalizeConfig } = await importNew('../../lib/core/config.js');
    for (const bad of ['大纲', 'characters', 'continuity', 'story.md', 'style-sheet.md', '.hidden', '墨井']) {
      assert.equal(normalizeConfig({ proseDir: bad }).proseDir, 'chapters', `必须拒绝保留名：${bad}`);
    }
    assert.equal(normalizeConfig({ proseDir: '正文手稿' }).proseDir, '正文手稿');
  });

  test('记忆 scope.value 路径穿越被 validateRecord / writeRecord / recordDir 拒绝', async () => {
    const { validateRecord, writeRecord, recordDir, newRecordId } = await importNew('../../lib/memory/store.js');
    const root = makeProject('hard-memory-');
    const base = {
      id: newRecordId(), scope: { level: 'book', value: '../../outside' }, kind: 'world_fact',
      assertion: '穿越测试', source: { kind: 'explicit_user', ref: 'test', confidence: 'high' },
      status: 'active', valid_from: '2026-12-31',
    };
    assert.ok(validateRecord(base).some((e) => e.includes('scope.value')), 'validateRecord 必须报错');
    assert.throws(() => writeRecord(root, base), (e) => e.code === 'MEMORY_SCHEMA_INVALID');
    assert.throws(() => recordDir(root, { level: 'book', value: '..\\..\\evil' }), (e) => e.code === 'MEMORY_SCHEMA_INVALID');
    assert.ok(!fs.existsSync(path.join(path.dirname(root), 'outside')));
    const good = { ...base, scope: { level: 'book', value: '甲书' } };
    assert.deepEqual(validateRecord(good), []);
    assert.ok(writeRecord(root, good).startsWith(path.join(root, '墨井', 'memory', 'book', '甲书', 'records')));
  });

  test('yaml-lite：映射列表项内的同缩进嵌套序列可解析', async () => {
    const { parseYaml } = await importNew('../../lib/core/yaml-lite.js');
    const parsed = parseYaml(['list:', '- key: v', '  items:', '  - a', '  - b', '- name: 第二条'].join('\n'));
    assert.equal(parsed.list.length, 2);
    assert.equal(parsed.list[0].key, 'v');
    assert.deepEqual(parsed.list[0].items, ['a', 'b']);
    assert.equal(parsed.list[1].name, '第二条');
  });

  test('任务包装配：修订第一章时前章摘录不得误取最后一章', async () => {
    const { buildDepGraph } = await importNew('../../lib/context/dep-graph.js');
    const { packTaskPackage } = await importNew('../../lib/context/packer.js');
    const root = makeProject('hard-pack-');
    fs.mkdirSync(path.join(root, '大纲'), { recursive: true });
    fs.writeFileSync(path.join(root, '大纲', '细纲_第001章.md'), '---\ntitle: 第1章\ncharacters: []\n---\n\n- 开场\n', 'utf8');
    writeChapter(root, 1, '第一章正文内容。\n');
    writeChapter(root, 2, '第二章正文内容。\n');
    writeChapter(root, 3, '第三章独一无二的尾章正文内容。\n');
    const graph = buildDepGraph(root, 1);
    const packed = packTaskPackage({ projectRoot: root, depGraph: graph, budgetTokens: 12000, records: [], config: {} });
    assert.ok(!packed.text.includes('第三章独一无二的尾章正文内容'), '第一章前面没有章节，不应出现其它章结尾摘录');
  });

  test('工具分类与路径提取覆盖 delete/move/rename 类工具与目标参数', async () => {
    const { classifyToolKind, extractTargetPaths } = await importNew('../../lib/core/project-context.js');
    for (const name of ['delete_file', 'move_file', 'rename', 'remove_path', 'truncate_file', 'copy_file']) {
      assert.equal(classifyToolKind(name), 'write', `${name} 必须按写工具管控`);
    }
    assert.equal(classifyToolKind('read_image'), 'read');
    const targets = extractTargetPaths({ name: 'move_file', arguments: { path: 'chapters/chapter-01.md', destination: '.inkwell/staging/x.md' } });
    assert.ok(targets.includes('chapters/chapter-01.md'));
    assert.ok(targets.includes('.inkwell/staging/x.md'));
    const filesTargets = extractTargetPaths({ name: 'edit_files', arguments: { files: [{ path: 'a.md' }, { file_path: 'b.md' }] } });
    assert.deepEqual(filesTargets, ['a.md', 'b.md']);
  });

  test('审校 grounding 严重度与门禁级别同口径：S1 视为 blocking，minor 保持待裁决', async () => {
    const { groundReviewFindings } = await importNew('../../lib/plugin/review-protocol.js');
    const out = groundReviewFindings('夜雨落在渡口。', [
      { issue: 'S1 问题', evidence: '夜雨落在渡口', severity: 'S1' },
      { issue: 'minor 问题', evidence: '夜雨落在渡口', severity: 'minor' },
      { issue: 'low 问题', evidence: '夜雨落在渡口', severity: 'low' },
    ], { defaultRuleId: 'INK-REV-TEST', reviewer: 'lint' });
    assert.equal(out[0].gate, 'blocking');
    assert.equal(out[1].gate, 'review_required');
    assert.equal(out[2].gate, 'advisory');
  });

  test('场景需求对象形式支持 regex 字符串与正文字符串形式等价', async () => {
    const { checkDependencyClosure } = await importNew('../../lib/gates/inkwell-rules.js');
    const text = '黄昏时分，渡口起风了。';
    const obj = checkDependencyClosure({ text, requiredScenes: [{ regex: '渡口(的)?灯|起风' }], location: 'x' });
    assert.equal(obj.ok, true);
    const str = checkDependencyClosure({ text, requiredScenes: ['/起风(了)?/'], location: 'x' });
    assert.equal(str.ok, true);
    const miss = checkDependencyClosure({ text, requiredScenes: [{ regex: '钟楼' }], location: 'x' });
    assert.equal(miss.ok, false);
    assert.ok(miss.findings.some((f) => f.ruleId === 'INK-DEP-001'));
  });

  test('story CLI 缓存内容指纹：稳定可复算，改内容/增删文件都失效', async () => {
    const { StoryCli } = await importNew('../../lib/story-cli/api.js');
    const root = makeProject('hard-cli-fp-');
    const cli = await StoryCli.create({ projectRoot: root, force: true });
    if (!cli.available) return;
    const storyFile = path.join(root, 'story.md');
    fs.writeFileSync(storyFile, '---\ntitle: 缓存测试\n---\n\n# 缓存测试\n', 'utf8');
    const fp1 = cli.fingerprint(root);
    assert.match(fp1, /^[0-9a-f]{64}$/);
    assert.equal(cli.fingerprint(root), fp1, '内容未变时指纹必须稳定');
    // 等长改写：仅 stat 大小无法发现，必须靠内容/时间戳变化
    fs.writeFileSync(storyFile, '---\ntitle: 缓存测试\n---\n\n# 缓存实验\n', 'utf8');
    const fp2 = cli.fingerprint(root);
    assert.notEqual(fp2, fp1, '文件内容改变必须使指纹失效');
    const extra = path.join(root, 'characters', '甲.md');
    fs.writeFileSync(extra, '---\nname: 甲\n---\n\n角色。\n', 'utf8');
    const fp3 = cli.fingerprint(root);
    assert.notEqual(fp3, fp2, '新增文件必须使指纹失效');
    fs.unlinkSync(extra);
    const fp4 = cli.fingerprint(root);
    assert.notEqual(fp4, fp3, '删除文件必须使指纹失效');
    assert.equal(fp4, fp2, '恢复原状后指纹回到此前值');
  });
});
