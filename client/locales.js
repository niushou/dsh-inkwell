/** 注册到宿主 locale 服务的命名空间字典（界面主体为中文；英文用于宿主语言切换时的外壳文案）。 */

export const NS = 'inkwell-ui';

export const zh = Object.freeze({
  panel: '墨井工作台',
  'main.title': '墨井工作台',
  'assistant.tab': '墨井创作助手',
  'assistant.guide.title': '墨井创作助手',
  'assistant.guide.description': '项目状态、待放行候选与快捷指令',
  'assistant.header.action': '墨井',
  'settings.nav': '墨井',
  'settings.title': '墨井配置',
  'tool.generic': '墨井工具',
});

export const en = Object.freeze({
  panel: 'Inkwell Workbench',
  'main.title': 'Inkwell Workbench',
  'assistant.tab': 'Inkwell Assistant',
  'assistant.guide.title': 'Inkwell Assistant',
  'assistant.guide.description': 'Project status, pending candidates and quick prompts',
  'assistant.header.action': 'Inkwell',
  'settings.nav': 'Inkwell',
  'settings.title': 'Inkwell settings',
  'tool.generic': 'Inkwell tool',
});

/** 幂等注册中英文字典，返回清理函数。宿主缺少 locale 时安全降级。 */
export function registerInkwellLocale(ctx) {
  const locale = ctx && ctx.locale;
  if (!locale || typeof locale.register !== 'function') return () => {};
  const disposers = [];
  for (const [language, dict] of [['zh', zh], ['en', en]]) {
    try {
      const dispose = locale.register(NS, language, dict);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch { /* 宿主不支持该语言时忽略，界面仍以中文显示 */ }
  }
  return () => {
    for (const dispose of disposers) {
      try { dispose(); } catch { /* ignore */ }
    }
  };
}
