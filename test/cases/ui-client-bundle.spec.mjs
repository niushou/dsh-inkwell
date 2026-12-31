import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { describe, test, assert } from '../harness.mjs';
import { verifyClientBundle } from '../../scripts/verify-client-bundle.mjs';
import { INKWELL_TOOL_NAMES } from '../../client/logic/tool-meta.js';
import { zh, en } from '../../client/locales.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUNDLE = path.join(ROOT, 'lib', 'client.js');
const source = fs.readFileSync(BUNDLE, 'utf8');

/** 以宿主 ModuleLoader 的注册协议加载我们的预构建产物（require 由调用方提供）。 */
function loadBundle(requireImpl) {
  let record = null;
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load(r) { record = r; } } },
    // The browser provides timers; openAssistant() waits one macrotask after selecting a session.
    setTimeout, clearTimeout,
  }, { filename: 'lib/client.js' });
  assert.ok(record, 'bundle 必须调用 window.__ModuleLoader__.load({...})');
  assert.equal(typeof record.factory, 'function', 'record.factory 必须是函数');
  const exportsObject = record.factory(requireImpl);
  return { record, mod: exportsObject };
}

/** 零依赖桩：仅用于验证 apply/actions 的接线，不执行组件渲染。 */
const stubRequire = (id) => {
  if (id === 'react') return {};
  if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: 'Fragment' };
  throw new Error(`unexpected require(${id})`);
};

function makeCtx(options = {}) {
  const log = {
    slotRegs: [], injectNames: [], effects: [], localeCalls: [], tabTypes: [], warnings: [],
    layout: [], settings: [], sideRight: [], sideRightIn: [], openSessions: [], retained: [],
    initCalls: [], releases: [], disposers: [],
  };
  const remote = options.remote || {
    commands: { execute: async () => ({ ok: true, value: { result: { kind: 'success', text: '{"ok":true,"data":{}}' } } }) },
    workspaceFiles: { read: async () => ({ ok: true, value: { text: '', lines: 0, eof: true } }) },
  };
  const ctx = {
    effect(fn, label) {
      log.effects.push(label);
      const dispose = fn();
      if (typeof dispose === 'function') log.disposers.push(dispose);
      return dispose;
    },
    slots: {
      inject(name, fn) {
        log.injectNames.push(name);
        if (options.failInject && options.failInject === name) throw new Error(`slot ${name} unavailable`);
        const out = fn();
        return typeof out === 'function' ? out : () => {};
      },
      register(opts, component) {
        log.slotRegs.push({ opts, component });
        return () => {};
      },
    },
    locale: { register(ns, lang, dict) { log.localeCalls.push({ ns, lang, dict }); return () => {}; } },
    remote,
    layout: { selectPanel(id) { log.layout.push(id); } },
    sessions: {
      retain(id, opts) {
        log.retained.push({ id, opts });
        return {
          binding: { sessionId: id, tag: 'binding' },
          ready: Promise.resolve({ sessionId: id }),
          release() { log.releases.push(id); },
        };
      },
    },
    sidebarRight: {
      openTab(kind) { log.sideRight.push(kind); },
      openTabIn(id, kind) { log.sideRightIn.push({ id, kind }); return options.openTabInResult === 'none' ? undefined : 'tab-1'; },
    },
    sidebarRightTabs: { register(def) { log.tabTypes.push(def); return () => {}; } },
    logger: { warn(message) { log.warnings.push(String(message)); } },
    get(name) {
      if (name === 'settingsNavigation') return options.noSettings ? undefined : { open: (x) => log.settings.push(x) };
      if (name === 'conversation') {
        return options.noConversation ? undefined : {
          input: {
            requestDraftInitialization(binding, opts) {
              log.initCalls.push({ binding, opts });
              return options.initResult || 'applied';
            },
          },
        };
      }
      if (name === 'uiWorkspace') return options.noWorkspace ? undefined : { openSession: (id) => log.openSessions.push(id) };
      return undefined;
    },
  };
  return { ctx, log, remote };
}

const regsOf = (log, name) => log.slotRegs.filter((r) => r.opts.name === name);

let realReact = null;
try {
  const req = createRequire(import.meta.url);
  realReact = {
    React: req('react'),
    jsxRuntime: req('react/jsx-runtime'),
    renderToStaticMarkup: req('react-dom/server').renderToStaticMarkup,
  };
} catch {
  realReact = null;
}

