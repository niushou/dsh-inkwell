import { describe, test, assert } from '../harness.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_COMMAND, BridgeError, buildBridgeLine, parseBridgeEnvelope, callBridge, callAuthorAck, bridgeErrorText, toBridgeError,
} from '../../client/logic/bridge.js';
import {
  isSafeRelativePath, normalizeRoot, joinProjectPath, basename, relativeWithin, parentDir, outlineKindOf,
  formatBytes, formatTime, safePromptText,
} from '../../client/logic/paths.js';
import {
  EDITABLE_CONFIG, CONFIG_FIELDS, FIELD_BY_KEY, PROFILE_OPTIONS, draftFromEffective, validateField,
  buildPatch, isDirty, formatSha, isSha256, patchKeys,
} from '../../client/logic/config-model.js';
import {
  verdictInfo, statusInfo, proposalStatusInfo, stepStatusInfo, findingGateInfo, countFindings, unackedActionable,
  sortedFindings, mergeGateSteps, parseChapter, nextChapterNumber, chapterLabel, candidateLabel,
  isCommitAccepted, isRevisionConflict, commitHint, parseRuleList,
} from '../../client/logic/state.js';
import {
  INKWELL_TOOL_NAMES, toolTitle, toolOpenTab, readInkwellToolMeta, metaRows,
} from '../../client/logic/tool-meta.js';
import { EDITABLE_CONFIG as SERVER_EDITABLE_CONFIG } from '../../lib/ui/bridge.js';
import { presentationMetaForTool } from '../../lib/ui/tool-meta.js';
import { nav, appActions, WORKBENCH_TABS, WORKBENCH_TAB_IDS } from '../../client/logic/nav.js';
import { NS, zh, en, registerInkwellLocale } from '../../client/locales.js';

const BASE_CONFIG = Object.freeze({
  strict: false, outlineContractStrict: false, heroJourneyRequired: false, scoutWebEnabled: false,
  collaborationMode: 'ai-draft', taskPackBudgetTokens: 60000, maxParallel: 2, ackTtlHours: 48,
  heroMaxStageJump: 3, memoryBudgetBytes: 16384, activeClueLimit: 20, priorChapterTailChars: 1200,
  triggerBlockTopK: 5, triggerBlockBytes: 4096, residentBlockBytes: 8192, wordCountTolerance: 0.1,
  genreStyle: '', maxRevisionRounds: 3, maxDelegationsPerChapter: 8, maxRunMinutes: 15,
  maxDelegationPromptBytes: 24000,
});

