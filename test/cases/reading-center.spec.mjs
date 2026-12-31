import { describe, test, assert } from '../harness.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeProject, tempDir } from '../helpers.mjs';
import { runUiBridge } from '../../lib/ui/bridge.js';
import { readingBook, readReadingChapter, bookTitleOf } from '../../lib/reading/service.js';
import {
  READING_PREFS_DEFAULT, loadReadingState, saveReadingState, applyReadingProgress, saveReadingPrefs, markReadingKeys,
} from '../../lib/reading/state.js';
import { saveCandidate } from '../../lib/ledger/candidates.js';
import { splitFrontMatter } from '../../lib/core/yaml-lite.js';
import {
  computeReadingRatio, readingProgressOf, statusTextOf, sortReadingItems, resolveAdjacentKey,
  pickInitialReadingKey, filterReadingItems, summarizeReading, parseInlineMarkdown, parseMarkdownBlocks,
  resolveExportTargets, buildManuscriptMarkdown, buildExportFilename, scopeLabelForTargets, downloadMarkdownFile,
  READING_PREFS_DEFAULT as CLIENT_PREFS_DEFAULT,
} from '../../client/logic/reading.js';

function writeRawChapter(root, number, content) {
  const dir = path.join(root, 'chapters');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `chapter-${String(number).padStart(2, '0')}.md`);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function addCandidate(root, chapter, content, extra = {}) {
  const rel = `.inkwell/staging/reading-test-${chapter}-${extra.name || 'draft'}.md`;
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return saveCandidate({
    projectRoot: root,
    chapter,
    stagingPath: rel,
    mode: extra.mode || 'revision',
    verdict: extra.verdict || 'review',
    reason: '阅读测试候选稿',
    ...(extra.status ? { status: extra.status } : {}),
  });
}

const CH1_RAW = '---\nnumber: 1\ncharacters: [林砚]\n---\n\n# 第一章 起风\n\n林砚推开窗。\n\n**风很大**，他眯起眼。\n\n- 远处灯火\n- 近处潮声\n\n> “要下雨了。”\n\n---\n\n对话：“走吧。”\n';
const CH2_RAW = '---\ntitle: 第二章 落雨\nnumber: 2\ncharacters: []\n---\n\n第一段落雨正文。\n\n第二段**加重**与*斜体*。\n';
const CAND_RAW = '---\ntitle: 第二章 候选修订\nnumber: 2\n---\n\n# 第二章 候选修订\n\n候选稿特有段落。\n\n- 候选列表项\n';

