/**
 * 墨井 · 浏览器客户端入口（dsh-inkwell 的 ./client）。
 *
 * 由宿主 dsh-client-modules 加载为浏览器端 Cordis 插件；只通过注入的服务工作：
 *  - slots/locale：挂载真实宿主槽位（左侧工作台、右侧助手、设置页、工具卡片、标题栏按钮）
 *  - remote：经官方 commands.execute('/inkwell --ui …') 调 Node 受控后端；workspaceFiles 只读预览正文
 *  - layout/uiWorkspace/conversation/settingsNavigation：跳转与“把指令填入输入框”
 * 本文件不读取 Node API、不直接访问网络、不打包第二份 React。
 */
import { nav, appActions } from './logic/nav.js';
import { registerInkwellLocale, NS } from './locales.js';
import { INKWELL_TOOL_NAMES } from './logic/tool-meta.js';
import { Workbench } from './ui/Workbench.jsx';
import { AssistantPanel } from './ui/AssistantPanel.jsx';
import { SettingsPage } from './ui/SettingsPage.jsx';
import { ToolCard } from './ui/ToolCard.jsx';
import { SidebarIcon, SettingsIcon, HeaderButton, InkIcon } from './ui/Chrome.jsx';

// 远端命名空间在宿主里按子服务跟踪：remote.commands / remote.workspaceFiles / remote.agentPresets 必须逐个声明，
// 否则访问 ctx.remote.commands 会抛 `cannot get property "remote:commands" without inject`。
export const inject = [
  'slots', 'locale', 'remote', 'remote:commands', 'remote:workspaceFiles', 'remote:agentPresets', 'remote:session',
  'layout', 'sessions', 'sidebarRight', 'sidebarRightTabs',
];

export const PANEL_ID = 'inkwell';
export const TAB_ID = 'dsh-inkwell';
export const TAB_KIND = 'inkwell';
export const SETTINGS_ID = 'inkwell';

