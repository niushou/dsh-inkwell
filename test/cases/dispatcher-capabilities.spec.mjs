import { describe, test, assert } from '../harness.mjs';
import { Dispatcher, parseSubagentResult } from '../../lib/orchestrator/dispatcher.js';

async function importNew(rel) {
  try {
    return await import(new URL(rel, import.meta.url).href);
  } catch (err) {
    throw new Error(`缺少新版模块（${rel}）：${err && err.message ? err.message : String(err)}`);
  }
}

const SUMMARY_SCHEMA = {
  type: 'object',
  required: ['summary'],
  properties: { summary: { type: 'string' } },
  additionalProperties: true,
};

function textResult(text, extra = {}) {
  return { stopReason: 'completed', output: [{ type: 'text', text }], ...extra };
}

function makeSubagents(handler, capabilities) {
  const reqs = [];
  const subagents = {
    ...(capabilities ? { capabilities } : {}),
    async startActivation(req) {
      reqs.push(req);
      const activation = await handler(req, reqs.length);
      if (activation && typeof activation.then === 'function') return activation;
      return activation || { result: Promise.resolve(textResult('ok')), dispose() {} };
    },
  };
  return { subagents, reqs };
}

function writerJob(extra = {}) {
  return { role: 'writer', label: 'W5 合成派单', taskPackage: '写一段合成测试任务。', ...extra };
}

async function loadWriterContract() {
  const mod = await importNew('../../lib/orchestrator/contracts.js');
  assert.equal(typeof mod.loadContractForRole, 'function', 'contracts.js 必须导出 loadContractForRole');
  return mod.loadContractForRole('writer');
}

