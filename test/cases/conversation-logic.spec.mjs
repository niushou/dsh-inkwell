import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from '../harness.mjs';
import {
  textOfContent,
  unwrapRecord,
  parseSessionRecord,
  extractConversation,
  recordsOfPage,
  shouldPoll,
  conversationEventsRequest,
  CONVERSATION_POLL_MS,
  CONVERSATION_MAX_MESSAGES,
} from '../../client/logic/conversation.js';
import { appActions } from '../../client/logic/nav.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_ENTRY = path.resolve(HERE, '..', '..', 'client', 'index.jsx');

describe('方案对话逻辑（conversation-logic）', () => {
  test('宿主封套解析：user/assistant 消息、多块文本、旧格式与事件封套', () => {
    const userRec = {
      type: 'event',
      event: {
        type: 'user/message', seq: 3, time: 1700000000000,
        data: { content: [{ type: 'text', text: '请把第 3 章的冲突写强一些' }, { type: 'text', text: '保留渡口场景' }] },
      },
    };
    const asstRec = {
      type: 'event',
      event: {
        type: 'assistant/message', seq: 4, time: 1700000001000,
        data: { message: { content: [{ type: 'text', text: '已按细纲补写码头冲突段落。' }] } },
      },
    };
    const u = parseSessionRecord(userRec);
    assert.deepEqual(u, { role: 'user', text: '请把第 3 章的冲突写强一些\n保留渡口场景', seq: 3, time: 1700000000000 });
    const a = parseSessionRecord(asstRec);
    assert.equal(a.role, 'assistant');
    assert.equal(a.text, '已按细纲补写码头冲突段落。');
    assert.equal(a.seq, 4);

    const legacy = parseSessionRecord({ role: 'user', content: '旧会话日志里的用户消息' });
    assert.equal(legacy.role, 'user');
    assert.equal(legacy.text, '旧会话日志里的用户消息');

    const jsonLine = parseSessionRecord(JSON.stringify(asstRec));
    assert.equal(jsonLine.role, 'assistant');

    assert.equal(unwrapRecord({ type: 'event', event: { type: 'x', seq: 1 } }).seq, 1);
    assert.equal(textOfContent([{ text: 'a' }, { content: [{ text: 'b' }] }, 'c']), 'a\nb\nc');
  });

  test('忽略 tool/context/turn 等非对话事件与畸形记录，不抛错不污染消息列表', () => {
    const records = [
      null,
      undefined,
      '不是 JSON',
      JSON.stringify({ type: 'event', event: { type: 'turn/start', seq: 1 } }),
      { type: 'event', event: { type: 'tool/result', seq: 2, data: { output: 'x' } } },
      { type: 'event', event: { type: 'context/injected', seq: 2, data: { content: '系统注入' } } },
      { type: 'event', event: { type: 'user/message', seq: 1, data: { content: [] } } },
      { type: 'event', event: { type: 'user/message', seq: 2, data: { content: '<system-reminder> The following information describes your current session: Current working directory ... </system-reminder>' } } },
      { type: 'event', event: { type: 'user/message', seq: 3, data: { content: '由中间件注入的上下文', source: { kind: 'injected' } } } },
      { type: 'event', event: { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'image', url: 'x' }] } } } },
      { type: 'event', event: { type: 'user/message', seq: 5, time: 10, data: { content: '真正的问题' } } },
      { type: 'event', event: { type: 'assistant/message', seq: 6, time: 20, data: { message: { content: [{ type: 'text', text: '真正的回答' }] } } } },
      { type: 'event', event: { type: 'status', seq: 7 } },
      { type: 'event', event: { type: 'turn/end', seq: 8 } },
    ];
    const msgs = extractConversation(records);
    assert.equal(msgs.length, 2, `仅应保留 user/assistant 文本消息：${JSON.stringify(msgs)}`);
    assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant']);
    assert.equal(msgs[0].text, '真正的问题');
    assert.equal(msgs[1].text, '真正的回答');

    assert.deepEqual(extractConversation(null), []);
    assert.deepEqual(extractConversation('not-array'), []);
    assert.deepEqual(recordsOfPage(null), []);
    assert.deepEqual(recordsOfPage({ foo: 1 }), []);
    assert.equal(recordsOfPage({ records: [1, 2] }).length, 2);
    assert.equal(recordsOfPage({ events: [1] }).length, 1);
  });

  test('maxMessages 截断保留尾部最新消息，顺序稳定', () => {
    const records = [];
    for (let i = 1; i <= 80; i += 1) {
      records.push({ type: 'event', event: { type: i % 2 ? 'user/message' : 'assistant/message', seq: i, time: i * 1000, data: { content: `消息 ${i}` } } });
    }
    const msgs = extractConversation(records, { maxMessages: 10 });
    assert.equal(msgs.length, 10);
    assert.equal(msgs[0].text, '消息 71');
    assert.equal(msgs[9].text, '消息 80');
    assert.equal(extractConversation(records).length, CONVERSATION_MAX_MESSAGES);
    assert.equal(CONVERSATION_MAX_MESSAGES, 60);
    assert.deepEqual(conversationEventsRequest(), { maxMessages: 60 });
    assert.deepEqual(conversationEventsRequest(500), { maxMessages: 60 }, '请求参数不得超过上限');
    assert.deepEqual(conversationEventsRequest(12), { maxMessages: 12 });
    assert.deepEqual(conversationEventsRequest(0), { maxMessages: 60 });
  });

  test('5s 轮询/可见性暂停纯函数：隐藏时暂停，可见时恢复；未注入时返回可诊断错误态', async () => {
    assert.equal(CONVERSATION_POLL_MS, 5000);
    assert.equal(shouldPoll({ hidden: false }), true);
    assert.equal(shouldPoll({ hidden: true }), false, 'document.hidden 为 true 时必须暂停轮询');
    assert.equal(shouldPoll(null), true);
    const miss = await appActions.loadSessionEvents('sess-1', { maxMessages: 60 });
    assert.equal(miss.ok, false);
    assert.ok(String(miss.error).includes('remote:session'), `未接通时应返回可诊断错误：${JSON.stringify(miss)}`);
  });

  test('客户端入口注入 remote:session 并调用 ctx.remote.session.events(address, signal)，解包 {ok,value} 封套', () => {
    const source = fs.readFileSync(CLIENT_ENTRY, 'utf8');
    assert.ok(/inject\s*=\s*\[[^\]]*'remote:session'/s.test(source), '客户端 inject 必须包含 remote:session');
    assert.ok(source.includes('loadSessionEvents'), '必须定义 loadSessionEvents 动作');
    assert.ok(/\.events\s*\(/.test(source), '必须调用宿主 remote.session.events 官方只读 RPC');
    assert.ok(/kind:\s*'session'/.test(source), '会话地址必须是 {kind:"session", sessionId}');
    assert.ok(!/fetch\s*\(/.test(source) || !source.includes('session/events'), '不得用裸 HTTP RPC 读取会话事件');
  });
});