describe('墨井工作台客户端纯逻辑（零依赖）', () => {
  test('命令桥只走 /inkwell --ui，信封解析与传输错误统一映射为 BridgeError', async () => {
    assert.equal(BRIDGE_COMMAND, 'inkwell');
    const line = buildBridgeLine({ op: 'context' });
    assert.equal(line.startsWith('/inkwell --ui '), true);
    assert.equal(line.startsWith('/inkwell-ui'), false);
    assert.deepEqual(JSON.parse(line.slice('/inkwell --ui '.length)), { op: 'context' });
    const multi = buildBridgeLine({ op: 'pack', note: '第一行\n第二行"引号"' });
    assert.equal(multi.includes('\n'), false, '命令行内不能有裸换行');
    assert.deepEqual(JSON.parse(multi.slice('/inkwell --ui '.length)), { op: 'pack', note: '第一行\n第二行"引号"' });
    assert.throws(() => buildBridgeLine(null), (e) => e instanceof BridgeError && e.code === 'UI_REQUEST_INVALID');

    assert.deepEqual(parseBridgeEnvelope('{"ok":true,"data":{"revision":7}}'), { revision: 7 });
    assert.equal(parseBridgeEnvelope('{"ok":true,"data":null}'), null);
    assert.throws(() => parseBridgeEnvelope('{"ok":false,"error":{"code":"CONFIG_CONFLICT","message":"外部修改"}}'),
      (e) => e instanceof BridgeError && e.code === 'CONFIG_CONFLICT' && e.message === '外部修改');
    assert.throws(() => parseBridgeEnvelope('{"ok":false}'), (e) => e.code === 'UNKNOWN');
    assert.throws(() => parseBridgeEnvelope('not json'), (e) => e.code === 'BRIDGE_BAD_RESPONSE');
    assert.throws(() => parseBridgeEnvelope(''), (e) => e.code === 'BRIDGE_EMPTY');
    assert.throws(() => parseBridgeEnvelope('{"data":1}'), (e) => e.code === 'BRIDGE_BAD_RESPONSE');

    const calls = [];
    const remote = (result) => ({
      commands: {
        execute: async (sessionId, commandLine, attachments) => {
          calls.push({ sessionId, commandLine, attachments });
          return { ok: true, value: { result } };
        },
      },
    });
    const data = await callBridge(remote({ kind: 'success', text: '{"ok":true,"data":{"items":[1,2]}}' }), 'sess-1', { op: 'memory.proposals' });
    assert.deepEqual(data, { items: [1, 2] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionId, 'sess-1');
    assert.deepEqual(calls[0].attachments, []);
    assert.equal(calls[0].commandLine, '/inkwell --ui {"op":"memory.proposals"}');

    await assert.rejects(() => callBridge(remote({ kind: 'error', text: '{"ok":false,"error":{"code":"UI_REQUEST_INVALID","message":"非法 op"}}' }), 's', { op: 'nope' }),
      (e) => e instanceof BridgeError && e.code === 'UI_REQUEST_INVALID' && e.message === '非法 op');
    await assert.rejects(() => callBridge(remote({ kind: 'error', text: '墨井命令执行失败：内部异常' }), 's', { op: 'x' }),
      (e) => e.code === 'COMMAND_FAILED' && e.message.includes('内部异常'));
    await assert.rejects(() => callBridge(remote({ kind: 'success', text: 'oops' }), 's', { op: 'x' }),
      (e) => e.code === 'BRIDGE_BAD_RESPONSE');
    await assert.rejects(() => callBridge({ commands: { execute: async () => ({ ok: false, error: { code: 'REMOTE_DENIED', message: '拒绝' } }) } }, 's', { op: 'x' }),
      (e) => e.code === 'REMOTE_DENIED' && e.message === '拒绝');
    await assert.rejects(() => callBridge({ commands: { execute: async () => { throw new Error('连接断开'); } } }, 's', { op: 'x' }),
      (e) => e.code === 'BRIDGE_TRANSPORT' && e.message.includes('连接断开'));
    await assert.rejects(() => callBridge({}, 's', { op: 'x' }), (e) => e.code === 'BRIDGE_UNAVAILABLE');
    await assert.rejects(() => callBridge({ commands: { execute: async () => ({ ok: true, value: null }) } }, 's', { op: 'x' }),
      (e) => e.code === 'BRIDGE_EMPTY');
    await assert.rejects(() => callBridge(remote({ kind: 'success', text: '{}' }), '', { op: 'x' }), (e) => e.code === 'NO_SESSION');

    // ack 的业务失败以 data.ok=false 返回：客户端必须抛错而不是误判成功。
    const ackFail = remote({ kind: 'success', text: '{"ok":true,"data":{"ok":false,"error":{"code":"ACK_FAILED","message":"未找到候选"}}}' });
    await assert.rejects(() => callAuthorAck(ackFail, 's', { candidateId: 'c1', reason: '作者判断' }),
      (e) => e instanceof BridgeError && e.code === 'ACK_FAILED' && e.message === '未找到候选');
    const ackCalls = [];
    const ackOk = { commands: { execute: async (sid, cmd) => { ackCalls.push(cmd); return { ok: true, value: { result: { kind: 'success', text: '{"ok":true,"data":{"ok":true,"issued":[{"ruleId":"R1"}]}}' } } }; } } };
    const acked = await callAuthorAck(ackOk, 's', { candidateId: 'c1', reason: '作者判断', all: true });
    assert.equal(acked.issued[0].ruleId, 'R1');
    assert.equal(JSON.parse(ackCalls[0].slice('/inkwell --ui '.length)).op, 'ack');

    assert.equal(bridgeErrorText(new BridgeError('X_CODE', '说明')), 'X_CODE：说明');
    assert.equal(toBridgeError(new Error('boom')).code, 'UNEXPECTED');
    assert.equal(toBridgeError({ code: 'C1', message: 'm1' }).code, 'C1');
  });

  test('路径与格式化：只接受项目内相对路径，拼接不产生越界', () => {
    assert.equal(isSafeRelativePath('大纲/chapter-01.md'), true);
    assert.equal(isSafeRelativePath('a\\b\\c.md'), true);
    assert.equal(isSafeRelativePath('./大纲/a.md'), true);
    assert.equal(isSafeRelativePath('a/b/../c'), false);
    assert.equal(isSafeRelativePath('../x'), false);
    assert.equal(isSafeRelativePath('/abs/path'), false);
    assert.equal(isSafeRelativePath('C:/Windows/win.ini'), false);
    assert.equal(isSafeRelativePath('C:\\Windows\\win.ini'), false);
    assert.equal(isSafeRelativePath(''), false);
    assert.equal(isSafeRelativePath('  '), false);
    assert.equal(isSafeRelativePath('a\0b'), false);
    assert.equal(isSafeRelativePath(null), false);
    assert.equal(normalizeRoot('C:\\Novel\\Book\\\\'), 'C:/Novel/Book');
    assert.equal(joinProjectPath('C:\\Novel\\Book\\', '大纲\\a.md'), 'C:/Novel/Book/大纲/a.md');
    assert.equal(joinProjectPath('/home/me/book', './大纲/a.md'), '/home/me/book/大纲/a.md');
    assert.throws(() => joinProjectPath('C:/x', '../secret.md'), /不安全的项目相对路径/);
    assert.throws(() => joinProjectPath('C:/x', 'C:/y/z.md'), /不安全的项目相对路径/);
    assert.equal(relativeWithin('大纲', '大纲/卷1/a.md'), '卷1/a.md');
    assert.equal(relativeWithin('大纲', '大纲'), '');
    assert.equal(relativeWithin('大纲', '设定/a.md'), null);
    assert.equal(relativeWithin('', 'x/y'), 'x/y');
    assert.equal(parentDir('大纲/卷1'), '大纲');
    assert.equal(parentDir('大纲'), '');
    assert.equal(basename('a/b/c.md'), 'c.md');
    assert.equal(basename('C:\\a\\b\\c.md'), 'c.md');
    assert.equal(outlineKindOf('大纲/a.md'), 'outline');
    assert.equal(outlineKindOf('设定/a.md'), 'setting');
    assert.equal(outlineKindOf('characters/a.md'), 'setting');
    assert.equal(outlineKindOf('chapters/a.md'), 'other');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(2048), '2.0 KB');
    assert.equal(formatBytes(1048576), '1.0 MB');
    assert.equal(formatBytes(-1), '—');
    assert.equal(formatBytes('abc'), '—');
    assert.match(formatTime('2026-12-30T12:34:56'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.equal(formatTime(null), '—');
    assert.equal(formatTime('not-a-date'), 'not-a-date');
    assert.equal(safePromptText('a\n\tb   c'), 'a b c');
    assert.equal(safePromptText('x'.repeat(500), 20), `${'x'.repeat(20)}…`);
  });

  test('配置模型与 Node 桥接 EDITABLE_CONFIG 完全对齐，校验边界与纯差异 patch 正确', () => {
    assert.deepEqual(Object.keys(EDITABLE_CONFIG).sort(), Object.keys(SERVER_EDITABLE_CONFIG).sort());
    for (const key of Object.keys(SERVER_EDITABLE_CONFIG)) {
      assert.deepEqual(EDITABLE_CONFIG[key], SERVER_EDITABLE_CONFIG[key], `字段规格必须与后端一致：${key}`);
    }
    assert.deepEqual(CONFIG_FIELDS.map((f) => f.key).sort(), Object.keys(EDITABLE_CONFIG).sort());
    for (const field of CONFIG_FIELDS) {
      assert.equal(FIELD_BY_KEY[field.key], field);
      assert.ok(field.label && field.hint && field.group, `字段 ${field.key} 需要 label/hint/group`);
    }
    assert.deepEqual(PROFILE_OPTIONS.map((p) => p.value), ['loose', 'standard', 'enforced']);

    const draft = draftFromEffective({ ...BASE_CONFIG, strict: true, collaborationMode: 'co-write', taskPackBudgetTokens: 50000, wordCountTolerance: 0.05, ackTtlHours: undefined });
    assert.equal(draft.strict, true);
    assert.equal(draft.collaborationMode, 'co-write');
    assert.equal(draft.taskPackBudgetTokens, '50000');
    assert.equal(draft.wordCountTolerance, '0.05');
    assert.equal(draft.ackTtlHours, '');
    assert.equal(draftFromEffective({}).collaborationMode, 'ai-draft');
    assert.equal(draftFromEffective({ collaborationMode: 'bogus' }).collaborationMode, 'ai-draft');

    const budget = FIELD_BY_KEY.taskPackBudgetTokens;
    assert.deepEqual(validateField(budget, '500'), { ok: true, value: 500 });
    assert.deepEqual(validateField(budget, '200000'), { ok: true, value: 200000 });
    assert.equal(validateField(budget, '499').ok, false);
    assert.equal(validateField(budget, '200001').ok, false);
    assert.equal(validateField(budget, '1000.5').error.includes('整数'), true);
    assert.equal(validateField(budget, 'abc').ok, false);
    assert.equal(validateField(budget, '').ok, false);
    const tolerance = FIELD_BY_KEY.wordCountTolerance;
    assert.deepEqual(validateField(tolerance, '0.5'), { ok: true, value: 0.5 });
    assert.equal(validateField(tolerance, '0.51').ok, false);
    assert.equal(validateField(tolerance, '-0.01').ok, false);
    assert.equal(validateField(FIELD_BY_KEY.strict, 'true').ok, false);
    assert.equal(validateField(FIELD_BY_KEY.strict, true).ok, true);
    assert.equal(validateField(FIELD_BY_KEY.collaborationMode, 'co-write').ok, true);
    assert.equal(validateField(FIELD_BY_KEY.collaborationMode, 'other').ok, false);

    const baseDraft = draftFromEffective(BASE_CONFIG);
    const same = buildPatch(BASE_CONFIG, baseDraft);
    assert.equal(same.ok, true);
    assert.deepEqual(same.patch, {});
    assert.equal(isDirty(BASE_CONFIG, baseDraft), false);

    const changed = { ...baseDraft, strict: true, collaborationMode: 'co-write', ackTtlHours: '72' };
    const built = buildPatch(BASE_CONFIG, changed);
    assert.equal(built.ok, true);
    assert.deepEqual(built.patch, { strict: true, collaborationMode: 'co-write', ackTtlHours: 72 });
    assert.equal(isDirty(BASE_CONFIG, changed), true);
    assert.deepEqual(patchKeys(built.patch), ['strict', 'collaborationMode', 'ackTtlHours']);

    const invalid = buildPatch(BASE_CONFIG, { ...baseDraft, maxParallel: '9', taskPackBudgetTokens: 'abc' });
    assert.equal(invalid.ok, false);
    assert.deepEqual(invalid.patch, {});
    assert.deepEqual(invalid.errors.map((e) => e.key).sort(), ['maxParallel', 'taskPackBudgetTokens']);
    assert.equal(invalid.errors.every((e) => typeof e.message === 'string' && e.message.length > 0), true);
    assert.equal(isDirty(BASE_CONFIG, { ...baseDraft, maxParallel: '9' }), true);

    // 不暴露安全边界字段
    for (const forbidden of ['root', 'proseDir', 'maxDepth', 'cliAutoDetect', 'requireFullCoverage']) {
      assert.equal(Object.prototype.hasOwnProperty.call(EDITABLE_CONFIG, forbidden), false);
      assert.equal(Object.prototype.hasOwnProperty.call(baseDraft, forbidden), false);
    }
    assert.equal(formatSha('a'.repeat(64)), 'aaaaaaaaaaaa…aaaa');
    assert.equal(formatSha(null).includes('尚不存在'), true);
    assert.equal(isSha256('a'.repeat(64)), true);
    assert.equal(isSha256('a'.repeat(63)), false);
  });

  test('流水线状态展示：判定/发现/步骤合并/冲突与提示语义正确', () => {
    assert.deepEqual(verdictInfo('pass'), { label: '通过', tone: 'success' });
    assert.deepEqual(verdictInfo('block'), { label: '阻断', tone: 'danger' });
    assert.deepEqual(verdictInfo('review'), { label: '需作者裁决', tone: 'warning' });
    assert.equal(verdictInfo('unavailable').tone, 'danger');
    assert.deepEqual(verdictInfo(null), { label: '未检查', tone: 'neutral' });
    assert.equal(statusInfo('committed').tone, 'success');
    assert.equal(statusInfo('blocked').tone, 'danger');
    assert.equal(statusInfo('awaiting_author').tone, 'warning');
    assert.equal(statusInfo('whatever').label, 'whatever');
    assert.equal(statusInfo(null).label, '未知');
    assert.equal(proposalStatusInfo('pending').label, '待裁决');
    assert.equal(stepStatusInfo('pass').label, '通过');
    assert.equal(stepStatusInfo('block').tone, 'danger');
    assert.equal(stepStatusInfo('review_required').tone, 'warning');
    assert.equal(stepStatusInfo('unavailable').tone, 'danger');
    assert.equal(stepStatusInfo('skipped').tone, 'neutral');
    assert.deepEqual(stepStatusInfo('pending'), { label: '未运行', tone: 'neutral' });
    assert.equal(findingGateInfo('blocking').tone, 'danger');
    assert.equal(findingGateInfo('review_required').tone, 'warning');
    assert.equal(findingGateInfo('advisory').tone, 'neutral');

    const findings = [
      { gate: 'blocking', acked: false, ruleId: 'R-BLOCK' },
      { gate: 'blocking', acked: true, ruleId: 'R-BLOCK-ACK' },
      { gate: 'review_required', ruleId: 'R-REVIEW' },
      { gate: 'advisory', acked: false, ruleId: 'R-ADV' },
      null,
    ];
    const counts = countFindings(findings);
    assert.deepEqual(counts, { total: 5, blocking: 2, review: 1, advisory: 1, acked: 1, unacked: 4 });
    const actionable = unackedActionable(findings);
    assert.deepEqual(actionable.map((f) => f.ruleId), ['R-BLOCK', 'R-REVIEW']);
    assert.deepEqual(sortedFindings(findings).filter(Boolean).map((f) => f.gate), ['blocking', 'blocking', 'review_required', 'advisory']);
    assert.deepEqual(sortedFindings(null), []);

    const gate = {
      stepDefinitions: [
        { id: 'outline', title: '细纲契约', gate: 'review_required', commitOnly: false },
        { id: 'structure', title: '结构层', gate: 'review_required', commitOnly: false },
        { id: 'continuity', title: '连续性合同', gate: 'blocking', commitOnly: true },
      ],
      stepStatuses: { outline: 'pass', structure: 'block', continuity: 'unavailable' },
      steps: [{ id: 'outline', status: 'pass' }, { id: 'structure', status: 'block' }],
    };
    const merged = mergeGateSteps(gate);
    assert.deepEqual(merged.map((s) => s.id), ['outline', 'structure', 'continuity']);
    assert.deepEqual(merged.map((s) => s.info.label), ['通过', '阻断', '不可用']);
    assert.equal(merged[2].commitOnly, true);
    assert.equal(merged[0].title, '细纲契约');
    assert.deepEqual(mergeGateSteps(null), []);
    const fallback = mergeGateSteps({ stepDefinitions: [{ id: 'x', title: 'X' }], steps: [{ id: 'x', ok: true }] });
    assert.equal(fallback[0].status, 'pass');

    assert.equal(parseChapter('03'), 3);
    assert.equal(parseChapter(' 7 '), 7);
    assert.equal(parseChapter('0'), null);
    assert.equal(parseChapter('3.5'), null);
    assert.equal(parseChapter('-1'), null);
    assert.equal(parseChapter('abc'), null);
    assert.equal(parseChapter(''), null);
    assert.equal(parseChapter(null), null);
    assert.equal(nextChapterNumber([{ number: 1 }, { number: 5 }, { fileNumber: 3 }]), 6);
    assert.equal(nextChapterNumber([]), 1);
    assert.equal(nextChapterNumber(null), 1);
    assert.equal(chapterLabel({ fileNumber: 3, title: '起风' }), '第 3 章 · 起风');
    assert.equal(chapterLabel({ number: 2, name: 'chapter-02.md' }), '第 2 章 · chapter-02.md');
    assert.equal(candidateLabel({ candidateId: 'cand-1', chapter: 3, status: 'awaiting_author' }).includes('cand-1'), true);
    assert.equal(candidateLabel({ candidateId: 'cand-1', chapter: 3, status: 'awaiting_author' }).includes('待作者放行'), true);

    assert.equal(isCommitAccepted({ ok: true, status: 'committed' }), true);
    assert.equal(isCommitAccepted({ ok: true, status: 'already_committed', alreadyCommitted: true }), true);
    assert.equal(isCommitAccepted({ ok: false, status: 'failed' }), false);
    assert.equal(isCommitAccepted(null), false);
    assert.equal(isRevisionConflict({ errorCode: 'LEDGER_REVISION_CONFLICT' }), true);
    assert.equal(isRevisionConflict({ status: 'conflict' }), true);
    assert.equal(isRevisionConflict({ status: 'failed', errorCode: 'X' }), false);
    assert.equal(commitHint({ ok: true, status: 'committed', revision: 9 }).includes('9'), true);
    assert.equal(commitHint({ ok: true, status: 'already_committed', alreadyCommitted: true, revision: 9 }).includes('不会重复推进'), true);
    assert.equal(commitHint({ ok: false, status: 'conflict', errorCode: 'LEDGER_REVISION_CONFLICT' }).includes('没有静默覆盖'), true);
    assert.equal(commitHint({ ok: false, status: 'failed', reason: '门禁未通过' }), '门禁未通过');
    assert.equal(commitHint({ ok: false, status: 'failed', rolledBack: true, reason: '复核失败' }).includes('已自动回滚'), true);
    assert.equal(commitHint(null), '');
    assert.deepEqual(parseRuleList('R1, R2  R3、R4，R5'), ['R1', 'R2', 'R3', 'R4', 'R5']);
    assert.deepEqual(parseRuleList(''), []);
  });

  test('工具摘要：客户端只接受 v1 安全摘要，能读取 Node presentationMeta 并映射到工作台页签', () => {
    assert.deepEqual(readInkwellToolMeta({ v: 1, tool: 'inkwell_doctor', healthy: true }), { v: 1, tool: 'inkwell_doctor', healthy: true });
    assert.equal(readInkwellToolMeta(null), null);
    assert.equal(readInkwellToolMeta([]), null);
    assert.equal(readInkwellToolMeta({ v: 2, tool: 'x' }), null);
    assert.equal(readInkwellToolMeta({ v: 1, tool: 123 }), null);
    assert.equal(readInkwellToolMeta({ tool: 'x' }), null);

    assert.equal(INKWELL_TOOL_NAMES.length, 13);
    assert.equal(new Set(INKWELL_TOOL_NAMES).size, 13);
    assert.equal(toolTitle('inkwell_doctor'), '墨井体检');
    assert.equal(toolTitle('unknown_tool'), 'unknown_tool');
    assert.equal(toolOpenTab('inkwell_doctor'), 'overview');
    assert.equal(toolOpenTab('inkwell_gate_check'), 'pipeline');
    assert.equal(toolOpenTab('inkwell_submit_outline'), 'structure');
    assert.equal(toolOpenTab('inkwell_memory_propose'), 'ledger');
    assert.equal(toolOpenTab('nope'), 'overview');

    for (const name of INKWELL_TOOL_NAMES) {
      assert.equal(toolTitle(name) !== name, true, `${name} 需要中文标题`);
      assert.equal(WORKBENCH_TAB_IDS.includes(toolOpenTab(name)), true);
    }

    const serverMeta = presentationMetaForTool('inkwell_chapter_commit', {}, {
      ok: true, status: 'committed', revision: 5, candidateId: 'cand-1', chapter: 2,
      alreadyCommitted: false, errorCode: null, reason: '', findings: [{ gate: 'blocking', acked: true }],
    });
    assert.equal(serverMeta.v, 1);
    assert.equal(serverMeta.tool, 'inkwell_chapter_commit');
    const rows = metaRows(serverMeta);
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    assert.equal(byKey.revision.value, '5');
    assert.equal(byKey.revision.label, '账本 revision');
    assert.equal(byKey.status.value, 'committed');
    assert.equal(byKey.ok.value, '是');
    assert.equal(byKey.findings.value.includes('共 1'), true);
    assert.equal(rows.some((r) => r.key === 'v' || r.key === 'tool'), false);

    const sample = metaRows({ v: 1, tool: 'inkwell_x', errorCode: 'E1', rolledBack: true, futureKey: 42, nullKey: null });
    assert.deepEqual(sample.map((r) => r.key), ['errorCode', 'rolledBack', 'futureKey']);
    assert.equal(sample.find((r) => r.key === 'rolledBack').value, '是');
    assert.equal(sample.find((r) => r.key === 'futureKey').value, '42');
    assert.deepEqual(metaRows({ v: 2, tool: 'inkwell_x' }), []);
    assert.deepEqual(metaRows(null), []);
  });

  test('工作台导航 store 与 locale 注册：状态可订阅、页签白名单、英中字典键一致', () => {
    assert.deepEqual(WORKBENCH_TABS.map((t) => t.id), ['overview', 'pipeline', 'reading', 'structure', 'ledger', 'roles', 'conversation']);
    nav.reset();
    const seen = [];
    const unsubscribe = nav.subscribe(() => seen.push(nav.getSnapshot().revision));
    const before = nav.getSnapshot().revision;
    nav.setTab('ledger', { ledger: 'memory' });
    assert.equal(nav.getSnapshot().tab, 'ledger');
    assert.deepEqual(nav.getSnapshot().params, { ledger: 'memory' });
    assert.equal(nav.getSnapshot().revision, before + 1);
    assert.equal(seen.length, 1);
    nav.chooseSession('sess-2');
    assert.equal(nav.getSnapshot().sessionChoice, 'sess-2');
    assert.equal(nav.getSnapshot().tab, 'ledger', '切换会话不应重置页签');
    nav.setTab('pipeline', { chapter: 4 });
    assert.equal(nav.getSnapshot().sessionChoice, 'sess-2', '切换页签不应丢弃手动会话');
    assert.equal(nav.getSnapshot().tab, 'pipeline');
    nav.setTab('reading', { view: 'completed', key: 'effective:2' });
    assert.equal(nav.getSnapshot().tab, 'reading');
    assert.deepEqual(nav.getSnapshot().params, { view: 'completed', key: 'effective:2' });
    nav.setTab('not-a-tab');
    assert.equal(nav.getSnapshot().tab, 'overview');
    assert.deepEqual(nav.getSnapshot().params, {});
    nav.patchParams({ chapter: 2 });
    assert.equal(nav.getSnapshot().params.chapter, 2);
    nav.reset();
    assert.equal(nav.getSnapshot().sessionChoice, null);
    assert.equal(nav.getSnapshot().tab, 'overview');
    unsubscribe();
    nav.reset();
    assert.equal(seen.length, 7, '取消订阅后不应再收到通知（reset 前共 7 次变更）');
    for (const key of ['openPanel', 'openSession', 'openConversation', 'openSettings', 'openAssistant', 'insertPrompt']) {
      assert.equal(typeof appActions[key], 'function', `appActions.${key}`);
    }

    assert.equal(NS, 'inkwell-ui');
    assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
    assert.equal(Object.values(zh).every((v) => typeof v === 'string' && v.length > 0), true);
    assert.equal(Object.values(en).every((v) => typeof v === 'string' && v.length > 0), true);
    const calls = [];
    const disposers = [];
    const fakeCtx = { locale: { register(ns, lang, dict) { calls.push({ ns, lang, dict }); const d = () => disposers.push(lang); return d; } } };
    const cleanup = registerInkwellLocale(fakeCtx);
    assert.deepEqual(calls.map((c) => c.lang), ['zh', 'en']);
    assert.equal(calls.every((c) => c.ns === 'inkwell-ui' && c.dict === (c.lang === 'zh' ? zh : en)), true);
    cleanup();
    assert.deepEqual(disposers.sort(), ['en', 'zh']);
    const noop = registerInkwellLocale({});
    assert.equal(typeof noop, 'function');
    noop();
    const throwing = registerInkwellLocale({ locale: { register() { throw new Error('unsupported'); } } });
    assert.equal(typeof throwing, 'function');
    throwing();
  });

  test('客户端 UI 源码导入完整性：JSX 组件与常用 hook/桥接调用都在文件作用域内导入或声明', () => {
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'ui');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsx')).sort();
    assert.ok(files.length >= 10, '应存在完整的工作台/助手/设置/工具卡组件文件');
    const problems = [];
    for (const file of files) {
      const src = fs.readFileSync(path.join(dir, file), 'utf8');
      const imported = new Set();
      for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"][^'"]+['"]/g)) {
        for (const part of m[1].split(',')) {
          const name = part.trim().split(/\s+as\s+/).pop().trim();
          if (name) imported.add(name);
        }
      }
      for (const m of src.matchAll(/import\s+([A-Za-z_$][\w$]*)\s+from\s*['"]/g)) imported.add(m[1]);
      const declared = new Set();
      for (const m of src.matchAll(/(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)\b/g)) declared.add(m[1]);
      const jsxTags = new Set();
      for (const m of src.matchAll(/<([A-Z][A-Za-z0-9]*)\b/g)) jsxTags.add(m[1]);
      for (const tag of jsxTags) {
        if (!imported.has(tag) && !declared.has(tag)) problems.push(`${file}: 使用了未导入/未声明的组件 <${tag}>`);
      }
      for (const name of ['useBridgeQuery', 'useRun', 'useSyncExternalStore', 'useState', 'useEffect', 'useRef', 'useCallback', 'useMemo', 'callBridge', 'callAuthorAck', 'bridgeErrorText', 'toBridgeError', 'BridgeError', 'formatSha', 'formatTime']) {
        const used = new RegExp(`\\b${name}\\s*\\(`).test(src);
        const asValue = new RegExp(`\\bnew\\s+${name}\\b`).test(src);
        if ((used || asValue) && !imported.has(name) && !declared.has(name)) problems.push(`${file}: 使用了未导入/未声明的标识符 ${name}`);
      }
    }
    assert.deepEqual(problems, []);
  });
});
