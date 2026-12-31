import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, writeChapter } from '../helpers.mjs';
import { evaluate, loadAcks, saveAck } from '../../lib/gates/chain.js';

async function importAckStore() {
  try {
    return await import(new URL('../../lib/core/ack-store.js', import.meta.url).href);
  } catch (err) {
    throw new Error(`缺少放行凭据模块 ack-store.js：${err && err.message ? err.message : String(err)}`);
  }
}

const CLI_PATH = fileURLToPath(new URL('../../cli/inkwell.mjs', import.meta.url));

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, NO_COLOR: '1' },
  });
  return { code: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

const REPEATED = [
  '他推开窗，冷风灌进来。桌上的茶已经凉透，他没有喝，也没有再说话。',
  '他推开窗，冷风灌进来。桌上的茶已经凉透，他没有喝，也没有再说话。',
].join('\n');

function rawSha(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function acksFile(root) {
  return path.join(root, '墨井', 'audit', 'acks.json');
}

function writeRawAcks(root, entries) {
  fs.mkdirSync(path.dirname(acksFile(root)), { recursive: true });
  fs.writeFileSync(acksFile(root), JSON.stringify({ schema_version: 1, entries }, null, 2), 'utf8');
}

describe('W2 放行凭据', () => {
  test('acks.json 损坏抛 ACK_STORE_CORRUPT、不被写入覆盖且门禁 fail-closed', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, REPEATED);
    const broken = '{ "entries": [ 这不是合法 JSON ';
    fs.writeFileSync(acksFile(root), broken, 'utf8');

    assert.throws(() => loadAcks(root), (e) => e && e.code === 'ACK_STORE_CORRUPT');
    assert.throws(
      () => saveAck(root, {
        ruleId: 'INK-DIR-001', scope: 'chapter', chapter: 1, candidateSha256: rawSha(REPEATED), reason: '尝试写入', by: 'author',
      }),
      (e) => e && (e.code === 'ACK_STORE_CORRUPT' || e.code === 'ACK_INVALID'),
    );
    assert.equal(fs.readFileSync(acksFile(root), 'utf8'), broken, '损坏的 acks.json 原字节必须保留，绝不重置');

    const res = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null,
    });
    assert.equal(res.localFailure, true);
    assert.equal(res.canPromote, false);
    assert.notEqual(res.verdict, 'pass');
    assert.ok(res.findings.some((f) => f.ruleId === 'INK-GATE-INTERNAL' && f.gate === 'blocking'));

    fs.writeFileSync(acksFile(root), '{"entries":[null]}', 'utf8');
    assert.throws(() => loadAcks(root), (e) => e && e.code === 'ACK_STORE_CORRUPT');
    fs.rmSync(acksFile(root), { force: true });
    assert.deepEqual(loadAcks(root), []);
  });

  test('非法 scope/by/chapter/sha/reason 一律 ACK_INVALID 且不产生落盘副作用', async () => {
    const root = makeProject();
    const store = await importAckStore();
    const base = {
      ruleId: 'INK-DIR-001', scope: 'chapter', chapter: 1, candidateSha256: rawSha('abc'), reason: '作者理由', by: 'author',
    };
    const badCases = [
      { ...base, scope: 'project' },
      { ...base, scope: 'chapter:1' },
      { ...base, scope: 'chapteer' },
      { ...base, by: 'model' },
      { ...base, by: 'system' },
      { ...base, reason: '' },
      { ...base, reason: '   ' },
      { ...base, chapter: 0 },
      { ...base, chapter: -1 },
      { ...base, chapter: 'one' },
      { ...base, chapter: undefined },
      { ...base, candidateSha256: 'not-a-sha' },
      { ...base, candidateSha256: undefined },
      { ...base, scope: 'finding', fingerprint: undefined },
    ];
    for (const item of badCases) {
      assert.throws(() => saveAck(root, item), (e) => e && e.code === 'ACK_INVALID',
        `必须拒绝非法 ack：${JSON.stringify(item)}`);
    }
    assert.throws(() => store.issueAuthorAck(root, { ...base, chapter: 2, expiresAt: new Date(Date.now() - 5000).toISOString() }),
      (e) => e && e.code === 'ACK_INVALID');
    assert.ok(!fs.existsSync(acksFile(root)), '全部非法写入失败后不得生成 acks.json');
  });

  test('篡改条目（by=model、scope=project、错章号、过期、错 sha）均不命中，正确凭据命中后改一字即失效', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, `${REPEATED}\n`);
    const sha = rawSha(fs.readFileSync(file, 'utf8'));
    const first = await evaluate({ projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null });
    assert.equal(first.verdict, 'block');
    const blockingRules = [...new Set(first.findings.filter((f) => f.gate === 'blocking').map((f) => f.ruleId))];

    const badVariants = [
      { by: 'model', scope: 'chapter', chapter: 1, candidateSha256: sha, expiresAt: new Date(Date.now() + 3600_000).toISOString() },
      { by: 'author', scope: 'project', chapter: 1, candidateSha256: sha, expiresAt: new Date(Date.now() + 3600_000).toISOString() },
      { by: 'author', scope: 'chapteer', chapter: 1, candidateSha256: sha, expiresAt: new Date(Date.now() + 3600_000).toISOString() },
      { by: 'author', scope: 'chapter', chapter: 2, candidateSha256: sha, expiresAt: new Date(Date.now() + 3600_000).toISOString() },
      { by: 'author', scope: 'chapter', chapter: 1, candidateSha256: sha, expiresAt: new Date(Date.now() - 3600_000).toISOString() },
      { by: 'author', scope: 'chapter', chapter: 1, candidateSha256: rawSha('别的草稿'), expiresAt: new Date(Date.now() + 3600_000).toISOString() },
      { by: 'author', scope: 'chapter', chapter: 1, candidateSha256: sha, reason: '', expiresAt: new Date(Date.now() + 3600_000).toISOString() },
    ];
    for (const bad of badVariants) {
      writeRawAcks(root, blockingRules.map((ruleId) => ({ ruleId, reason: '作者留痕', ackId: `bad-${ruleId}`, ...bad })));
      const res = await evaluate({
        projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null,
      });
      assert.equal(res.verdict, 'block', `非法凭据不得放行（scope=${bad.scope}, by=${bad.by}）`);
      assert.equal(res.findings.filter((f) => f.acked).length, 0);
    }

    saveAck(root, { ruleId: blockingRules[0], scope: 'chapter', chapter: 1, candidateSha256: sha, reason: '作者确认本章该句保留', by: 'author' });
    const ackedRun = await evaluate({ projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null });
    const ackedItems = ackedRun.findings.filter((f) => f.acked === true);
    assert.ok(ackedItems.length > 0, '合法绑定当前 sha 与章号的凭据必须命中');
    assert.equal(ackedItems[0].gate, 'advisory');
    assert.ok(String(ackedItems[0].ackReason).includes('作者确认本章该句保留'));

    fs.appendFileSync(file, '添一个字。\n', 'utf8');
    const afterEdit = await evaluate({ projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null });
    assert.equal(afterEdit.findings.filter((f) => f.acked).length, 0, '正文改动一个字节后旧 ack 必须自动失效');
    assert.equal(afterEdit.verdict, 'block');
  });

  test('scope=finding 只放行指纹完全一致的 finding 且落盘 schema_version=1', async () => {
    const store = await importAckStore();
    const root = makeProject();
    const file = writeChapter(root, 1, `${REPEATED}\n`);
    const sha = rawSha(fs.readFileSync(file, 'utf8'));
    const first = await evaluate({ projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null });
    const f0 = first.findings.find((f) => f.gate === 'blocking');
    assert.ok(f0, '应至少有一条 blocking finding');
    const fp = store.findingFingerprint(f0, 1);
    assert.match(fp, /^[0-9a-f]{64}$/);

    const entry = store.issueAuthorAck(root, {
      ruleId: f0.ruleId,
      scope: 'finding',
      chapter: 1,
      candidateSha256: sha,
      fingerprint: fp,
      reason: '作者仅放行这一条有具体上下文的句子',
    });
    assert.equal(entry.by, 'author');
    assert.equal(entry.channel, 'cli');
    const raw = JSON.parse(fs.readFileSync(acksFile(root), 'utf8'));
    assert.equal(raw.schema_version, 1);
    assert.ok(Array.isArray(raw.entries) && raw.entries.length === 1);

    const second = await evaluate({ projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null });
    assert.ok(second.findings.some((f) => f.ruleId === f0.ruleId && f.acked === true));

    const root2 = makeProject();
    const file2 = writeChapter(root2, 1, `${REPEATED}\n`);
    saveAck(root2, {
      ruleId: f0.ruleId, scope: 'finding', chapter: 1, candidateSha256: sha, fingerprint: store.sha256Hex('wrong-fp'), reason: '错误指纹测试',
    });
    const third = await evaluate({ projectRoot: root2, chapterPath: file2, chapter: 1, strict: true, storyCli: null });
    assert.equal(third.findings.filter((f) => f.acked).length, 0, '错误 fingerprint 不得命中');
  });

  test('并发 10 次写入不同 ack 无丢失且同身份重复写幂等 upsert', async () => {
    const root = makeProject();
    await Promise.all(Array.from({ length: 10 }, (_, i) => Promise.resolve().then(() => saveAck(root, {
      ruleId: `INK-CONC-${i}`,
      scope: 'chapter',
      chapter: i + 1,
      candidateSha256: rawSha(`chapter-${i + 1}`),
      reason: `第 ${i + 1} 章并发测试放行理由`,
      by: 'author',
    }))));
    let acks = loadAcks(root);
    assert.equal(acks.length, 10, `并发写入不得丢条目（实际 ${acks.length}）`);
    assert.equal(new Set(acks.map((a) => a.ackId)).size, 10);

    saveAck(root, {
      ruleId: 'INK-CONC-0', scope: 'chapter', chapter: 1, candidateSha256: rawSha('chapter-1'), reason: '更新后的放行理由', by: 'author',
    });
    acks = loadAcks(root);
    assert.equal(acks.length, 10, '同身份 ack 更新不应重复堆叠');
    assert.ok(acks.some((a) => a.reason === '更新后的放行理由'));
  });

  test('覆盖不全 INK-GATE-COVERAGE 默认 review_required，作者 chapter ack 后转 advisory 且可晋升', async () => {
    const root = makeProject();
    const body = '清晨的渡口很安静。船夫解开缆绳，一叶扁舟顺着水势缓缓滑向河心。';
    const file = writeChapter(root, 1, body);
    const sha = rawSha(fs.readFileSync(file, 'utf8'));

    const def = await evaluate({ projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null });
    assert.equal(def.coverageComplete, false);
    const covDefault = def.findings.find((f) => f.ruleId === 'INK-GATE-COVERAGE');
    assert.ok(covDefault && covDefault.gate === 'review_required');
    assert.equal(def.verdict, 'review');
    assert.equal(def.canPromote, false);
    assert.equal(def.canCommit, false);

    const lenient = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, strict: false, storyCli: null,
    });
    const covLenient = lenient.findings.find((f) => f.ruleId === 'INK-GATE-COVERAGE');
    assert.ok(covLenient && covLenient.gate === 'review_required' && covLenient.lenient === true);
    assert.equal(lenient.verdict, 'review');
    assert.equal(lenient.canPromote, false);

    saveAck(root, { ruleId: 'INK-GATE-COVERAGE', scope: 'chapter', chapter: 1, candidateSha256: sha, reason: '离线环境无 story CLI，作者确认本地门禁已足够', by: 'author' });
    const afterAck = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, strict: true, storyCli: null,
    });
    const covAfter = afterAck.findings.find((f) => f.ruleId === 'INK-GATE-COVERAGE');
    assert.equal(covAfter.acked, true);
    assert.equal(covAfter.gate, 'advisory');
    assert.equal(afterAck.verdict, 'pass');
    assert.equal(afterAck.canPromote, true);
    assert.equal(afterAck.canCommit, true);
  });

  test('本地核心门禁步骤抛异常记 INK-GATE-INTERNAL 且 strict=false 也绝不放行晋升', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, '雨落在青石板上，溅起细小的水花。');
    const res = await evaluate({
      projectRoot: root,
      chapterPath: file,
      chapter: 1,
      strict: false,
      storyCli: null,
      stepOverrides: {
        structure: () => { throw new Error('模拟本地结构计算崩溃'); },
      },
    });
    assert.equal(res.localFailure, true);
    assert.equal(res.verdict, 'unavailable');
    assert.equal(res.canPromote, false);
    assert.equal(res.canCommit, false);
    assert.ok(res.findings.some((f) => f.ruleId === 'INK-GATE-INTERNAL' && f.gate === 'blocking'));
  });

  test('revision 模式自动降级文案自洽且不误伤非重复阻断项', async () => {
    const root = makeProject();
    const file = writeChapter(root, 1, `${REPEATED}\n`);
    const rev = await evaluate({
      projectRoot: root, chapterPath: file, chapter: 1, mode: 'revision', strict: true, storyCli: null,
    });
    const repeats = rev.findings.filter((f) => f.category === 'repeat');
    assert.ok(repeats.length > 0);
    for (const r of repeats) {
      assert.equal(r.gate, 'advisory');
      assert.ok(r.issue.includes('修订模式'));
      assert.ok(!r.issue.includes('作者放行后') || r.issue.includes('无需作者放行'));
    }
    assert.ok(rev.findings.every((f) => !f.acked));
  });

  test('作者 CLI ack 子进程：--k=v 解析成功签发，缺 reason 与 project scope 退出码为 2，gate 退出码映射正确', () => {
    const root = makeProject();
    const text = `${REPEATED}\n`;
    const file = writeChapter(root, 1, text);
    const sha = rawSha(fs.readFileSync(file, 'utf8'));

    const ok = runCli([
      'ack', '--project', root, '--rule=INK-DIR-001', '--chapter=1',
      '--scope=chapter', `--candidate-sha256=${sha}`, '--reason=作者终端显式放行', '--json',
    ]);
    assert.equal(ok.code, 0, `CLI ack 应成功（stdout=${ok.stdout} stderr=${ok.stderr}）`);
    const parsed = JSON.parse(ok.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.ack.by, 'author');
    assert.equal(parsed.ack.scope, 'chapter');
    assert.equal(parsed.ack.channel, 'cli');
    assert.equal(loadAcks(root).length, 1);

    const noReason = runCli([
      'ack', '--project', root, '--rule=INK-DIR-001', '--chapter=1', `--sha256=${sha}`, '--json',
    ]);
    assert.equal(noReason.code, 2, `缺 reason 必须退出码 2：${noReason.stdout}`);
    assert.equal(loadAcks(root).length, 1, '失败 ack 不得落盘');

    const badScope = runCli([
      'ack', '--project', root, '--rule=INK-DIR-002', '--chapter=1', '--scope=project',
      `--candidate-sha256=${sha}`, '--reason=试图用 project 放行', '--json',
    ]);
    assert.equal(badScope.code, 2, `scope=project 必须退出码 2：${badScope.stdout}`);
    assert.equal(loadAcks(root).length, 1);

    const help = runCli(['--help']);
    assert.equal(help.code, 0);
    assert.ok(help.stdout.includes('ack'));

    const unknown = runCli(['nonexistent-subcommand']);
    assert.equal(unknown.code, 2);

    const gateRun = runCli(['gate', '--file', file, '--project', root, '--chapter=1', '--json']);
    const g = JSON.parse(gateRun.stdout);
    const expectedCode = g.verdict === 'pass' ? 0 : g.verdict === 'review' ? 2 : 1;
    assert.equal(gateRun.code, expectedCode, `gate 退出码应与 verdict=${g.verdict} 对应：${gateRun.stdout}`);
  });
});
