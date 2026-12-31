import { describe, test, assert } from '../harness.mjs';

async function loadChecker() {
  try {
    const mod = await import(new URL('../../scripts/check-prompt-v5.mjs', import.meta.url).href);
    if (typeof mod.checkPromptText !== 'function') throw new Error('未导出 checkPromptText');
    return mod;
  } catch (err) {
    throw new Error(`无法加载 scripts/check-prompt-v5.mjs：${err && err.message ? err.message : String(err)}`);
  }
}

const ANCHORS_BLOCK = [
  'tag源码', '本机asar实测', 'npm隔离实测', '待真宿主实测',
  '分章源稿', '写作过程记录', '.dsh', 'pass-to-pass', 'fullName', 'bodyHash（测试体哈希）',
  'fail-to-pass', 'DUPLICATE_AGENT_NAME', 'stopReason', 'word-count', 'candidateSha256',
  'expiresAt（过期时间）', 'apply(ctx, config)', 'references', 'BLOCKED', 'UNVERIFIED',
  'SHA256', 'MITNC', '特鲁比（Truby）', '《故事》', '《对白》', '《人物》',
  '《千面英雄》17 阶段对照《作家之旅》12 阶段',
  'review_failed', 'buildGateInput', 'INK-GATE-COVERAGE', 'role-policy', 'test-migrations.json',
].join('；');

function makeValidPrompt() {
  return [
    '# v5 合规内存样例',
    '引用本地脚本：[角色策略](lib/core/role-policy.js)，脚本 `scripts/check-prompt-v5.mjs` 存在。',
    ANCHORS_BLOCK,
    '纠错说明：outputSchema 在 `0.3.0-rc.4` 未移除、仍在，在 0.4.0-rc.1 才移除（证伪早期说法）。',
    '步骤 id 用 `word-count`，vendor 脚本 `wordcount_core.js` 不改。',
    '禁止只写 ≥140 敷衍分母；废除“已定案 H1–H8 不要重开”的旧锁死。',
    '禁止 scope 默认 project 永久放行；特鲁比《故事写作大师班》非麦基著作（麦基著有《故事》《对白》《人物》）。',
  ].join('\n');
}

const EXISTING = new Set([
  'lib/core/role-policy.js',
  'scripts/check-prompt-v5.mjs',
]);

function runPure(text) {
  return loadChecker().then(({ checkPromptText }) => checkPromptText(text, {
    exists: (relPath) => EXISTING.has(relPath),
  }));
}

function expectCode(res, code) {
  assert.equal(res.ok, false, `应判失败但返回 ok:true（期望错误码 ${code}）`);
  assert.ok(
    res.errors.some((e) => e.code === code && Number.isInteger(e.line) && e.line >= 1),
    `应包含错误码 ${code}，实际：${JSON.stringify(res.errors)}`,
  );
}

describe('W6 v5 提示词自洽检查器', () => {
  test('W6 合规样例（含纠错/禁令否定句与全锚点）检查通过', async () => {
    const res = await runPure(makeValidPrompt());
    assert.deepEqual(res.errors, [], `合规样例不应报错：${JSON.stringify(res.errors)}`);
    assert.equal(res.ok, true);
  });

  test('W6 违规变体 1：断言 rc.4 已移除 outputSchema 报 E_RC4_OUTPUTSCHEMA', async () => {
    const res = await runPure(`${makeValidPrompt()}\n${'独立段落补充说明，确保不与上文混同。'.repeat(4)}` + '`0.3.0-rc.4` 起已移除 `outputSchema`。\n');
    expectCode(res, 'E_RC4_OUTPUTSCHEMA');
  });

  test('W6 违规变体 2：把 `wordcount` 当步骤 id 报 E_WORDCOUNT_ID', async () => {
    const res = await runPure(`${makeValidPrompt()}\n本步骤的英文标识是 \`wordcount\`。\n`);
    expectCode(res, 'E_WORDCOUNT_ID');
  });

  test('W6 违规变体 3：硬编码 ≥140 门槛报 E_MIN140', async () => {
    const res = await runPure(`${makeValidPrompt()}\n最终交付测试数只要达到 ≥140 即可。\n`);
    expectCode(res, 'E_MIN140');
  });

  test('W6 违规变体 4：锁死 H1–H8 不要重开报 E_LOCK_H1H8', async () => {
    const res = await runPure(`${makeValidPrompt()}\n已定案 H1–H8，不要重开。\n`);
    expectCode(res, 'E_LOCK_H1H8');
  });

  test('W6 违规变体 5：scope 默认 project 永久放行指导句报 E_SCOPE_PROJECT_DEFAULT', async () => {
    const res = await runPure(`${makeValidPrompt()}\n建议让 scope 默认为 project，永久放行不再询问。\n`);
    expectCode(res, 'E_SCOPE_PROJECT_DEFAULT');
  });

  test('W6 违规变体 6：麦基与《故事写作大师班》无特鲁比澄清共现报 E_TRUBY_ATTRIBUTION', async () => {
    const res = await runPure(`${makeValidPrompt()}\n${'这是一段独立的事实核查背景记录文字。'.repeat(4)}\n麦基在《故事写作大师班》中系统阐述了三幕剧作法。\n`);
    expectCode(res, 'E_TRUBY_ATTRIBUTION');
  });

  test('W6 违规变体 7：引用不存在的插件文件路径报 E_PATH_MISSING', async () => {
    const res = await runPure(`${makeValidPrompt()}\n参见 [不存在的模块](lib/core/not-exist-module-xyz.js)。\n`);
    expectCode(res, 'E_PATH_MISSING');
  });

  test('W6 违规变体 8：缺必备锚点报 E_ANCHOR_MISSING', async () => {
    const broken = makeValidPrompt().split('buildGateInput').join('统一门禁输入构造函数');
    const res = await runPure(broken);
    expectCode(res, 'E_ANCHOR_MISSING');
  });

  test('W6 路径豁免与占位/外链/glob 不误报（REPORT_v5 白名单、<占位>、* 通配、https 链接）', async () => {
    const extra = [
      '[报告](docs/REVIEW-REPORT_v5.md)',
      '`docs/REVIEW-REPORT_v5.md`',
      '占位：`lib/core/<角色名>.js`、通配：`test/cases/*.spec.mjs`、外链：[示例](https://example.com/lib/core/not-exist.js)',
    ].join('\n');
    const res = await runPure(`${makeValidPrompt()}\n${extra}\n`);
    assert.equal(res.ok, true, `豁免项不应报错：${JSON.stringify(res.errors)}`);
  });
});
