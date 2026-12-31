import { useCallback, useEffect, useRef, useState } from 'react';
import { callBridge, bridgeErrorText } from '../logic/bridge.js';
import { UiIcon } from './Chrome.jsx';

export function cls(...parts) {
  return parts.filter(Boolean).join(' ');
}

/**
 * 读取型桥接查询：sessionId / 请求内容变化或手动 reload 时重新拉取；卸载后丢弃结果。
 * request 为纯 JSON 对象（如 {op:'ledger'}）。
 */
export function useBridgeQuery(remote, sessionId, request, options = {}) {
  const { enabled = true } = options;
  const reqKey = request ? JSON.stringify(request) : '';
  const [state, setState] = useState({ data: null, error: null, loading: Boolean(enabled && sessionId && request) });
  const [nonce, setNonce] = useState(0);
  const remoteRef = useRef(remote);
  const requestRef = useRef(request);
  remoteRef.current = remote;
  requestRef.current = request;

  useEffect(() => {
    if (!enabled || !sessionId || !requestRef.current) {
      setState((s) => (s.loading ? { ...s, loading: false } : s));
      return undefined;
    }
    let cancelled = false;
    setState({ data: null, error: null, loading: true });
    callBridge(remoteRef.current, sessionId, requestRef.current).then((data) => {
      if (!cancelled) setState({ data, error: null, loading: false });
    }).catch((error) => {
      if (!cancelled) setState({ data: null, error, loading: false });
    });
    return () => { cancelled = true; };
  }, [sessionId, reqKey, enabled, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const setData = useCallback((data) => setState((s) => ({ ...s, data })), []);
  return { ...state, reload, setData };
}

/** 写操作/手动动作的忙碌与错误状态（一次只跑一个动作）。 */
export function useRun() {
  const [busyKey, setBusyKey] = useState(null);
  const [error, setError] = useState(null);
  const run = useCallback(async (key, fn) => {
    setBusyKey(key);
    setError(null);
    try {
      return await fn();
    } catch (err) {
      setError(err);
      return null;
    } finally {
      setBusyKey(null);
    }
  }, []);
  const clearError = useCallback(() => setError(null), []);
  return { busyKey, error, setError, run, clearError };
}

export function Spinner({ label }) {
  return (
    <span className="ik-loading" role="status">
      <span className="ik-spinner" aria-hidden="true" />
      {label || '加载中…'}
    </span>
  );
}

export function Loading({ label }) {
  return <div className="ik-empty"><Spinner label={label || '正在读取墨井数据…'} /></div>;
}

export function Pill({ tone = 'neutral', children, title }) {
  return <span className={cls('ik-pill', `ik-pill--${tone}`)} title={title}>{children}</span>;
}

export function ErrorBanner({ error, title, onRetry, retryLabel }) {
  if (!error) return null;
  return (
    <div className="ik-banner ik-banner--danger" role="alert">
      <span className="ik-banner__icon" aria-hidden="true"><UiIcon name="danger" /></span>
      <div className="ik-banner__body">
        {title ? <span className="ik-banner__title">{title}</span> : null}
        <span className="ik-banner__text ik-break">{bridgeErrorText(error)}</span>
      </div>
      {onRetry ? <div className="ik-banner__actions"><button type="button" className="ik-btn ik-btn--sm" onClick={onRetry}>{retryLabel || '重试'}</button></div> : null}
    </div>
  );
}

export function Banner({ tone = 'info', title, children, actions, icon }) {
  const iconName = tone === 'success' ? 'success' : tone === 'warning' ? 'warning' : tone === 'danger' ? 'danger' : 'info';
  return (
    <div className={cls('ik-banner', `ik-banner--${tone}`)} role={tone === 'danger' ? 'alert' : undefined}>
      <span className="ik-banner__icon" aria-hidden="true">{icon || <UiIcon name={iconName} />}</span>
      <div className="ik-banner__body">
        {title ? <span className="ik-banner__title">{title}</span> : null}
        {children ? <span className="ik-banner__text">{children}</span> : null}
      </div>
      {actions ? <div className="ik-banner__actions">{actions}</div> : null}
    </div>
  );
}

export function Card({ title, subtitle, actions, children, flat, flush, className, tone, headless, help, subtitleVisible }) {
  return (
    <section className={cls('ik-card', flat && 'ik-card--flat', className)}>
      {!headless && (title || actions) ? (
        <div className="ik-card__head">
          <div className="ik-col ik-col--tight" style={{ minWidth: 0 }}>
            {title ? <h3 className="ik-card__title" title={subtitle && !subtitleVisible ? subtitle : undefined}>{title}</h3> : null}
            {subtitle && subtitleVisible ? <p className="ik-card__sub">{subtitle}</p> : null}
          </div>
          {actions ? <div className="ik-card__actions">{actions}</div> : null}
        </div>
      ) : null}
      <div className={cls('ik-card__body', flush && 'ik-card__body--flush')}>
        {children}
        {help ? <Details summary="说明">{help}</Details> : null}
      </div>
    </section>
  );
}

export function Stat({ label, value, hint, tone, small, hintVisible, title }) {
  return (
    <div className={cls('ik-stat', tone && `ik-stat--${tone}`)} title={hint && !hintVisible ? hint : title}>
      <span className="ik-stat__label">{label}</span>
      <span className={cls('ik-stat__value', small && 'ik-stat__value--sm')}>{value}</span>
      {hint && hintVisible ? <span className="ik-stat__hint">{hint}</span> : null}
    </div>
  );
}

export function Empty({ title, children, tall }) {
  return (
    <div className={cls('ik-empty', tall && 'ik-empty--tall')}>
      {title ? <div className="ik-empty__title">{title}</div> : null}
      {children ? <div className="ik-empty__text">{children}</div> : null}
    </div>
  );
}

export function CopyButton({ text, label = '复制', small = true, title }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  const copy = async () => {
    const value = String(text == null ? '' : text);
    let ok = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
        ok = true;
      } else if (typeof document !== 'undefined') {
        const ta = document.createElement('textarea');
        ta.value = value;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand && document.execCommand('copy');
        document.body.removeChild(ta);
      }
    } catch { ok = false; }
    setCopied(ok);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1600);
  };
  return (
    <button type="button" className={cls('ik-btn', small && 'ik-btn--sm', 'ik-btn--ghost')} onClick={copy} title={title || `复制：${text}`}>
      {copied ? '已复制' : label}
    </button>
  );
}