describe('墨井工作台构建产物与宿主接线（零依赖）', () => {
  test('lib/client.js 符合宿主客户端契约，仅 require 共享表模块，CSS 只用 --dsw-* 令牌', () => {
    const result = verifyClientBundle(ROOT);
    assert.equal(result.ok, true, `产物校验失败：${result.errors.join('；')}`);
    assert.deepEqual(result.errors, []);
    assert.equal(result.info.bytes > 100000, true);
    assert.deepEqual(result.info.requires, ['react', 'react/jsx-runtime']);
    assert.equal(result.info.hasCss, true);
    assert.equal(source.includes('window.__ModuleLoader__.load({'), true);
    assert.equal(source.includes('id: "dsh-inkwell"'), true);
    assert.equal(source.includes('client/inkwell.css'), true);
    assert.equal(source.includes('node:fs'), false);
    assert.equal(source.includes('node:child_process'), false);
    assert.equal(source.includes('sourceMappingURL'), false);

    const { record, mod } = loadBundle(stubRequire);
    assert.equal(record.id, 'dsh-inkwell');
    assert.equal(typeof record.factory, 'function');
    assert.equal(typeof record.meta, 'function');
    const meta = record.meta();
    assert.equal(typeof meta.stylesheets, 'object');
    const sheet = meta.stylesheets['client/inkwell.css'];
    assert.ok(sheet && typeof sheet.text === 'function');
    const css = sheet.text();
    assert.equal(typeof css, 'string');
    assert.equal(css.includes('.ik-root'), true);
    assert.equal(css.includes('--dsw-alias-brand-primary'), true);
    assert.equal(css.includes('--dsw-'), true);
    assert.equal(/@import\s+url\(https?:/.test(css), false);
    assert.equal(css.includes('.ik-app--assistant'), true);
    assert.equal(css.includes('.ik-toolcard'), true);
    assert.equal(css.includes('.ik-settings-shell'), true);

    assert.equal(typeof mod.apply, 'function');
    assert.deepEqual([...mod.inject], ['slots', 'locale', 'remote', 'remote:commands', 'remote:workspaceFiles', 'remote:agentPresets', 'remote:session', 'layout', 'sessions', 'sidebarRight', 'sidebarRightTabs']);
    assert.equal(mod.PANEL_ID, 'inkwell');
    assert.equal(mod.TAB_ID, 'dsh-inkwell');
    assert.equal(mod.TAB_KIND, 'inkwell');
    assert.equal(mod.SETTINGS_ID, 'inkwell');
    assert.equal(typeof mod.appActions.openPanel, 'function');
    assert.equal(typeof mod.nav.getSnapshot, 'function');
    const exportsList = record.factory(stubRequire);
    assert.equal(typeof exportsList.default, 'object');
    assert.equal(exportsList.default.apply, exportsList.apply);
  });

  test('apply 注册 19 个真实槽位：左侧入口/全局工作台/右侧助手/设置页/13 个工具卡片，服务类型与选项正确', () => {
    const { ctx, log, remote } = makeCtx();
    const { mod } = loadBundle(stubRequire);
    mod.apply(ctx);

    assert.deepEqual(log.warnings, []);
    assert.equal(log.slotRegs.length, 19);
    assert.equal(log.injectNames.length, 19);
    assert.equal(log.tabTypes.length, 1);
    assert.equal(log.localeCalls.length, 2);
    const names = log.slotRegs.map((r) => r.opts.name);
    assert.equal(names.filter((n) => n === 'tool.call.toolview').length, 13);
    for (const n of ['sidebar.panellist', 'main', 'sidebar.right.pane.tab', 'conversation.session.header.actions', 'settings.section', 'settings.section.icon']) {
      assert.equal(names.filter((x) => x === n).length, 1, `${n} 必须注册一次`);
    }
    assert.deepEqual([...log.injectNames].sort(), [...names].sort(), '每个 slot 注册都经 ctx.slots.inject');
    assert.equal(log.slotRegs.every((r) => typeof r.component === 'function'), true, 'slot 组件必须是函数');

    const panellist = regsOf(log, 'sidebar.panellist')[0];
    assert.equal(panellist.opts.id, 'inkwell');
    assert.equal(panellist.opts.order, 30);
    assert.equal(panellist.opts.label(), '墨井工作台');
    assert.equal(panellist.opts.locale, 'inkwell-ui');
    assert.equal(panellist.opts.inject, undefined);

    const main = regsOf(log, 'main')[0];
    assert.equal(main.opts.key, 'inkwell');
    assert.equal(main.opts.locale, 'inkwell-ui');
    const mainInjected = main.opts.inject();
    assert.equal(mainInjected.remote, remote);

    const settings = regsOf(log, 'settings.section')[0];
    assert.equal(settings.opts.id, 'inkwell');
    assert.equal(settings.opts.order, 40);
    assert.equal(settings.opts.label(), '墨井');
    assert.equal(settings.opts.inject().remote, remote);

    const settingsIcon = regsOf(log, 'settings.section.icon')[0];
    assert.equal(settingsIcon.opts.id, 'inkwell');
    assert.equal(typeof settingsIcon.component, 'function');

    const header = regsOf(log, 'conversation.session.header.actions')[0];
    assert.equal(header.opts.id, 'inkwell');
    assert.equal(header.opts.order, 80);

    const tabType = log.tabTypes[0];
    assert.equal(tabType.id, 'dsh-inkwell');
    assert.equal(tabType.kind, 'inkwell');
    assert.equal(tabType.id, mod.TAB_ID);
    assert.equal(typeof tabType.title, 'function');
    assert.equal(tabType.title(), '墨井创作助手');
    assert.equal(tabType.patterns, undefined, '页面型 tab 不应声明资源 glob');
    assert.equal(Array.isArray(tabType.guide), true);
    assert.equal(tabType.guide.length, 1);
    assert.equal(tabType.guide[0].id, 'inkwell-assistant');
    assert.equal(typeof tabType.guide[0].title, 'function');
    assert.equal(tabType.guide[0].title(), '墨井创作助手');
    assert.equal(typeof tabType.guide[0].description, 'function');
    assert.ok(tabType.guide[0].description().length > 0);
    assert.equal(typeof tabType.guide[0].icon, 'function');
    assert.equal(typeof tabType.guide[0].order, 'number');

    const body = regsOf(log, 'sidebar.right.pane.tab')[0];
    assert.equal(body.opts.key, 'dsh-inkwell', 'tab body 必须用 definition.id，而不是 kind，注册 key');
    assert.equal(body.opts.inject().remote, remote);

    const tools = regsOf(log, 'tool.call.toolview');
    assert.deepEqual(tools.map((t) => t.opts.key).sort(), [...INKWELL_TOOL_NAMES].sort());
    assert.equal(tools.every((t) => t.opts.name === 'tool.call.toolview' && t.opts.locale === 'inkwell-ui'), true);
    assert.equal(tools.every((t) => t.opts.inject().remote === remote), true);
    assert.equal(new Set(tools.map((t) => t.component)).size, 1, '13 个 wire 名称共用同一 ToolCard 组件');

    assert.deepEqual([...mod.inject], ['slots', 'locale', 'remote', 'remote:commands', 'remote:workspaceFiles', 'remote:agentPresets', 'remote:session', 'layout', 'sessions', 'sidebarRight', 'sidebarRightTabs']);
    for (const sub of ['remote:commands', 'remote:workspaceFiles', 'remote:agentPresets']) {
      assert.equal(mod.inject.includes(sub), true, `必须注入远端子服务 ${sub}`);
    }
    assert.deepEqual(log.localeCalls.map((c) => [c.ns, c.lang]), [['inkwell-ui', 'zh'], ['inkwell-ui', 'en']]);
    // 字典对象来自 vm 上下文（跨 realm 原型不同），用内容比较。
    assert.equal(JSON.stringify(log.localeCalls[0].dict), JSON.stringify(zh));
    assert.equal(JSON.stringify(log.localeCalls[1].dict), JSON.stringify(en));
    assert.equal(log.localeCalls[0].dict.panel, '墨井工作台');

    const panelNames = log.effects;
    for (const expected of ['inkwell-ui: locale', 'inkwell-ui: sidebar entry', 'inkwell-ui: workbench main', 'inkwell-ui: assistant tab type', 'inkwell-ui: assistant body', 'inkwell-ui: header action', 'inkwell-ui: settings section', 'inkwell-ui: settings icon']) {
      assert.equal(panelNames.includes(expected), true, `必须注册：${expected}`);
    }
    assert.equal(panelNames.filter((l) => l.startsWith('inkwell-ui: tool card ')).length, 13);

    // 释放所有 effect 的 disposer 不应抛错
    for (const dispose of log.disposers) dispose();
  });

  test('单个槽位不可用时不拖垮插件：其它入口继续注册并记录警告', () => {
    const { ctx, log } = makeCtx({ failInject: 'tool.call.toolview' });
    const { mod } = loadBundle(stubRequire);
    mod.apply(ctx);
    assert.equal(log.slotRegs.length, 6, '工具卡片之外的 6 个槽位仍应注册成功');
    assert.equal(log.warnings.length, 13);
    assert.equal(log.warnings.every((w) => w.includes('tool.call.toolview') || w.includes('tool card')), true);
    assert.equal(regsOf(log, 'main').length, 1);
    assert.equal(regsOf(log, 'settings.section').length, 1);
    assert.equal(log.tabTypes.length, 1);
  });

  test('宿主动作接线：面板导航、设置、右侧助手、会话选择与“把指令填入输入框”（不自动发送）', async () => {
    const { ctx, log } = makeCtx();
    const { mod } = loadBundle(stubRequire);
    mod.apply(ctx);
    mod.nav.reset();

    const opened = mod.appActions.openPanel('pipeline', { chapter: 4 });
    assert.equal(opened.ok, true);
    assert.equal(log.layout[log.layout.length - 1], 'inkwell');
    assert.equal(mod.nav.getSnapshot().tab, 'pipeline');
    assert.equal(mod.nav.getSnapshot().params.chapter, 4);
    mod.nav.setTab('not-valid');
    assert.equal(mod.nav.getSnapshot().tab, 'overview');

    assert.equal(mod.appActions.openSettings().ok, true);
    assert.equal(log.settings.length, 1);
    assert.equal(log.settings[0].section, 'inkwell');

    const beforeConv = log.layout.length;
    assert.equal(mod.appActions.openConversation().ok, true);
    assert.equal(log.layout[log.layout.length - 1], 'conversation');
    assert.equal(log.layout.length, beforeConv + 1);

    const assistInfo = await mod.appActions.openAssistant();
    assert.equal(assistInfo.ok, true);
    assert.deepEqual(log.sideRight, ['inkwell']);
    const assistOpened = await mod.appActions.openAssistant('sess-9');
    assert.equal(assistOpened.ok, true);
    assert.deepEqual(log.openSessions, ['sess-9']);
    assert.deepEqual(log.sideRight, ['inkwell', 'inkwell']);
    assert.equal(log.sideRightIn.length, 1);
    assert.equal(log.sideRightIn[0].id, 'sess-9');
    assert.equal(log.sideRightIn[0].kind, 'inkwell');

    assert.equal(mod.appActions.openSession('sess-8').ok, true);
    assert.deepEqual(log.openSessions, ['sess-9', 'sess-8']);

    const res = await mod.appActions.insertPrompt('sess-9', '/inkwell-write 4');
    assert.equal(res.ok, true);
    assert.equal(res.message.includes('不会自动发送'), true);
    assert.equal(log.retained.length, 1);
    assert.equal(log.retained[0].id, 'sess-9');
    assert.equal(log.retained[0].opts.connection, false);
    assert.equal(typeof log.retained[0].opts.source, 'string');
    assert.equal(log.initCalls.length, 1);
    assert.equal(log.initCalls[0].binding.sessionId, 'sess-9');
    assert.deepEqual(Object.keys(log.initCalls[0].opts).sort(), ['prompt', 'whenDraftExists']);
    assert.equal(log.initCalls[0].opts.prompt, '/inkwell-write 4');
    assert.equal(log.initCalls[0].opts.whenDraftExists, 'append');
    assert.deepEqual(log.releases, ['sess-9']);
    assert.equal(log.openSessions[log.openSessions.length - 1], 'sess-9', '成功填入后应切到该会话（先保留再释放临时引用）');

    const empty = await mod.appActions.insertPrompt('sess-9', '   ');
    assert.equal(empty.ok, false);
    assert.equal(log.retained.length, 1, '空指令不应去 retain 会话');
    const noSession = await mod.appActions.insertPrompt('', 'x');
    assert.equal(noSession.ok, false);
  });

  test('输入框插入失败路径：blocked/preserved 不切换会话，服务缺失给出明确错误并保证释放引用', async () => {
    for (const [initResult, expectedText] of [['blocked', '稍后重试'], ['preserved', '保留原文']]) {
      const { ctx, log } = makeCtx({ initResult });
      const { mod } = loadBundle(stubRequire);
      mod.apply(ctx);
      const res = await mod.appActions.insertPrompt('sess-1', 'hello');
      assert.equal(res.ok, false);
      assert.equal(res.message.includes(expectedText), true);
      assert.equal(log.retained.length, 1);
      assert.equal(log.releases.length, 1, '无论成功失败都必须 release 临时引用');
      assert.equal(log.initCalls.length, 1);
      assert.equal(log.initCalls[0].opts.prompt, 'hello');
      assert.equal(log.openSessions.length, 0, '未成功填入时不应切换会话');
    }

    const noConv = makeCtx({ noConversation: true });
    const a = loadBundle(stubRequire);
    a.mod.apply(noConv.ctx);
    const resA = await a.mod.appActions.insertPrompt('sess-1', 'hello');
    assert.equal(resA.ok, false);
    assert.equal(resA.message.includes('会话输入服务'), true);
    assert.equal(noConv.log.retained.length, 0);
    assert.equal(noConv.log.releases.length, 0);

    const noWs = makeCtx({ noWorkspace: true });
    const b = loadBundle(stubRequire);
    b.mod.apply(noWs.ctx);
    const resB = b.mod.appActions.openSession('sess-2');
    assert.equal(resB.ok, true);
    assert.equal(noWs.log.layout[noWs.log.layout.length - 1], 'conversation');

    const noSettings = makeCtx({ noSettings: true });
    const c = loadBundle(stubRequire);
    c.mod.apply(noSettings.ctx);
    const resC = c.mod.appActions.openSettings();
    assert.equal(resC.ok, false);
    assert.equal(resC.message.includes('设置导航服务'), true);

    // 输入框成功后，如果 uiWorkspace 不可用，则退回 layout.selectPanel('conversation')
    const fallback = makeCtx({ noWorkspace: true });
    const d = loadBundle(stubRequire);
    d.mod.apply(fallback.ctx);
    const resD = await d.mod.appActions.insertPrompt('sess-3', 'hello');
    assert.equal(resD.ok, true);
    assert.equal(fallback.log.layout[fallback.log.layout.length - 1], 'conversation');
    assert.equal(fallback.log.releases.length, 1);

    // 从全局面板打开助手：openTabIn 找不到可用 view（返回 undefined）时，应先切会话、等视图就绪，再 openTab。
    const late = makeCtx({ openTabInResult: 'none' });
    const lateLoaded = loadBundle(stubRequire);
    lateLoaded.mod.apply(late.ctx);
    const lateRes = await lateLoaded.mod.appActions.openAssistant('sess-late');
    assert.equal(lateRes.ok, true);
    assert.equal(late.log.openSessions[0], 'sess-late');
    assert.deepEqual(late.log.sideRight, ['inkwell']);
    assert.equal(late.log.sideRightIn.length, 1);
    assert.equal(late.log.sideRightIn[0].id, 'sess-late');
  });
});

describe('墨井工作台组件渲染冒烟（有开发依赖时用真实 React 服务端渲染）', () => {
  test('真实 React 下渲染工作台/工具卡片/设置/助手/标题按钮/图标均不抛错，并显示正确状态文案', () => {
    assert.equal(fs.existsSync(BUNDLE), true);
    if (!realReact) {
      // 零依赖环境（未 npm install）：只验证产物存在与可加载，不把缺少 devDependencies 当成产品缺陷。
      const { mod } = loadBundle(stubRequire);
      assert.equal(typeof mod.apply, 'function');
      return;
    }
    const { React, jsxRuntime, renderToStaticMarkup } = realReact;
    const requireReal = (id) => {
      if (id === 'react') return React;
      if (id === 'react/jsx-runtime') return jsxRuntime;
      throw new Error(`unexpected require(${id})`);
    };
    const { ctx, log, remote } = makeCtx();
    const { mod } = loadBundle(requireReal);
    mod.apply(ctx);
    assert.deepEqual(log.warnings, []);
    const byName = (name) => log.slotRegs.filter((r) => r.opts.name === name);
    const render = (component, props) => renderToStaticMarkup(React.createElement(component, props));
    const emptySessions = (selector) => selector({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} });
    const oneSession = (selector) => selector({
      ids: ['s1'],
      byId: { s1: { id: 's1', displayTitle: '测试会话', updatedAt: 1, retainedBy: { mainView: 1 }, running: false, origin: 'user' } },
      phase: 'ready',
      projectionsBySession: {},
    });

    const workbench = byName('main')[0].component;
    const wbEmpty = render(workbench, { remote, useSessions: emptySessions });
    assert.equal(wbEmpty.includes('墨井工作台'), true);
    assert.equal(wbEmpty.includes('先打开或选择一个会话'), true);
    assert.equal(wbEmpty.includes('data-ik-workbench'), true);
    assert.equal(wbEmpty.includes('ik-mark'), true, '品牌标记应渲染');
    const wbSession = render(workbench, { remote, useSessions: oneSession });
    assert.equal(wbSession.includes('测试会话'), true);
    assert.equal(wbSession.includes('正在读取会话的墨井上下文'), true);

    const tools = byName('tool.call.toolview');
    const doctor = tools.find((r) => r.opts.key === 'inkwell_doctor').component;
    const okHtml = render(doctor, {
      phase: 'result', toolName: 'inkwell_doctor',
      block: {
        isError: false,
        content: [{ type: 'text', text: '报告全文不应作为主要摘要' }],
        meta: { v: 1, tool: 'inkwell_doctor', healthy: true, storyOk: true, revision: 3, warnings: 2, contractsPassed: 4, contractsTotal: 4, ledgerCorrupt: false },
      },
      inspect: () => {},
    });
    assert.equal(okHtml.includes('墨井体检'), true);
    assert.equal(okHtml.includes('inkwell_doctor'), true);
    assert.equal(okHtml.includes('已完成'), true);
    assert.equal(okHtml.includes('体检健康'), true);
    assert.equal(okHtml.includes('账本 revision'), true);
    assert.equal(okHtml.includes('契约通过'), true);
    assert.equal(okHtml.includes('打开墨井工作台'), true);
    assert.equal(okHtml.includes('查看调用详情'), true);
    assert.equal(okHtml.includes('报告全文不应作为主要摘要'), false, '有 meta 时不把全文内容平铺进卡片');

    const errHtml = render(doctor, {
      phase: 'result', toolName: 'inkwell_doctor',
      block: { isError: true, error: { name: 'InkwellError', code: 'TOOL_ACCESS_DENIED', reason: '角色无权调用该工具' }, content: [] },
    });
    assert.equal(errHtml.includes('执行失败'), true);
    assert.equal(errHtml.includes('TOOL_ACCESS_DENIED'), true);
    assert.equal(errHtml.includes('角色无权调用该工具'), true);
    assert.equal(errHtml.includes('体检健康'), false);
    assert.equal(errHtml.includes('查看调用详情'), false);

    const preparingHtml = render(doctor, { phase: 'preparing', toolName: 'inkwell_doctor', block: { args: {} } });
    assert.equal(preparingHtml.includes('准备参数'), true);
    assert.equal(preparingHtml.includes('正在准备参数'), true);

    const legacyHtml = render(doctor, {
      phase: 'result', toolName: 'inkwell_doctor',
      block: { isError: false, content: [{ type: 'text', text: '旧会话的纯文本结果' }], meta: { v: 2, tool: 'inkwell_doctor' } },
    });
    assert.equal(legacyHtml.includes('旧会话的纯文本结果'), true);
    assert.equal(legacyHtml.includes('没有 presentationMeta'), true);

    const settingsPage = byName('settings.section')[0].component;
    const settingsEmpty = render(settingsPage, { remote, useSessions: emptySessions });
    assert.equal(settingsEmpty.includes('墨井设置'), true);
    assert.equal(settingsEmpty.includes('先打开一个会话'), true);
    const settingsSession = render(settingsPage, { remote, useSessions: oneSession });
    assert.equal(settingsSession.includes('正在读取配置'), true);
    assert.equal(settingsSession.includes('先打开一个会话'), false);

    const assistant = byName('sidebar.right.pane.tab')[0].component;
    const assistHtml = render(assistant, { remote, sessionId: 's1' });
    assert.equal(assistHtml.includes('墨井创作助手'), true);
    assert.equal(assistHtml.includes('正在读取墨井上下文'), true);
    assert.equal(assistHtml.includes('data-ik-assistant'), true);

    const header = byName('conversation.session.header.actions')[0].component;
    const headerHtml = render(header, {});
    assert.equal(headerHtml.includes('ik-header-btn'), true);
    assert.equal(headerHtml.includes('墨井'), true);

    const sideIcon = byName('sidebar.panellist')[0].component;
    const sideHtml = render(sideIcon, { size: 18, active: true });
    assert.equal(sideHtml.startsWith('<svg'), true);
    assert.equal(sideHtml.includes('ik-navicon'), true);
    const setIcon = byName('settings.section.icon')[0].component;
    const setIconHtml = render(setIcon, { size: 20, active: false });
    assert.equal(setIconHtml.startsWith('<svg'), true);
    assert.equal(setIconHtml.includes('width="20"'), true);
  });
});
