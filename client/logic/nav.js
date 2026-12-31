/**
 * 工作台内部导航（模块级 store，组件用 useSyncExternalStore 订阅）。
 * appActions 由客户端入口 apply() 注入真实宿主动作；纯逻辑测试不依赖宿主。
 */

export const WORKBENCH_TABS = Object.freeze([
  { id: 'overview', label: '总览' },
  { id: 'pipeline', label: '章节流水线' },
  { id: 'reading', label: '成书阅读' },
  { id: 'structure', label: '结构与设定' },
  { id: 'ledger', label: '账本 · 记忆' },
  { id: 'roles', label: '角色与委派' },
  { id: 'conversation', label: '方案对话' },
]);

export const WORKBENCH_TAB_IDS = WORKBENCH_TABS.map((t) => t.id);

const listeners = new Set();
let state = { tab: 'overview', params: {}, sessionChoice: null, revision: 0 };

function emit() {
  for (const fn of [...listeners]) {
    try { fn(); } catch { /* 订阅者异常不影响其他订阅者 */ }
  }
}

export const nav = {
  getSnapshot() { return state; },
  subscribe(fn) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  },
  /** 切换工作台页签；params 例如 { ledger: 'memory' } / { candidateId }。 */
  setTab(tab, params) {
    const nextTab = WORKBENCH_TAB_IDS.includes(tab) ? tab : 'overview';
    const nextParams = params && typeof params === 'object' ? { ...params } : {};
    state = { tab: nextTab, params: nextParams, sessionChoice: state.sessionChoice, revision: state.revision + 1 };
    emit();
  },
  patchParams(patch) {
    state = { tab: state.tab, params: { ...state.params, ...(patch || {}) }, sessionChoice: state.sessionChoice, revision: state.revision + 1 };
    emit();
  },
  /** 工作台内手动切换会话（用于同一面板查看不同会话绑定的项目）；null 回到主视图会话。 */
  chooseSession(sessionId) {
    state = { tab: state.tab, params: state.params, sessionChoice: sessionId || null, revision: state.revision + 1 };
    emit();
  },
  /** 仅用于测试/插件卸载时恢复初始状态。 */
  reset() {
    state = { tab: 'overview', params: {}, sessionChoice: null, revision: state.revision + 1 };
    emit();
  },
};

/** 由 apply() 赋值的真实宿主动作。未接通时给出可诊断的失败结果。 */
export const appActions = {
  openPanel(tab, params) { nav.setTab(tab, params); return { ok: false, message: '宿主动作尚未接通' }; },
  openSession() { return { ok: false, message: '宿主动作尚未接通' }; },
  openConversation() { return { ok: false, message: '宿主动作尚未接通' }; },
  openSettings() { return { ok: false, message: '宿主动作尚未接通' }; },
  openAssistant() { return { ok: false, message: '宿主动作尚未接通' }; },
  async insertPrompt() { return { ok: false, message: '宿主动作尚未接通' }; },
  async loadSessionEvents() { return { ok: false, error: '宿主动作尚未接通（remote:session 未注入）' }; },
};
