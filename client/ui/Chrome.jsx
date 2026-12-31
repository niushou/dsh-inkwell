import { appActions } from '../logic/nav.js';

/** 墨井图标：一滴墨 + 笔触弧线。纯内联 SVG，不用外部图标字体/CDN。 */
export function InkIcon({ size = 18, className }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M12 2.9c3.7 4.3 6.1 7.2 6.1 10.6A6.1 6.1 0 0 1 12 19.6a6.1 6.1 0 0 1-6.1-6.1C5.9 10.1 8.3 7.2 12 2.9Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path d="M9.2 13.1c.8 1.8 1.8 2.8 3.3 3.1" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="16.1" cy="19.8" r="1.15" fill="currentColor" />
    </svg>
  );
}

/** 通用线性图标：提示、成功、警告、错误。统一用 SVG，避免混用字符符号。 */
export function UiIcon({ name = 'info', size = 16, className }) {
  const glyph = {
    info: (
      <>
        <circle cx="10" cy="10" r="7.2" />
        <path d="M10 9.1v4.1" />
        <circle cx="10" cy="6.5" r="0.9" fill="currentColor" stroke="none" />
      </>
    ),
    success: (
      <>
        <circle cx="10" cy="10" r="7.2" />
        <path d="m6.8 10.2 2.2 2.2 4.2-4.5" />
      </>
    ),
    warning: (
      <>
        <path d="M10 2.9 17.3 15.5H2.7L10 2.9Z" strokeLinejoin="round" />
        <path d="M10 7.5v3.7" />
        <circle cx="10" cy="13.3" r="0.9" fill="currentColor" stroke="none" />
      </>
    ),
    danger: (
      <>
        <circle cx="10" cy="10" r="7.2" />
        <path d="m7.5 7.5 5 5m0-5-5 5" />
      </>
    ),
  }[name] || null;
  if (!glyph) return null;
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      {glyph}
    </svg>
  );
}

/** 左侧栏入口图标（sidebar.panellist）：宿主负责按钮/标签，我们只画图标。 */
export function SidebarIcon(props) {
  const size = props && Number.isFinite(props.size) ? props.size : 18;
  return <InkIcon size={size} className="ik-navicon" />;
}

/** 设置页导航图标（settings.section.icon）：同一 id 对应我们的 section。 */
export function SettingsIcon(props) {
  const size = props && Number.isFinite(props.size) ? props.size : 18;
  return <InkIcon size={size} className="ik-navicon" />;
}

/** 会话标题栏快捷按钮（conversation.session.header.actions）：打开右侧创作助手。 */
export function HeaderButton() {
  const open = () => { appActions.openAssistant(); };
  return (
    <button type="button" className="ik-header-btn" onClick={open} title="打开墨井创作助手" aria-label="打开墨井创作助手">
      <InkIcon size={15} />
      <span>墨井</span>
    </button>
  );
}