function warn(ctx, message) {
  try {
    if (ctx && ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(message);
  } catch { /* ignore */ }
}

/** 注册槽位/服务并保证单个注册失败不会拖垮整个插件（其它入口仍可用）。 */
function slotEffect(ctx, label, fn) {
  ctx.effect(() => {
    try {
      return fn();
    } catch (err) {
      warn(ctx, `[dsh-inkwell] ${label} 注册失败：${err && err.message ? err.message : String(err)}`);
      return () => {};
    }
  }, label);
}

export function apply(ctx) {
  // ---------- locale ----------
  ctx.effect(() => registerInkwellLocale(ctx), 'inkwell-ui: locale');

  const getService = (name) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(name) : undefined;
    } catch {
      return undefined;
    }
  };
  const selectSession = (sessionId) => {
    if (!sessionId) return false;
    const ws = getService('uiWorkspace');
    if (ws && typeof ws.openSession === 'function') {
      try { ws.openSession(sessionId); return true; } catch { return false; }
    }
    return false;
  };

  // ---------- 宿主动作（由组件经 appActions 调用） ----------
  appActions.openPanel = (tab, params) => {
    nav.setTab(tab, params);
    try { ctx.layout.selectPanel(PANEL_ID); } catch (err) { return { ok: false, message: err && err.message ? err.message : String(err) }; }
    return { ok: true };
  };
  appActions.openSession = (sessionId) => {
    if (selectSession(sessionId)) return { ok: true };
    try { ctx.layout.selectPanel('conversation'); return { ok: true }; } catch (err) { return { ok: false, message: err && err.message ? err.message : String(err) }; }
  };
  appActions.openConversation = () => {
    try { ctx.layout.selectPanel('conversation'); return { ok: true }; } catch (err) { return { ok: false, message: err && err.message ? err.message : String(err) }; }
  };
  appActions.openSettings = () => {
    const sn = getService('settingsNavigation');
    if (sn && typeof sn.open === 'function') {
      try { sn.open({ section: SETTINGS_ID }); return { ok: true }; } catch (err) { return { ok: false, message: err && err.message ? err.message : String(err) }; }
    }
    return { ok: false, message: '当前宿主未提供设置导航服务；请从设置面板选择「墨井」。' };
  };
  appActions.openAssistant = async (sessionId) => {
    const sr = ctx.sidebarRight || getService('sidebarRight');
    if (!sr) return { ok: false, message: '右侧边栏服务不可用' };
    if (!sessionId) {
      try {
        if (typeof sr.openTab === 'function') { sr.openTab(TAB_KIND); return { ok: true }; }
      } catch (err) {
        return { ok: false, message: err && err.message ? err.message : String(err) };
      }
      return { ok: false, message: '无法打开右侧墨井创作助手。' };
    }
    // 指定会话（例如从全局工作台点“助手”）：先尝试按会话地址打开；随后切到该会话，
    // 等对话视图真正挂到屏幕上再 openTab/reveal。否则在全局面板显示期间 openTab 没有
    // on-screen Session 可用，会静默失败。
    let tabId;
    if (typeof sr.openTabIn === 'function') {
      try { tabId = sr.openTabIn(sessionId, TAB_KIND); } catch { tabId = undefined; }
    }
    selectSession(sessionId);
    await new Promise((resolve) => { setTimeout(resolve, 350); });
    try {
      if (typeof sr.openTab === 'function') { sr.openTab(TAB_KIND); return { ok: true }; }
    } catch (err) {
      if (!tabId && typeof sr.openTabIn === 'function') {
        try { tabId = sr.openTabIn(sessionId, TAB_KIND); } catch { /* fall through */ }
      }
      if (tabId) return { ok: true };
      return { ok: false, message: err && err.message ? err.message : String(err) };
    }
    return tabId ? { ok: true } : { ok: false, message: '无法打开右侧墨井创作助手；请从右侧栏的添加按钮选择「墨井创作助手」。' };
  };
  /** 经宿主官方 remote:session 只读 RPC 读取会话事件页（重启后仍在；不直接 fetch HTTP）。 */
  appActions.loadSessionEvents = async (sessionId, options = {}) => {
    if (!sessionId) return { ok: false, error: '缺少会话 ID。' };
    const service = (ctx.remote && ctx.remote.session) || getService('remote:session');
    if (!service || typeof service.events !== 'function') {
      return { ok: false, error: '宿主未提供 remote:session 会话事件服务，无法读取会话记录。' };
    }
    const maxMessages = Number.isInteger(options.maxMessages) && options.maxMessages > 0 ? options.maxMessages : 60;
    try {
      const res = await service.events({ address: { kind: 'session', sessionId }, maxMessages }, options.signal);
      if (res && typeof res === 'object' && res.ok === false) {
        const err = res.error;
        const message = err && typeof err === 'object' ? (err.message || err.code || JSON.stringify(err)) : String(err || '读取会话事件失败');
        return { ok: false, error: String(message) };
      }
      const value = res && typeof res === 'object' && res.ok === true && 'value' in res ? res.value : res;
      return { ok: true, value: value || {} };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  };
  /** 把指令填入当前会话输入框（绝不自动发送）；成功后切回对话。 */
  appActions.insertPrompt = async (sessionId, prompt) => {
    if (!sessionId) return { ok: false, message: '没有可用的会话' };
    const text = typeof prompt === 'string' ? prompt : String(prompt == null ? '' : prompt);
    if (!text.trim()) return { ok: false, message: '指令为空，未写入输入框' };
    const conv = getService('conversation');
    const sessions = ctx.sessions || getService('sessions');
    if (!conv || !conv.input || typeof conv.input.requestDraftInitialization !== 'function') {
      return { ok: false, message: '当前宿主未提供会话输入服务，无法填入指令；请手动复制。' };
    }
    if (!sessions || typeof sessions.retain !== 'function') {
      return { ok: false, message: '当前宿主未提供会话保留服务，无法填入指令；请手动复制。' };
    }
    let ref = null;
    try {
      ref = sessions.retain(sessionId, { source: 'inkwell-workbench', connection: false });
      await ref.ready;
      const result = conv.input.requestDraftInitialization(ref.binding, { prompt: text, whenDraftExists: 'append' });
      if (result === 'applied') {
        // 先切换/保留会话再释放临时 reference，避免输入框草稿随临时引用一起被回收。
        if (!selectSession(sessionId)) {
          try { ctx.layout.selectPanel('conversation'); } catch { /* ignore */ }
        }
        return { ok: true, message: '已把指令填入当前会话输入框并切回对话；请确认或修改后手动发送（不会自动发送）。' };
      }
      if (result === 'blocked') return { ok: false, message: '会话输入框正在提交或有待处理操作，草稿未写入；请稍后重试。' };
      if (result === 'preserved') return { ok: false, message: '会话已有草稿，已保留原文未追加；请先发送或清空草稿后重试。' };
      return { ok: false, message: `输入框未接受指令（${result || '未知结果'}）` };
    } catch (err) {
      return { ok: false, message: err && err.message ? err.message : String(err) };
    } finally {
      if (ref && typeof ref.release === 'function') {
        try { ref.release(); } catch { /* ignore */ }
      }
    }
  };

  // ---------- 左侧栏入口 + 全局工作台 ----------
  slotEffect(ctx, 'inkwell-ui: sidebar entry', () => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 30,
    label: () => '墨井工作台',
    locale: NS,
  }, SidebarIcon)));

  slotEffect(ctx, 'inkwell-ui: workbench main', () => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    inject: () => ({ remote: ctx.remote }),
  }, Workbench)));

  // ---------- 右侧创作助手 ----------
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: TAB_ID,
    kind: TAB_KIND,
    title: () => '墨井创作助手',
    guide: [{
      id: 'inkwell-assistant',
      order: 60,
      title: () => '墨井创作助手',
      description: () => '项目状态、待放行候选与快捷写作指令',
      icon: InkIcon,
    }],
  }), 'inkwell-ui: assistant tab type');

  slotEffect(ctx, 'inkwell-ui: assistant body', () => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: TAB_ID,
    locale: NS,
    inject: () => ({ remote: ctx.remote }),
  }, AssistantPanel)));

  // ---------- 会话标题栏快捷入口 ----------
  slotEffect(ctx, 'inkwell-ui: header action', () => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'inkwell',
    order: 80,
    locale: NS,
  }, HeaderButton)));

  // ---------- 设置页 section ----------
  slotEffect(ctx, 'inkwell-ui: settings section', () => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: SETTINGS_ID,
    order: 40,
    label: () => '墨井',
    locale: NS,
    inject: () => ({ remote: ctx.remote }),
  }, SettingsPage)));

  slotEffect(ctx, 'inkwell-ui: settings icon', () => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon',
    id: SETTINGS_ID,
    order: 40,
    label: () => '墨井',
    locale: NS,
  }, SettingsIcon)));

  // ---------- 11 个模型工具的结果卡片 ----------
  for (const toolName of INKWELL_TOOL_NAMES) {
    slotEffect(ctx, `inkwell-ui: tool card ${toolName}`, () => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
      name: 'tool.call.toolview',
      key: toolName,
      locale: NS,
      inject: () => ({ remote: ctx.remote }),
    }, ToolCard)));
  }
}

export default { apply, inject };

// 仅用于测试/诊断的只读命名导出（宿主按 exports["."] 只加载 Node 入口，不会用到这些名字）。
export { appActions, nav } from './logic/nav.js';