describe('成书阅读、导出与已完成章节管理', () => {
  test('reading.book 聚合：生效稿与待裁决候选排序、字段、进度与损坏状态回退', () => {
    const root = makeProject();
    writeRawChapter(root, 1, CH1_RAW);
    writeRawChapter(root, 2, CH2_RAW);
    const manifest = addCandidate(root, 2, CAND_RAW);

    const book = readingBook(root);
    assert.equal(book.title, '测试书');
    assert.equal(path.resolve(book.projectRoot), path.resolve(root));
    assert.deepEqual(book.prefs, READING_PREFS_DEFAULT);
    assert.equal(book.lastKey, null);
    assert.deepEqual(book.counts, { effective: 2, pending: 1, total: 3 });
    assert.equal(book.state.corrupt, false);
    assert.equal(book.state.error, null);

    const keys = book.items.map((it) => it.key);
    assert.deepEqual(keys, ['effective:1', 'effective:2', `candidate:${manifest.candidateId}`]);
    const e1 = book.items[0];
    const e2 = book.items[1];
    const cand = book.items[2];
    assert.equal(e1.kind, 'effective');
    assert.equal(e1.status, 'completed');
    assert.equal(e1.statusLabel, '已完成');
    assert.equal(e1.chapter, 1);
    assert.equal(e1.title, '第一章 起风');
    assert.equal(e1.fileName, 'chapter-01.md');
    assert.equal(e1.relativePath, 'chapters/chapter-01.md');
    assert.equal(e1.bytes, Buffer.byteLength(CH1_RAW, 'utf8'));
    assert.equal(e1.chars, Array.from(splitFrontMatter(CH1_RAW).body.replace(/\s+/g, '')).length);
    assert.match(e1.sha256, /^[0-9a-f]{64}$/);
    assert.equal(e1.hasPendingCandidate, false);
    assert.equal(e1.progress, 0);
    assert.equal(e1.ratio, 0);
    assert.equal(e1.readingStatus, 'unread');
    assert.equal(e1.lastReadAt, null);
    assert.equal(e1.finishedAt, null);
    assert.equal(e1.body, undefined, 'reading.book 不应返回正文');

    assert.equal(e2.kind, 'effective');
    assert.equal(e2.title, '第二章 落雨');
    assert.equal(e2.hasPendingCandidate, true);

    assert.equal(cand.kind, 'candidate');
    assert.equal(cand.status, 'pending');
    assert.equal(cand.statusLabel, '待裁决');
    assert.equal(cand.chapter, 2);
    assert.equal(cand.candidateId, manifest.candidateId);
    assert.equal(cand.title, '第二章 候选修订');
    assert.equal(cand.mode, 'revision');
    assert.equal(cand.verdict, 'review');
    assert.equal(cand.hasEffective, true);
    assert.equal(cand.relativePath.startsWith('.inkwell/candidates/chapter-02/'), true);
    assert.equal(cand.sha256, manifest.candidateSha256);
    assert.equal(cand.progress, 0);
    assert.equal(cand.readingStatus, 'unread');
    assert.equal(cand.createdAt, manifest.createdAt);
    assert.equal(cand.body, undefined);

    // 标题优先级：display-title.txt > story.md title
    fs.writeFileSync(path.join(root, '.inkwell', 'display-title.txt'), '显示书名\n第二行忽略\n', 'utf8');
    assert.equal(bookTitleOf(root), '显示书名');

    // 损坏 state 文件：不抛错，返回默认状态并标记 corrupt
    const stateFile = path.join(root, '.inkwell', 'reading', 'state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, '{broken-json', 'utf8');
    const broken = readingBook(root);
    assert.equal(broken.state.corrupt, true);
    assert.equal(typeof broken.state.error, 'string');
    assert.equal(broken.state.error.length > 0, true);
    assert.equal(broken.items.length, 3);
    assert.deepEqual(broken.prefs, READING_PREFS_DEFAULT);

    // 非 story 项目明确失败
    const plain = tempDir('inkwell-not-story-');
    assert.throws(() => readingBook(plain), (err) => err && err.code === 'LEDGER_PROJECT_INVALID');
  });

  test('reading.chapter 读取：正文原样保留、候选状态校验、越界清单与非法 key 拒绝', () => {
    const root = makeProject();
    writeRawChapter(root, 1, CH1_RAW);
    const manifest = addCandidate(root, 1, CAND_RAW, { name: 'main' });
    const promoted = addCandidate(root, 1, `${CAND_RAW}\n已处理稿。\n`, { name: 'promoted', status: 'promoted' });

    const loaded = readReadingChapter(root, { key: 'effective:1' });
    assert.equal(loaded.kind, 'effective');
    assert.equal(loaded.chapter, 1);
    assert.equal(loaded.title, '第一章 起风');
    assert.equal(loaded.fileName, 'chapter-01.md');
    assert.equal(loaded.relativePath, 'chapters/chapter-01.md');
    assert.equal(loaded.body, splitFrontMatter(CH1_RAW).body);
    assert.equal(loaded.body.includes('**风很大**'), true);
    assert.equal(loaded.body.includes('- 远处灯火'), true);
    assert.equal(loaded.body.includes('\n\n'), true);
    assert.equal(loaded.frontMatter.number, 1);
    assert.equal(loaded.bytes, Buffer.byteLength(CH1_RAW, 'utf8'));

    const loadedCand = readReadingChapter(root, { key: `candidate:${manifest.candidateId}` });
    assert.equal(loadedCand.kind, 'candidate');
    assert.equal(loadedCand.chapter, 1);
    assert.equal(loadedCand.candidateId, manifest.candidateId);
    assert.equal(loadedCand.status, 'awaiting_author');
    assert.equal(loadedCand.title, '第二章 候选修订');
    assert.equal(loadedCand.body, splitFrontMatter(CAND_RAW).body);
    assert.equal(loadedCand.relativePath.startsWith('.inkwell/candidates/chapter-01/'), true);
    assert.equal(loadedCand.mode, 'revision');

    // 已晋级/非待裁决候选明确拒绝
    assert.throws(
      () => readReadingChapter(root, { key: `candidate:${promoted.candidateId}` }),
      (err) => err && err.code === 'LEDGER_PROJECT_INVALID' && err.message.includes('待裁决'),
    );
    // 不存在候选
    assert.throws(
      () => readReadingChapter(root, { key: 'candidate:cand-missing-00' }),
      (err) => err && err.code === 'LEDGER_PROJECT_INVALID',
    );
    // 不存在生效章节
    assert.throws(
      () => readReadingChapter(root, { key: 'effective:9' }),
      (err) => err && err.code === 'LEDGER_PROJECT_INVALID',
    );
    // 非法 key
    for (const key of ['', 'bad', 'effective:0', 'effective:-1', 'effective:1.5', 'candidate:../evil', 'candidate:', null]) {
      assert.throws(
        () => readReadingChapter(root, { key }),
        (err) => err && err.code === 'UI_REQUEST_INVALID',
        `非法 key 应报 UI_REQUEST_INVALID：${String(key)}`,
      );
    }

    // 恶意候选清单：candidatePath 指向项目根之外，读取与列表都必须拒绝/跳过
    const outside = tempDir('inkwell-outside-');
    const secretFile = path.join(outside, 'secret.md');
    fs.writeFileSync(secretFile, '# 外部机密\n\n绝不应被读取。\n', 'utf8');
    const evilId = 'cand-evil-99-aabbccddeeff';
    const evilSha = 'a'.repeat(64);
    const evilDir = path.join(root, '.inkwell', 'candidates', 'chapter-01');
    fs.writeFileSync(path.join(evilDir, `${evilSha}.json`), JSON.stringify({
      schema_version: 1, candidateId: evilId, chapter: 1, mode: 'append', status: 'awaiting_author',
      candidateSha256: evilSha, candidatePath: secretFile, file: secretFile, verdict: 'review',
      createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z',
    }, null, 2), 'utf8');
    assert.throws(
      () => readReadingChapter(root, { key: `candidate:${evilId}` }),
      (err) => err && ['PATH_DENIED', 'PATH_ESCAPE', 'LEDGER_PROJECT_INVALID'].includes(err.code),
    );
    const book = readingBook(root);
    assert.equal(book.items.some((it) => it.key === `candidate:${evilId}`), false);
    assert.equal(book.items.some((it) => it.title.includes('外部机密')), false);
  });

  test('状态同步：progress/prefs/mark 经 runUiBridge 落盘、严格校验、损坏重建与 symlink 防护', async () => {
    const root = makeProject();
    writeRawChapter(root, 1, CH1_RAW);
    writeRawChapter(root, 2, CH2_RAW);
    const env = { root };
    const stateFile = path.join(root, '.inkwell', 'reading', 'state.json');

    // 保存 progress 0.5
    const p50 = await runUiBridge({ op: 'reading.progress', key: 'effective:1', ratio: 0.5 }, env);
    assert.equal(p50.ok, true);
    assert.equal(p50.data.key, 'effective:1');
    assert.equal(p50.data.entry.progress, 50);
    assert.equal(p50.data.entry.ratio, 0.5);
    assert.equal(p50.data.entry.status, 'reading');
    assert.equal(typeof p50.data.entry.lastReadAt, 'string');
    assert.equal(p50.data.lastKey, 'effective:1');
    assert.equal(fs.existsSync(stateFile), true);
    const disk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(disk.version, 1);
    assert.equal(disk.items['effective:1'].progress, 50);
    assert.equal(disk.lastKey, 'effective:1');

    const b1 = await runUiBridge({ op: 'reading.book' }, env);
    assert.equal(b1.ok, true);
    const item1 = b1.data.items.find((it) => it.key === 'effective:1');
    assert.equal(item1.progress, 50);
    assert.equal(item1.readingStatus, 'reading');
    assert.equal(item1.lastReadAt, p50.data.entry.lastReadAt);
    assert.equal(b1.data.lastKey, 'effective:1');

    // ratio >= 0.98 完成；回滚 < 0.98 重置 finishedAt
    const pDone = await runUiBridge({ op: 'reading.progress', key: 'effective:1', ratio: 0.98 }, env);
    assert.equal(pDone.data.entry.progress, 100);
    assert.equal(pDone.data.entry.ratio, 1);
    assert.equal(pDone.data.entry.status, 'finished');
    assert.equal(typeof pDone.data.entry.finishedAt, 'string');
    const pRollback = await runUiBridge({ op: 'reading.progress', key: 'effective:1', ratio: 0.2 }, env);
    assert.equal(pRollback.data.entry.progress, 20);
    assert.equal(pRollback.data.entry.status, 'reading');
    assert.equal(pRollback.data.entry.finishedAt, null);
    const pByPercent = await runUiBridge({ op: 'reading.progress', key: 'effective:2', progress: 50 }, env);
    assert.equal(pByPercent.data.entry.progress, 50);
    assert.equal(pByPercent.data.entry.status, 'reading');

    // prefs 保存与校验
    const prefsSaved = await runUiBridge({
      op: 'reading.prefs',
      prefs: { fontSize: 22, lineHeight: 2.1, fontFamily: 'kai', theme: 'sepia', width: 'wide' },
    }, env);
    assert.equal(prefsSaved.ok, true);
    assert.deepEqual(prefsSaved.data.prefs, { fontSize: 22, lineHeight: 2.1, fontFamily: 'kai', theme: 'sepia', width: 'wide' });
    const afterPrefsRaw = fs.readFileSync(stateFile, 'utf8');
    assert.deepEqual(JSON.parse(afterPrefsRaw).prefs, prefsSaved.data.prefs);
    const b2 = await runUiBridge({ op: 'reading.book' }, env);
    assert.deepEqual(b2.data.prefs, prefsSaved.data.prefs);

    const badPrefs = [
      { prefs: { unknownField: 1 } },
      { prefs: { fontSize: 40 } },
      { prefs: { fontSize: 18.5 } },
      { prefs: { lineHeight: 2.45 } },
      { prefs: { lineHeight: 1.95 } },
      { prefs: { theme: 'blue' } },
      { prefs: {} },
    ];
    for (const payload of badPrefs) {
      const bad = await runUiBridge({ op: 'reading.prefs', ...payload }, env);
      assert.equal(bad.ok, false);
      assert.equal(bad.error.code, 'UI_REQUEST_INVALID');
    }
    assert.equal(fs.readFileSync(stateFile, 'utf8'), afterPrefsRaw, '非法 prefs 不得改写状态文件');
    assert.equal((await runUiBridge({ op: 'reading.prefs', fontSize: 19 }, env)).ok, true, '支持直接字段对象形式');

    // reading.mark 批量标记（去重）与未读清理
    const marked = await runUiBridge({
      op: 'reading.mark', keys: ['effective:1', 'effective:2', 'effective:1'], finished: true,
    }, env);
    assert.equal(marked.ok, true);
    assert.equal(marked.data.updated, 2);
    assert.equal(marked.data.finished, true);
    const b3 = await runUiBridge({ op: 'reading.book' }, env);
    for (const key of ['effective:1', 'effective:2']) {
      const it = b3.data.items.find((x) => x.key === key);
      assert.equal(it.progress, 100);
      assert.equal(it.readingStatus, 'finished');
      assert.equal(it.finishedAt, marked.data.updatedAt);
    }
    const unmarked = await runUiBridge({
      op: 'reading.mark', keys: ['effective:1', 'effective:2'], finished: false,
    }, env);
    assert.equal(unmarked.ok, true);
    const b4 = await runUiBridge({ op: 'reading.book' }, env);
    for (const key of ['effective:1', 'effective:2']) {
      const it = b4.data.items.find((x) => x.key === key);
      assert.equal(it.progress, 0);
      assert.equal(it.ratio, 0);
      assert.equal(it.readingStatus, 'unread');
      assert.equal(it.lastReadAt, null);
      assert.equal(it.finishedAt, null);
    }
    assert.equal(b4.data.lastKey, null, 'lastKey 指向未读项时应清空');

    const afterMarkRaw = fs.readFileSync(stateFile, 'utf8');
    for (const payload of [
      { keys: [], finished: true },
      { keys: ['effective:1'], finished: 'yes' },
      { keys: ['../bad'], finished: true },
      { keys: ['effective:1'], finished: true, extra: 1 },
    ]) {
      const bad = await runUiBridge({ op: 'reading.mark', ...payload }, env);
      assert.equal(bad.ok, false);
      assert.equal(bad.error.code, 'UI_REQUEST_INVALID');
    }
    assert.equal(fs.readFileSync(stateFile, 'utf8'), afterMarkRaw, '非法 mark 不得改写状态文件');

    // 连续/并发两次 progress：磁盘为最后一次值
    const pa = runUiBridge({ op: 'reading.progress', key: 'effective:1', ratio: 0.3 }, env);
    const pb = runUiBridge({ op: 'reading.progress', key: 'effective:1', ratio: 0.7 }, env);
    await Promise.all([pa, pb]);
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).items['effective:1'].progress, 70);

    // 损坏状态经合法保存重建
    fs.writeFileSync(stateFile, '{oops', 'utf8');
    const corruptBook = await runUiBridge({ op: 'reading.book' }, env);
    assert.equal(corruptBook.ok, true);
    assert.equal(corruptBook.data.state.corrupt, true);
    const rebuilt = await runUiBridge({ op: 'reading.progress', key: 'effective:2', ratio: 0.4 }, env);
    assert.equal(rebuilt.ok, true);
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(parsed.items['effective:2'].progress, 40);
    const healthyBook = await runUiBridge({ op: 'reading.book' }, env);
    assert.equal(healthyBook.data.state.corrupt, false);

    // state 文件为 symlink 时拒绝（无权限环境跳过）
    const outside = tempDir('inkwell-symlink-');
    const outsideFile = path.join(outside, 'state.json');
    fs.writeFileSync(outsideFile, JSON.stringify({ version: 1, items: {} }), 'utf8');
    fs.rmSync(stateFile, { force: true });
    let symlinkOk = false;
    try {
      fs.symlinkSync(outsideFile, stateFile, 'file');
      symlinkOk = true;
    } catch { symlinkOk = false; }
    if (symlinkOk) {
      const deniedBook = await runUiBridge({ op: 'reading.book' }, env);
      assert.equal(deniedBook.ok, false);
      assert.equal(deniedBook.error.code, 'PATH_DENIED');
      const deniedSave = await runUiBridge({ op: 'reading.progress', key: 'effective:1', ratio: 0.3 }, env);
      assert.equal(deniedSave.ok, false);
      assert.equal(deniedSave.error.code, 'PATH_DENIED');
      fs.rmSync(stateFile, { force: true });
    }
  });

  test('Markdown 导出纯逻辑：正文原样、标题不重复、目标解析、文件名与下载注入', async () => {
    const ch1Body = splitFrontMatter(CH1_RAW).body;
    const ch2Body = splitFrontMatter(CH2_RAW).body;
    const candBody = splitFrontMatter(CAND_RAW).body;
    const item1 = { key: 'effective:1', kind: 'effective', chapter: 1, title: '起风', body: ch1Body };
    const item2 = { key: 'effective:2', kind: 'effective', chapter: 2, title: '落雨', body: ch2Body };
    const cand = { key: 'candidate:c1', kind: 'candidate', chapter: 2, candidateId: 'c1', title: '候选修订', body: candBody };
    const book = { title: '测试书', items: [cand, item2, item1] };

    const full = buildManuscriptMarkdown({ title: '测试书', items: [item1, item2] });
    assert.equal(full.startsWith('# 测试书\n\n'), true);
    assert.equal(full.includes(ch1Body), true, '第 1 章正文必须完整连续保留');
    assert.equal(full.includes(ch2Body), true, '第 2 章正文必须完整连续保留');
    assert.equal(full.endsWith('\n') && !full.endsWith('\n\n'), true, '整篇末尾统一保留一个换行');
    assert.equal(full.split('# 第一章 起风').length - 1, 1, '已有标题的章节不应重复添加标题');
    assert.equal(full.includes(`# 第2章 落雨\n\n${ch2Body}`), true, '无标题章节自动补标题且正文不改写');
    assert.equal(full.includes('number: 1') || full.includes('characters:'), false, '不得写出 front matter');
    assert.equal(full.indexOf('第一章 起风') < full.indexOf('第一段落雨正文'), true, '章节顺序必须稳定');

    const noBook = buildManuscriptMarkdown({ title: '测试书', items: [item1, item2], includeBookTitle: false });
    assert.equal(noBook.startsWith('# 测试书'), false);
    assert.equal(noBook.includes(ch1Body), true);

    const candOnly = buildManuscriptMarkdown({ title: '', items: [cand], includeBookTitle: false });
    assert.equal(candOnly.includes(candBody), true);
    assert.equal(candOnly.includes('推开了窗') || candOnly.includes(ch1Body), false);
    assert.equal(candOnly.includes('# 第二章 候选修订'), true, '候选已有标题不得重复添加');
    assert.equal(candOnly.includes('# 第2章 候选修订'), false, '候选已有标题不得重复添加');

    const targetsAll = resolveExportTargets(book, { scope: 'all-effective' });
    assert.equal(targetsAll.kind, 'effective');
    assert.deepEqual(targetsAll.items.map((it) => it.key), ['effective:1', 'effective:2']);
    assert.equal(targetsAll.items.some((it) => it.kind === 'candidate'), false, '整本不得混入候选稿');

    const targetsSelEff = resolveExportTargets(book, { scope: 'selected-effective', selectedEffective: ['effective:2'] });
    assert.deepEqual(targetsSelEff.items.map((it) => it.key), ['effective:2']);
    assert.deepEqual(resolveExportTargets(book, { scope: 'selected-effective', selectedEffective: [] }).items, []);

    const targetsSelCand = resolveExportTargets(book, { scope: 'selected-pending', selectedPending: ['candidate:c1'] });
    assert.equal(targetsSelCand.kind, 'candidate');
    assert.deepEqual(targetsSelCand.items.map((it) => it.key), ['candidate:c1']);
    assert.deepEqual(resolveExportTargets(book, { scope: 'selected-pending', selectedPending: [] }).items, []);

    const targetsCurEff = resolveExportTargets(book, { scope: 'current', currentKey: 'effective:1' });
    assert.equal(targetsCurEff.kind, 'effective');
    assert.deepEqual(targetsCurEff.items.map((it) => it.key), ['effective:1']);
    const targetsCurCand = resolveExportTargets(book, { scope: 'current', currentKey: 'candidate:c1' });
    assert.equal(targetsCurCand.kind, 'candidate');
    assert.deepEqual(targetsCurCand.items.map((it) => it.key), ['candidate:c1']);
    const targetsCurMiss = resolveExportTargets(book, { scope: 'current', currentKey: 'effective:9' });
    assert.deepEqual(targetsCurMiss.items, []);
    assert.deepEqual(resolveExportTargets(book, { scope: 'bogus' }).items, []);

    assert.equal(scopeLabelForTargets(targetsAll), '全本');
    const targetsSelBoth = resolveExportTargets(book, { scope: 'selected-effective', selectedEffective: ['effective:1', 'effective:2'] });
    assert.equal(scopeLabelForTargets(targetsSelBoth), '第1-2章');
    assert.equal(scopeLabelForTargets(resolveExportTargets(book, { scope: 'current', currentKey: 'effective:2' })), '第2章');
    assert.equal(scopeLabelForTargets(targetsSelCand), '待裁决候选1篇');
    assert.equal(scopeLabelForTargets({ scope: 'selected-effective', kind: 'effective', items: [{ chapter: 1 }, { chapter: 3 }] }), '所选2章');
    assert.equal(scopeLabelForTargets({ kind: null, items: [] }), '空导出');

    const now = new Date(2027, 0, 2, 3, 4, 5);
    const safeName = buildExportFilename({ title: '书:名/带*坏?字"<x>|', scopeLabel: '全本', now });
    assert.equal(safeName.includes('20270102-0304'), true);
    assert.equal(safeName.includes('全本'), true);
    assert.equal(safeName.endsWith('.md'), true);
    assert.equal(/[\\/:*?"<>|]/.test(safeName), false, '文件名不得含非法字符');
    assert.equal(safeName.length <= 80, true);
    const emptyName = buildExportFilename({ title: '  ', scopeLabel: '第1章', now });
    assert.equal(emptyName.startsWith('《未命名作品》'), true);
    const longName = buildExportFilename({ title: '长'.repeat(200), scopeLabel: '全本', now });
    assert.equal(longName.length <= 80, true);
    assert.equal(longName.endsWith('.md'), true);
    assert.equal(longName.includes('20270102-0304'), true);

    // 下载注入：创建 Blob、设置 download、点击 anchor、移除并延迟撤销 URL
    const createdBlobs = [];
    const clicks = [];
    const appended = [];
    const removed = [];
    const revoked = [];
    class FakeBlob {
      constructor(parts, opts) {
        this.parts = parts;
        this.type = opts && opts.type;
        this.size = new TextEncoder().encode(parts.join('')).length;
        createdBlobs.push(this);
      }
    }
    const anchor = {
      href: '', download: '', style: {},
      click() { clicks.push({ href: this.href, download: this.download }); },
      parentNode: { removeChild(node) { removed.push(node); } },
    };
    const fakeDoc = {
      body: { appendChild(node) { appended.push(node); } },
      createElement(tag) { assert.equal(tag, 'a'); return anchor; },
    };
    const fakeURL = {
      createObjectURL(blob) { createdBlobs.push(blob); return 'blob:fake-url-1'; },
      revokeObjectURL(url) { revoked.push(url); },
    };
    const dl = downloadMarkdownFile('导出测试-全本.md', '# 内容\n', { Blob: FakeBlob, URL: fakeURL, document: fakeDoc });
    assert.equal(dl.ok, true);
    assert.equal(dl.filename, '导出测试-全本.md');
    assert.equal(dl.bytes, new TextEncoder().encode('# 内容\n').length);
    assert.equal(createdBlobs[0].parts[0], '# 内容\n');
    assert.equal(createdBlobs[0].type.includes('text/markdown'), true);
    assert.equal(anchor.href, 'blob:fake-url-1');
    assert.equal(anchor.download, '导出测试-全本.md');
    assert.equal(clicks.length, 1);
    assert.equal(appended[0], anchor);
    assert.equal(removed[0], anchor);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.deepEqual(revoked, ['blob:fake-url-1']);

    const noEnv = downloadMarkdownFile('a.md', 'x', { document: null, URL: null, Blob: null });
    assert.equal(noEnv.ok, false);
    assert.equal(typeof noEnv.reason, 'string');
  });

  test('阅读器纯逻辑与安全 Markdown 解析：进度、导航、筛选与原文 HTML 不注入', () => {
    assert.deepEqual({ ...CLIENT_PREFS_DEFAULT }, { ...READING_PREFS_DEFAULT });
    assert.equal(computeReadingRatio(0, 1000, 500), 0);
    assert.equal(computeReadingRatio(250, 1000, 500), 0.5);
    assert.equal(computeReadingRatio(500, 1000, 500), 1);
    assert.equal(computeReadingRatio(9999, 1000, 500), 1);
    assert.equal(computeReadingRatio(-10, 1000, 500), 0);
    assert.equal(computeReadingRatio(100, 400, 500), 1, '单屏无滚动视为读完');
    assert.equal(computeReadingRatio(NaN, 1000, 500), 0);
    assert.equal(computeReadingRatio(100, NaN, 500), 0);

    assert.equal(readingProgressOf(0.5), 50);
    assert.equal(readingProgressOf(0.975), 98);
    assert.equal(readingProgressOf(0.98), 100);
    assert.equal(readingProgressOf(1), 100);
    assert.equal(readingProgressOf(2), 100);
    assert.equal(readingProgressOf(-1), 0);
    assert.equal(readingProgressOf(NaN), 0);

    assert.equal(statusTextOf('unread'), '未读');
    assert.equal(statusTextOf({ readingStatus: 'reading' }), '阅读中');
    assert.equal(statusTextOf({ readingStatus: 'finished' }), '已读完');
    assert.equal(statusTextOf({ status: 'finished' }), '已读完');

    const shuffled = [
      { key: 'candidate:b', kind: 'candidate', chapter: 2, candidateId: 'b', updatedAt: '2027-01-01T00:00:00.000Z' },
      { key: 'effective:2', kind: 'effective', chapter: 2 },
      { key: 'candidate:c', kind: 'candidate', chapter: 2, candidateId: 'c', updatedAt: '2027-01-02T00:00:00.000Z' },
      { key: 'effective:1', kind: 'effective', chapter: 1 },
      { key: 'candidate:a', kind: 'candidate', chapter: 2, candidateId: 'a', updatedAt: '2027-01-01T00:00:00.000Z' },
    ];
    const sorted = sortReadingItems(shuffled);
    assert.deepEqual(sorted.map((it) => it.key), ['effective:1', 'effective:2', 'candidate:c', 'candidate:a', 'candidate:b']);
    assert.equal(shuffled[0].key, 'candidate:b', '排序不修改入参数组');

    const keys = ['effective:1', 'effective:2', 'candidate:c1'];
    assert.equal(resolveAdjacentKey(keys, 'effective:1', 'prev'), null);
    assert.equal(resolveAdjacentKey(keys, 'effective:1', 'next'), 'effective:2');
    assert.equal(resolveAdjacentKey(keys, 'effective:2', 'prev'), 'effective:1');
    assert.equal(resolveAdjacentKey(keys, 'candidate:c1', 'next'), null);
    assert.equal(resolveAdjacentKey(keys, 'effective:2', -1), 'effective:1');
    assert.equal(resolveAdjacentKey(keys, 'missing', 'next'), null);
    assert.equal(resolveAdjacentKey([], 'effective:1', 'next'), null);

    const pickItems = [
      { key: 'candidate:c1', kind: 'candidate', chapter: 1 },
      { key: 'effective:2', kind: 'effective', chapter: 2 },
      { key: 'effective:1', kind: 'effective', chapter: 1 },
    ];
    assert.equal(pickInitialReadingKey(pickItems, 'effective:1', 'effective:2'), 'effective:1');
    assert.equal(pickInitialReadingKey(pickItems, 'effective:9', 'effective:2'), 'effective:2');
    assert.equal(pickInitialReadingKey(pickItems, null, 'candidate:x'), 'effective:2', '回退首个生效稿');
    assert.equal(pickInitialReadingKey(pickItems, null, 'candidate:c1'), 'candidate:c1');
    assert.equal(pickInitialReadingKey([{ key: 'candidate:c1', kind: 'candidate' }], null, null), 'candidate:c1');
    assert.equal(pickInitialReadingKey([], null, null), null);

    const filterItems = [
      { key: 'effective:1', kind: 'effective', chapter: 1, title: '起风', candidateId: undefined, statusLabel: '已完成' },
      { key: 'effective:2', kind: 'effective', chapter: 2, title: '落雨', statusLabel: '已完成' },
      { key: 'candidate:cand-02-abcd', kind: 'candidate', chapter: 2, title: '候选修订', candidateId: 'cand-02-abcd', statusLabel: '待裁决' },
    ];
    assert.equal(filterReadingItems(filterItems, {}).length, 3);
    assert.deepEqual(filterReadingItems(filterItems, { query: '第2章' }).map((it) => it.key), ['effective:2', 'candidate:cand-02-abcd']);
    assert.deepEqual(filterReadingItems(filterItems, { query: '  落雨 ' }).map((it) => it.key), ['effective:2']);
    assert.deepEqual(filterReadingItems(filterItems, { query: 'CAND-02' }).map((it) => it.key), ['candidate:cand-02-abcd']);
    assert.deepEqual(filterReadingItems(filterItems, { statusFilter: 'effective' }).map((it) => it.key), ['effective:1', 'effective:2']);
    assert.deepEqual(filterReadingItems(filterItems, { statusFilter: 'pending' }).map((it) => it.key), ['candidate:cand-02-abcd']);
    assert.deepEqual(filterReadingItems(filterItems, { kind: 'candidate' }).map((it) => it.key), ['candidate:cand-02-abcd']);

    const sum = summarizeReading([
      { kind: 'effective', readingStatus: 'finished' },
      { kind: 'effective', readingStatus: 'reading' },
      { kind: 'effective', readingStatus: 'unread' },
      { kind: 'candidate', readingStatus: 'reading' },
    ]);
    assert.deepEqual(sum, { effective: 3, pending: 1, finishedEffective: 1, readingCount: 2 });

    // 行内解析：粗体/斜体/行内代码/未闭合/HTML 按纯文本
    const inline = parseInlineMarkdown('前 **粗体** 与 *斜体* 和 `代码` 以及 <b>标签</b>');
    assert.equal(inline.some((t) => t.type === 'strong' && t.text === '粗体'), true);
    assert.equal(inline.some((t) => t.type === 'em' && t.text === '斜体'), true);
    assert.equal(inline.some((t) => t.type === 'code' && t.text === '代码'), true);
    assert.equal(inline.some((t) => t.type === 'text' && t.text.includes('<b>标签</b>')), true);
    assert.equal(inline.every((t) => ['text', 'strong', 'em', 'code'].includes(t.type)), true);
    assert.deepEqual(parseInlineMarkdown('**未闭合'), [{ type: 'text', text: '**未闭合' }]);
    assert.deepEqual(parseInlineMarkdown('2 * 3 * 4'), [{ type: 'text', text: '2 * 3 * 4' }]);
    assert.deepEqual(parseInlineMarkdown('`未闭合'), [{ type: 'text', text: '`未闭合' }]);

    const md = [
      '# 标题',
      '',
      '第一段**较粗**与*偏斜*。',
      '第二行保留换行。',
      '',
      '> 引文甲',
      '> 引文乙',
      '',
      '- 无序一',
      '- 无序二',
      '',
      '1. 有序一',
      '2) 有序二',
      '',
      '```js',
      'const a = 1;',
      '<script>alert(1)</script>',
      '```',
      '',
      '---',
      '',
      '<script>alert(1)</script>',
    ].join('\n');
    const blocks = parseMarkdownBlocks(md);
    assert.deepEqual(blocks.map((b) => b.type), ['heading', 'paragraph', 'blockquote', 'list', 'list', 'fencedCode', 'hr', 'paragraph']);
    assert.equal(blocks[0].level, 1);
    assert.equal(blocks[0].text, '标题');
    assert.equal(blocks[1].text.includes('\n第二行保留换行。'), true, '段落保留内部换行');
    assert.equal(blocks[1].inline.some((t) => t.type === 'strong' && t.text === '较粗'), true);
    assert.equal(blocks[1].inline.some((t) => t.type === 'em' && t.text === '偏斜'), true);
    assert.equal(blocks[2].text, '引文甲\n引文乙');
    assert.equal(blocks[3].ordered, false);
    assert.deepEqual(blocks[3].items.map((it) => it.text), ['无序一', '无序二']);
    assert.equal(blocks[4].ordered, true);
    assert.deepEqual(blocks[4].items.map((it) => it.text), ['有序一', '有序二']);
    assert.equal(blocks[5].lang, 'js');
    assert.equal(blocks[5].text, 'const a = 1;\n<script>alert(1)</script>');
    assert.equal(blocks[6].type, 'hr');
    assert.equal(blocks[7].text, '<script>alert(1)</script>');
    assert.equal(blocks[7].inline.length, 1);
    assert.deepEqual(blocks[7].inline[0], { type: 'text', text: '<script>alert(1)</script>' });
    assert.equal(JSON.stringify(blocks).includes('html'), false, '解析结果不得包含 html 注入字段');
    assert.deepEqual(parseMarkdownBlocks(''), []);
    assert.deepEqual(parseMarkdownBlocks(null), []);
  });

  test('桥接包封完整、非法 op 拒绝，构建产物包含成书阅读关键文案', async () => {
    const root = makeProject();
    writeRawChapter(root, 1, CH1_RAW);
    const env = { root };
    const ops = [
      { op: 'reading.book' },
      { op: 'reading.chapter', key: 'effective:1' },
      { op: 'reading.progress', key: 'effective:1', ratio: 0.4 },
      { op: 'reading.prefs', prefs: { theme: 'sepia' } },
      { op: 'reading.mark', keys: ['effective:1'], finished: true },
    ];
    for (const req of ops) {
      const res = await runUiBridge(req, env);
      assert.equal(res.ok, true, `${req.op} 应返回 ok:true`);
      assert.equal(Object.prototype.hasOwnProperty.call(res, 'data'), true);
      assert.equal(res.error, undefined);
    }
    const bad = await runUiBridge({ op: 'reading.nope' }, env);
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'UI_REQUEST_INVALID');
    const badChapter = await runUiBridge({ op: 'reading.chapter', key: 'bad-key' }, env);
    assert.equal(badChapter.ok, false);
    assert.equal(badChapter.error.code, 'UI_REQUEST_INVALID');

    // 直接状态接口也可加载（与桥接使用同一状态文件）
    const loaded = loadReadingState(root);
    assert.equal(loaded.corrupt, false);
    assert.equal(loaded.state.prefs.theme, 'sepia');
    assert.equal(loaded.state.items['effective:1'].status, 'finished');
    // 直接函数校验（避免只靠桥接）
    assert.throws(() => saveReadingPrefs(root, { prefs: { width: 'huge' } }), (err) => err.code === 'UI_REQUEST_INVALID');
    assert.throws(() => applyReadingProgress(root, { key: 'effective:1', ratio: 1.5 }), (err) => err.code === 'UI_REQUEST_INVALID');
    assert.throws(() => markReadingKeys(root, { keys: [], finished: true }), (err) => err.code === 'UI_REQUEST_INVALID');
    assert.equal(saveReadingState(root, defaultState()).lastKey, null);

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const bundleFile = path.join(repoRoot, 'lib', 'client.js');
    assert.equal(fs.existsSync(bundleFile), true, '请先运行 node scripts/build-client.mjs 生成 lib/client.js');
    const bundle = fs.readFileSync(bundleFile, 'utf8');
    for (const text of ['成书阅读', '已完成章节', '导出 Markdown', 'data-ik-reading', '已完成（生效稿）', '待裁决候选稿']) {
      assert.equal(bundle.includes(text), true, `lib/client.js 应包含文案：${text}`);
    }
    const readingPageSrc = fs.readFileSync(path.join(repoRoot, 'client', 'ui', 'ReadingPage.jsx'), 'utf8');
    const readingReaderSrc = fs.readFileSync(path.join(repoRoot, 'client', 'ui', 'ReadingReader.jsx'), 'utf8');
    assert.equal(readingPageSrc.includes('dangerouslySetInnerHTML'), false);
    assert.equal(readingReaderSrc.includes('dangerouslySetInnerHTML'), false);
    assert.equal(readingPageSrc.includes('localStorage'), false, '阅读状态不得使用 localStorage');
    assert.equal(readingReaderSrc.includes('localStorage'), false, '阅读状态不得使用 localStorage');
  });
});

function defaultState() {
  return { version: 1, updatedAt: null, prefs: { ...READING_PREFS_DEFAULT }, items: {}, lastKey: null };
}