export function Field({ label, hint, error, children, htmlFor, className, hintVisible }) {
  return (
    <div className={cls('ik-field', className)} title={hint && !hintVisible ? hint : undefined}>
      {label ? <label className="ik-field__label" htmlFor={htmlFor} title={hint && !hintVisible ? hint : undefined}>{label}</label> : null}
      {children}
      {hint && hintVisible && !error ? <span className="ik-field__hint">{hint}</span> : null}
      {error ? <span className="ik-field__error" role="alert">{error}</span> : null}
    </div>
  );
}

export function Pre({ children, className, tall }) {
  return <pre className={cls('ik-pre', tall && 'ik-pre--tall', className)}>{typeof children === 'string' ? children : String(children == null ? '' : children)}</pre>;
}

export function Details({ summary, children, open, className }) {
  return (
    <details className={cls('ik-details', className)} open={open}>
      <summary>{summary}</summary>
      <div className="ik-details__body">{children}</div>
    </details>
  );
}

export function KV({ rows }) {
  const list = (rows || []).filter((r) => r && r[1] !== undefined && r[1] !== null && r[1] !== '');
  if (list.length === 0) return null;
  return (
    <dl className="ik-kv">
      {list.map(([k, v]) => (
        <div key={k} style={{ display: 'contents' }}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Divider() {
  return <hr className="ik-divider" />;
}