describe('W5 子代理能力与派单契约', () => {
  test('W5 宿主支持 outputSchema 时透传原生 schema 且不重复拼回执说明', async () => {
    const schema = SUMMARY_SCHEMA;
    const { subagents, reqs } = makeSubagents(() => ({
      result: Promise.resolve(textResult(JSON.stringify({ summary: '完成' }), { structured: { summary: '完成' } })),
      dispose() {},
    }), { outputSchema: true });
    const d = new Dispatcher({ subagents, provider: 'spawn' });
    const out = await d.dispatch(writerJob({ outputSchema: schema, chapter: 11 }));
    assert.equal(out.ok, true, `合法 schema 回执应解析成功：${JSON.stringify(out)}`);
    assert.deepEqual(out.structured, { summary: '完成' });
    assert.equal(reqs.length, 1);
    assert.ok('outputSchema' in reqs[0], '原生 outputSchema 能力开启时必须把 schema 传给 startActivation');
    assert.deepEqual(reqs[0].outputSchema, schema);
    assert.ok(!reqs[0].prompt[0].text.includes('【回执格式】'), '已传原生 schema 时不应再重复拼接回执格式尾注');
  });

  test('W5 宿主不支持 outputSchema 时回退提示词格式说明且省略 name 与 agentOptions', async () => {
    const { subagents, reqs } = makeSubagents(() => ({
      result: Promise.resolve(textResult('{"summary":"回退路径"}')),
      dispose() {},
    }), { outputSchema: false });
    const d = new Dispatcher({ subagents, provider: 'spawn' });
    const out = await d.dispatch(writerJob({ outputSchema: SUMMARY_SCHEMA, chapter: 12 }));
    assert.equal(out.ok, true, `文本 JSON 回退应解析成功：${JSON.stringify(out)}`);
    assert.deepEqual(out.structured, { summary: '回退路径' });
    assert.ok(!('outputSchema' in reqs[0]), '未声明 outputSchema 能力时严禁传原生 outputSchema');
    assert.ok(!('name' in reqs[0]), '未指定 name/namePrefix 时应省略 name 由宿主命名，避免 DUPLICATE_AGENT_NAME');
    assert.ok(!('agentOptions' in reqs[0]), '默认不得硬编码 agentOptions 覆盖宿主模型路由');
    assert.ok(reqs[0].prompt[0].text.includes('【回执格式】'), '无原生 schema 时须在提示词附回执格式说明');
  });

  test('W5 无 capabilities 元数据的老宿主不启用原生 schema 但派单不崩', async () => {
    const { subagents, reqs } = makeSubagents(() => ({
      result: Promise.resolve(textResult('{"summary":"老宿主"}')),
      dispose() {},
    }));
    const d = new Dispatcher({ subagents });
    const out = await d.dispatch(writerJob({ outputSchema: SUMMARY_SCHEMA, chapter: 13 }));
    assert.equal(out.ok, true);
    assert.ok(!('outputSchema' in reqs[0]), '无 capabilities 时不得臆测宿主支持原生 schema');
    assert.ok(reqs[0].prompt[0].text.includes('【回执格式】'));
  });

  test('W5 namePrefix 生成合法且互不相同的子代理名且不含 lead', async () => {
    const { subagents, reqs } = makeSubagents(() => ({
      result: Promise.resolve(textResult('ok')),
      dispose() {},
    }));
    const d = new Dispatcher({ subagents });
    const results = await Promise.all([21, 22, 23, 24].map((c) => d.dispatch(writerJob({ namePrefix: 'Scout', chapter: c }))));
    assert.ok(results.every((r) => r.ok === true));
    const names = reqs.map((r) => r.name);
    assert.ok(names.every((n) => typeof n === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(n) && n !== 'lead'),
      `namePrefix 生成的名称须合法：${JSON.stringify(names)}`);
    assert.equal(new Set(names).size, names.length, `多次派单名称不得重复：${JSON.stringify(names)}`);
  });

  test('W5 stopReason 非 completed（max-tokens/refusal/未知值）映射为 SUBAGENT_INCOMPLETE', async () => {
    for (const stopReason of ['max-tokens', 'refusal', 'weird-stop']) {
      const direct = parseSubagentResult(textResult('{"summary":"半截"}', { stopReason }));
      assert.equal(direct.ok, false, `parseSubagentResult 对 ${stopReason} 必须 ok:false`);
      assert.equal(direct.errorCode, 'SUBAGENT_INCOMPLETE', `parseSubagentResult ${stopReason} 错误码`);

      const { subagents } = makeSubagents(() => ({
        result: Promise.resolve(textResult('{"summary":"半截"}', { stopReason })),
        dispose() {},
      }));
      const d = new Dispatcher({ subagents });
      await assert.rejects(
        () => d.dispatch(writerJob({ chapter: 31 })),
        (e) => Boolean(e && e.code === 'SUBAGENT_INCOMPLETE'),
      );
    }
  });

  test('W5 outputSchema 不符时 parseSubagentResult 与 dispatch 均判 SUBAGENT_SCHEMA_MISMATCH', async () => {
    const badText = parseSubagentResult(textResult('这不是 JSON'), { outputSchema: SUMMARY_SCHEMA });
    assert.equal(badText.ok, false);
    assert.equal(badText.errorCode, 'SUBAGENT_SCHEMA_MISMATCH');

    const badShape = parseSubagentResult(textResult('{"wrong":1}', { stopReason: 'completed' }), { outputSchema: SUMMARY_SCHEMA });
    assert.equal(badShape.ok, false, 'structured/JSON 缺 required 字段必须判不合 schema');
    assert.equal(badShape.errorCode, 'SUBAGENT_SCHEMA_MISMATCH');

    const { subagents } = makeSubagents(() => ({
      result: Promise.resolve(textResult('{"wrong":1}')),
      dispose() {},
    }), { outputSchema: true });
    const d = new Dispatcher({ subagents });
    await assert.rejects(
      () => d.dispatch(writerJob({ outputSchema: SUMMARY_SCHEMA, chapter: 41 })),
      (e) => Boolean(e && e.code === 'SUBAGENT_SCHEMA_MISMATCH'),
    );
  });

  test('W5 maxParallel=2 时 5 个派单在飞并发峰值不超过 2', async () => {
    let inFlight = 0;
    let peak = 0;
    const subagents = {
      async startActivation() {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        return {
          result: new Promise((resolve) => {
            setTimeout(() => {
              inFlight -= 1;
              resolve(textResult('done'));
            }, 40);
          }),
          dispose() {},
        };
      },
    };
    const d = new Dispatcher({ subagents, maxParallel: 2 });
    assert.equal(d.capacity().limit, 2, '默认/配置 maxParallel 上限应为 2');
    const results = await Promise.all([0, 1, 2, 3, 4].map(() => d.dispatch(writerJob())));
    assert.ok(results.every((r) => r.ok === true));
    assert.ok(peak <= 2 && peak >= 1, `在飞并发峰值应在 1..2 之间，实测 ${peak}`);
  });

  test('W5 ACTIVATION_LIMIT_REACHED 触发指数退避重试且注入 sleep 生效', async () => {
    let calls = 0;
    const sleeps = [];
    const { subagents } = makeSubagents(() => {
      calls += 1;
      if (calls < 3) {
        throw Object.assign(new Error('activation limit reached'), { code: 'ACTIVATION_LIMIT_REACHED' });
      }
      return { result: Promise.resolve(textResult('重试后成功')), dispose() {} };
    });
    const d = new Dispatcher({ subagents, sleep: async (ms) => { sleeps.push(ms); } });
    const out = await d.dispatch(writerJob({ maxRetries: 3, chapter: 51 }));
    assert.equal(out.ok, true);
    assert.equal(calls, 3, '第 3 次启动应成功');
    assert.equal(sleeps.length, 2, '两次失败应各退避一次');
    assert.ok(sleeps[0] >= 500 && sleeps[0] < 700, `第 1 次退避应在 500..600ms，实测 ${sleeps[0]}`);
    assert.ok(sleeps[1] >= 1000 && sleeps[1] < 1200, `第 2 次退避应在 1000..1100ms，实测 ${sleeps[1]}`);
  });

  test('W5 非法契约（maxDepth>1 或写手越权写正文）在启动子代理前拒绝', async () => {
    const base = await loadWriterContract();
    const variants = [
      { ...base, maxDepth: 3 },
      { ...base, writes_allowed: [...(base.writes_allowed || []), '正文/**'] },
    ];
    for (const contract of variants) {
      let started = 0;
      const subagents = {
        async startActivation() {
          started += 1;
          return { result: Promise.resolve(textResult('ok')), dispose() {} };
        },
      };
      const d = new Dispatcher({ subagents });
      await assert.rejects(
        () => d.dispatch(writerJob({ contract })),
        (e) => Boolean(e && e.code === 'CONTRACT_INVALID'),
      );
      assert.equal(started, 0, '非法契约必须在调用 startActivation 之前被拒绝');
    }
  });

  test('W5 子代理超时抛 SUBAGENT_TIMEOUT 并恰好回收 dispose 一次', async () => {
    let disposeCalls = 0;
    const subagents = {
      async startActivation() {
        return {
          result: new Promise((resolve) => {
            setTimeout(() => resolve(textResult('迟到回执')), 150);
          }),
          dispose() { disposeCalls += 1; },
        };
      },
    };
    const d = new Dispatcher({ subagents });
    await assert.rejects(
      () => d.dispatch(writerJob({ timeoutMs: 25, chapter: 61 })),
      (e) => Boolean(e && e.code === 'SUBAGENT_TIMEOUT'),
    );
    assert.equal(disposeCalls, 1, `超时后必须恰好调用 dispose 一次回收子代理，实测 ${disposeCalls}`);
    await new Promise((r) => setTimeout(r, 160));
  });
});
