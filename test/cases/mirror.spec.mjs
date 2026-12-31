import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, writeChapter } from '../helpers.mjs';
import * as mirror from '../../lib/ledger/oh-mirror.js';

describe('派生镜像（单向 story → oh）', () => {
  test('生成的镜像标注来源为 story', () => {
    const root = makeProject();
    writeChapter(root, 1, '第一章正文。\n');
    const state = mirror.buildOhTrackingState(root);
    assert.equal(state.source, 'story');
    assert.ok(state.context);
    assert.equal(state.context.recent_chapters.length, 1);
    assert.equal(state.context.recent_chapters[0].id, 'chapter-01');
  });

  test('写入后镜像与账本一致', () => {
    const root = makeProject();
    writeChapter(root, 1, '第一章正文。\n');
    writeChapter(root, 2, '第二章正文。\n');
    const file = mirror.writeOhMirror(root);
    assert.ok(fs.existsSync(file));
    const diff = mirror.diffMirror(root);
    assert.equal(diff.ok, true, JSON.stringify(diff.differences));
  });

  test('账本变化后镜像被检出偏差', () => {
    const root = makeProject();
    writeChapter(root, 1, '第一章正文。\n');
    mirror.writeOhMirror(root);
    writeChapter(root, 2, '第二章正文。\n');
    const diff = mirror.diffMirror(root);
    assert.equal(diff.ok, false);
    assert.ok(diff.differences.length > 0);
  });

  test('不提供任何反向写入函数', () => {
    const names = Object.keys(mirror);
    const forbidden = names.filter((n) => /apply|sync|import|reverse|toStory|fromOh|writeStory/i.test(n));
    assert.deepEqual(forbidden, [], `出现了疑似反向写入的导出：${forbidden.join(', ')}`);
    assert.ok(names.includes('writeOhMirror'));
    assert.ok(!names.some((n) => /ohToStory|mirrorToStory/i.test(n)));
  });

  test('镜像落在 墨井/ledger/mirror 之下', () => {
    const root = makeProject();
    const file = mirror.writeOhMirror(root);
    assert.ok(file.includes(path.join('墨井', 'ledger', 'mirror')));
  });
});