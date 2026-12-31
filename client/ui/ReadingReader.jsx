import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { callBridge, bridgeErrorText } from '../logic/bridge.js';
import {
  computeReadingRatio, readingProgressOf, statusTextOf, resolveAdjacentKey, parseMarkdownBlocks,
  READING_PREFS_DEFAULT, READING_FONT_FAMILIES, READING_THEMES, READING_WIDTHS,
} from '../logic/reading.js';
import { ErrorBanner, Banner, Empty, Spinner } from './Common.jsx';

function renderInline(tokens) {
  return (tokens || []).map((tok, i) => {
    if (tok.type === 'strong') return <strong key={i}>{tok.text}</strong>;
    if (tok.type === 'em') return <em key={i}>{tok.text}</em>;
    if (tok.type === 'code') return <code className="ik-reader__inline-code" key={i}>{tok.text}</code>;
    return <Fragment key={i}>{tok.text}</Fragment>;
  });
}

function renderBlock(block, index) {
  if (!block) return null;
  if (block.type === 'heading') {
    const level = Math.min(6, Math.max(1, block.level || 1));
    const Tag = `h${level}`;
    return <Tag key={`b-${index}`} className="ik-reader__h">{renderInline(block.inline)}</Tag>;
  }
  if (block.type === 'hr') return <hr key={`b-${index}`} className="ik-reader__hr" />;
  if (block.type === 'blockquote') {
    return <blockquote key={`b-${index}`} className="ik-reader__quote">{renderInline(block.inline)}</blockquote>;
  }
  if (block.type === 'list') {
    const items = (block.items || []).map((it, i) => <li key={i}>{renderInline(it.inline)}</li>);
    return block.ordered
      ? <ol key={`b-${index}`} className="ik-reader__list">{items}</ol>
      : <ul key={`b-${index}`} className="ik-reader__list">{items}</ul>;
  }
  if (block.type === 'fencedCode') {
    return (
      <pre key={`b-${index}`} className="ik-reader__code">
        <code>{block.text}</code>
      </pre>
    );
  }
  return <p key={`b-${index}`} className="ik-reader__p">{renderInline(block.inline)}</p>;
}

function PreferencesPanel({ prefs, onChange, disabled }) {
  const set = (patch) => onChange(patch);
  return (
    <div className="ik-reader__settings" data-ik-reader-settings>
      <div className="ik-reader__setting-row">
        <span className="ik-reader__setting-label">字体</span>
        <div className="ik-seg" role="group" aria-label="阅读字体">
          {READING_FONT_FAMILIES.map((f) => (
            <button
              key={f.id} type="button" className="ik-seg__btn" aria-pressed={prefs.fontFamily === f.id}
              onClick={() => set({ fontFamily: f.id })} disabled={disabled}
            >{f.label}</button>
          ))}
        </div>
      </div>
      <div className="ik-reader__setting-row">
        <span className="ik-reader__setting-label">字号</span>
        <div className="ik-row">
          <button
            type="button" className="ik-btn ik-btn--sm" aria-label="减小字号"
            onClick={() => set({ fontSize: Math.max(14, prefs.fontSize - 1) })}
            disabled={disabled || prefs.fontSize <= 14}
          >−</button>
          <span className="ik-reader__setting-value" data-ik-reader-fontsize>{prefs.fontSize}px</span>
          <button
            type="button" className="ik-btn ik-btn--sm" aria-label="增大字号"
            onClick={() => set({ fontSize: Math.min(28, prefs.fontSize + 1) })}
            disabled={disabled || prefs.fontSize >= 28}
          >+</button>
        </div>
      </div>
      <div className="ik-reader__setting-row">
        <span className="ik-reader__setting-label">行高</span>
        <select
          className="ik-select ik-input--sm" aria-label="阅读行高" value={String(prefs.lineHeight)}
          onChange={(e) => set({ lineHeight: Number(e.target.value) })} disabled={disabled}
        >
          {[1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2.0, 2.1, 2.2, 2.3, 2.4].map((v) => (
            <option key={v} value={String(v)}>{v.toFixed(1)}</option>
          ))}
        </select>
      </div>
      <div className="ik-reader__setting-row">
        <span className="ik-reader__setting-label">主题</span>
        <div className="ik-seg" role="group" aria-label="阅读主题">
          {READING_THEMES.map((t) => (
            <button
              key={t.id} type="button" className="ik-seg__btn" aria-pressed={prefs.theme === t.id}
              onClick={() => set({ theme: t.id })} disabled={disabled}
            >{t.label}</button>
          ))}
        </div>
      </div>
      <div className="ik-reader__setting-row">
        <span className="ik-reader__setting-label">版心</span>
        <div className="ik-seg" role="group" aria-label="版心宽度">
          {READING_WIDTHS.map((w) => (
            <button
              key={w.id} type="button" className="ik-seg__btn" aria-pressed={prefs.width === w.id}
              onClick={() => set({ width: w.id })} disabled={disabled}
            >{w.label}</button>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * 阅读器：章节切换、正文安全渲染、滚动进度实时保存与恢复、字体/显示设置。
 * 正文只经 reading.chapter 读取，不使用 innerHTML。
 */
export function ReadingReader({
  remote, sessionId, items, currentKey, onChangeKey, prefs, onPrefsChange, onProgressSaved,
  onMarkCurrent, onJumpSource, onRevise, onExportCurrent,
}) {
  const safePrefs = { ...READING_PREFS_DEFAULT, ...(prefs || {}) };
  const orderedKeys = useMemo(() => items.map((it) => it.key), [items]);
  const currentItem = useMemo(() => items.find((it) => it.key === currentKey) || null, [items, currentKey]);
  const currentIndex = orderedKeys.indexOf(currentKey);
  const prevKey = resolveAdjacentKey(orderedKeys, currentKey, 'prev');
  const nextKey = resolveAdjacentKey(orderedKeys, currentKey, 'next');

  const [content, setContent] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [displayPercent, setDisplayPercent] = useState(0);
  const [saveStatus, setSaveStatus] = useState('idle');
  const [saveError, setSaveError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [markBusy, setMarkBusy] = useState(false);

  const scrollRef = useRef(null);
  const cacheRef = useRef(new Map());
  const itemsRef = useRef(items);
  const currentRef = useRef(currentKey);
  const contentRef = useRef(content);
  const displayedRef = useRef(0);
  const restoringRef = useRef(false);
  const rafRef = useRef(null);
  const restoreClearRef = useRef(null);
  const debounceRef = useRef(null);
  const pendingRatioRef = useRef(null);
  const queueRef = useRef({ saving: false, pending: null });
  const remoteRef = useRef(remote);
  const sessionRef = useRef(sessionId);
  const progressSavedRef = useRef(onProgressSaved);
  itemsRef.current = items;
  currentRef.current = currentKey;
  contentRef.current = content;
  remoteRef.current = remote;
  sessionRef.current = sessionId;
  progressSavedRef.current = onProgressSaved;

  // 书数据刷新（item 的 sha/键集合变化）时清空正文缓存，避免读到过期内容。
  const cacheSignature = useMemo(() => items.map((it) => `${it.key}:${it.sha256 || ''}`).join('|'), [items]);
  const lastSignatureRef = useRef(cacheSignature);
  if (lastSignatureRef.current !== cacheSignature) {
    lastSignatureRef.current = cacheSignature;
    cacheRef.current.clear();
  }

  const runQueue = useCallback(() => {
    const q = queueRef.current;
    if (q.saving || !q.pending) return;
    const job = q.pending;
    q.pending = null;
    q.saving = true;
    setSaveStatus('saving');
    setSaveError(null);
    callBridge(remoteRef.current, sessionRef.current, { op: 'reading.progress', key: job.key, ratio: job.ratio })
      .then((res) => {
        if (progressSavedRef.current && res && res.entry) progressSavedRef.current(job.key, res.entry);
        setSaveStatus('saved');
      })
      .catch((err) => {
        setSaveStatus('error');
        setSaveError(err);
      })
      .finally(() => {
        q.saving = false;
        if (q.pending) runQueue();
      });
  }, []);

  const queueProgress = useCallback((key, ratio) => {
    if (!key) return;
    const safeRatio = Math.min(1, Math.max(0, Number(ratio) || 0));
    queueRef.current.pending = { key, ratio: safeRatio };
    if (!queueRef.current.saving) runQueue();
  }, [runQueue]);

  const flushPending = useCallback(() => {
    if (debounceRef.current) { clearTimeout(debounceRef.current); debounceRef.current = null; }
    const pending = pendingRatioRef.current;
    pendingRatioRef.current = null;
    if (pending) queueProgress(pending.key, pending.ratio);
  }, [queueProgress]);

  const scheduleSave = useCallback((key, ratio) => {
    pendingRatioRef.current = { key, ratio };
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      const pending = pendingRatioRef.current;
      pendingRatioRef.current = null;
      if (pending) queueProgress(pending.key, pending.ratio);
    }, 500);
  }, [queueProgress]);

  // 加载当前章正文（内存缓存 + 相邻预取）
  useEffect(() => {
    if (!currentKey) {
      setContent(null); setLoading(false); setLoadError(null);
      return undefined;
    }
    let active = true;
    setLoadError(null);
    const cached = cacheRef.current.get(currentKey);
    if (cached) {
      setContent(cached);
      setLoading(false);
    } else {
      setContent(null);
      setLoading(true);
      callBridge(remote, sessionId, { op: 'reading.chapter', key: currentKey }).then((data) => {
        cacheRef.current.set(currentKey, data);
        if (active && currentRef.current === currentKey) {
          setContent(data);
          setLoading(false);
        }
        const nextKeyForPrefetch = resolveAdjacentKey(orderedKeys, currentKey, 'next');
        if (nextKeyForPrefetch && !cacheRef.current.has(nextKeyForPrefetch)) {
          callBridge(remote, sessionId, { op: 'reading.chapter', key: nextKeyForPrefetch })
            .then((nextData) => { cacheRef.current.set(nextKeyForPrefetch, nextData); })
            .catch(() => {});
        }
      }).catch((err) => {
        if (active && currentRef.current === currentKey) {
          setLoading(false);
          setLoadError(err);
        }
      });
    }
    return () => { active = false; };
  }, [currentKey, reloadNonce, remote, sessionId, orderedKeys]);

  // 切换章节/卸载时立即刷出未落盘进度
  useEffect(() => () => { flushPending(); }, [currentKey, flushPending]);
  useEffect(() => () => {
    flushPending();
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    if (restoreClearRef.current) { restoreClearRef.current(); restoreClearRef.current = null; }
  }, [flushPending]);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const onPageHide = () => flushPending();
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [flushPending]);

  // 内容就绪后恢复滚动位置，并记录一次 lastReadAt/lastKey
  useEffect(() => {
    if (!content || content.key !== currentKey) return undefined;
    const el = scrollRef.current;
    if (!el) return undefined;
    const item = (itemsRef.current || []).find((it) => it.key === currentKey);
    const savedRatio = item ? Math.min(1, Math.max(0, Number(item.ratio) || 0)) : 0;
    restoringRef.current = true;
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      const node = scrollRef.current;
      if (!node) { restoringRef.current = false; return; }
      const maxScroll = node.scrollHeight - node.clientHeight;
      const ratio = maxScroll <= 0 ? 1 : savedRatio;
      if (maxScroll > 0) node.scrollTop = ratio * maxScroll;
      const pct = readingProgressOf(ratio);
      displayedRef.current = pct;
      setDisplayPercent(pct);
      queueProgress(currentKey, ratio);
      raf2 = requestAnimationFrame(() => { restoringRef.current = false; });
      restoreClearRef.current = () => { if (raf2) cancelAnimationFrame(raf2); restoringRef.current = false; restoreClearRef.current = null; };
    });
    return () => {
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      if (restoreClearRef.current) { restoreClearRef.current(); restoreClearRef.current = null; }
      restoringRef.current = false;
    };
  }, [content && content.key, currentKey, queueProgress]);

  // 外部批量标记/进度写回后同步显示百分比
  useEffect(() => {
    if (!currentItem) return;
    const pct = currentItem.readingStatus === 'finished' ? 100 : (Number(currentItem.progress) || 0);
    displayedRef.current = pct;
    setDisplayPercent(pct);
  }, [currentKey, currentItem && currentItem.progress, currentItem && currentItem.readingStatus]);

  const onScroll = useCallback(() => {
    if (restoringRef.current || !contentRef.current) return;
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const node = scrollRef.current;
      if (!node) return;
      const key = currentRef.current;
      if (!key) return;
      const ratio = computeReadingRatio(node.scrollTop, node.scrollHeight, node.clientHeight);
      const pct = readingProgressOf(ratio);
      if (pct !== displayedRef.current) {
        displayedRef.current = pct;
        setDisplayPercent(pct);
      }
      scheduleSave(key, ratio);
    });
  }, [scheduleSave]);

  const blocks = useMemo(() => (content && content.body ? parseMarkdownBlocks(content.body) : []), [content]);

  const retryLoad = () => { setLoadError(null); cacheRef.current.delete(currentKey); setReloadNonce((n) => n + 1); };

  const markCurrent = async (finished) => {
    if (!currentKey || markBusy) return;
    setMarkBusy(true);
    setActionError(null);
    try {
      await onMarkCurrent(currentKey, finished);
      const pct = finished ? 100 : 0;
      displayedRef.current = pct;
      setDisplayPercent(pct);
    } catch (err) {
      setActionError(err);
    } finally {
      setMarkBusy(false);
    }
  };

  const insertRevision = async () => {
    if (!currentItem) return;
    setActionError(null);
    try {
      await onRevise(currentItem);
    } catch (err) {
      setActionError(err);
    }
  };

  if (items.length === 0) {
    return <Empty title="还没有可阅读的内容">完成章节提交后生效稿会出现在这里；待作者裁决的候选稿也会显示在「待裁决候选」分组。</Empty>;
  }

  const isFinished = currentItem && currentItem.readingStatus === 'finished';
  const positionText = currentIndex >= 0 ? `第 ${currentIndex + 1} / ${items.length} 篇` : '未选择章节';
  const effectiveItems = items.filter((it) => it.kind === 'effective');
  const pendingItems = items.filter((it) => it.kind === 'candidate');
  const saveText = saveStatus === 'saving' ? '保存中…' : saveStatus === 'saved' ? '已保存' : saveStatus === 'error' ? '保存失败' : '';

  return (
    <div className="ik-reader" data-ik-reader>
      <aside className="ik-reader__side" aria-label="章节目录">
        <div className="ik-reader__side-head">
          <span>章节目录</span>
          <span className="ik-small ik-muted">{items.length} 篇</span>
        </div>
        {effectiveItems.length > 0 ? (
          <div className="ik-reader__group">
            <span className="ik-section-label">已完成</span>
            {effectiveItems.map((it) => (
              <button
                key={it.key} type="button" data-ik-reader-chapter={it.key}
                className={`ik-reader__toc-item${it.key === currentKey ? ' is-active' : ''}`}
                aria-current={it.key === currentKey ? 'true' : undefined}
                onClick={() => onChangeKey(it.key)}
                title={`第${it.chapter}章 ${it.title}`}
              >
                <span className="ik-reader__toc-ch">第{it.chapter}章</span>
                <span className="ik-reader__toc-title">{it.title}</span>
                <span className="ik-reader__toc-meta">
                  {it.hasPendingCandidate ? '有待裁决' : statusTextOf(it)}
                </span>
              </button>
            ))}
          </div>
        ) : null}
        {pendingItems.length > 0 ? (
          <div className="ik-reader__group">
            <span className="ik-section-label">待裁决候选</span>
            {pendingItems.map((it) => (
              <button
                key={it.key} type="button" data-ik-reader-chapter={it.key}
                className={`ik-reader__toc-item${it.key === currentKey ? ' is-active' : ''}`}
                aria-current={it.key === currentKey ? 'true' : undefined}
                onClick={() => onChangeKey(it.key)}
                title={`第${it.chapter}章 候选 ${it.title}`}
              >
                <span className="ik-reader__toc-ch">第{it.chapter}章</span>
                <span className="ik-reader__toc-title">{it.title}</span>
                <span className="ik-reader__toc-meta">待裁决</span>
              </button>
            ))}
          </div>
        ) : null}
      </aside>

      <section className="ik-reader__main">
        <div className="ik-reader__toolbar">
          <div className="ik-reader__toolbar-row">
            <button type="button" className="ik-btn ik-btn--sm" aria-label="上一章" disabled={!prevKey} onClick={() => prevKey && onChangeKey(prevKey)} title="上一篇">上一章</button>
            <select
              className="ik-select ik-input--sm ik-reader__select" aria-label="跳转章节" value={currentKey || ''}
              onChange={(e) => { if (e.target.value) onChangeKey(e.target.value); }}
            >
              {items.map((it) => (
                <option key={it.key} value={it.key}>
                  {`第${it.chapter}章 ${it.title} · ${it.kind === 'effective' ? '已完成' : '待裁决'}`}
                </option>
              ))}
            </select>
            <button type="button" className="ik-btn ik-btn--sm" aria-label="下一章" disabled={!nextKey} onClick={() => nextKey && onChangeKey(nextKey)} title="下一篇">下一章</button>
            <span className="ik-small ik-muted ik-nowrap" data-ik-reader-pos>{positionText}</span>
            <span className="ik-reader__spacer" />
            <button type="button" className="ik-btn ik-btn--sm" onClick={() => setSettingsOpen((v) => !v)} aria-expanded={settingsOpen} aria-label="显示设置">显示设置</button>
          </div>
          <div className="ik-reader__toolbar-row">
            <div className="ik-row ik-reading-inline-progress">
              <div className="ik-progress ik-reading-inline-progress__bar" role="progressbar" aria-label="阅读进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={displayPercent}>
                <span className="ik-progress__fill" style={{ width: `${displayPercent}%` }} />
              </div>
              <span className="ik-small ik-nowrap" data-ik-reader-progress>{displayPercent}%</span>
              {saveText ? <span className={`ik-xs ${saveStatus === 'error' ? 'ik-reading-save--error' : 'ik-muted'}`} data-ik-reader-save>{saveText}</span> : null}
            </div>
            <span className="ik-reader__spacer" />
            <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => markCurrent(!isFinished)} disabled={markBusy || !currentItem}>{isFinished ? '标记未读' : '标记已读'}</button>
            <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => onJumpSource(currentItem)} disabled={!currentItem}>查看源文件</button>
            <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={insertRevision} disabled={!currentItem}>填入修订指令</button>
            <button type="button" className="ik-btn ik-btn--sm ik-btn--soft" onClick={() => onExportCurrent(currentItem)} disabled={!currentItem}>导出本篇</button>
          </div>
          {settingsOpen ? <PreferencesPanel prefs={safePrefs} onChange={onPrefsChange} disabled={false} /> : null}
        </div>

        {saveError ? <Banner tone="warning" title="阅读进度保存失败">{bridgeErrorText(saveError)}</Banner> : null}
        {actionError ? <ErrorBanner error={actionError} title="操作失败" /> : null}
        {loadError ? <ErrorBanner error={loadError} title="正文读取失败" onRetry={retryLoad} /> : null}

        <div
          className="ik-reader__scroll" ref={scrollRef} onScroll={onScroll}
          data-theme={safePrefs.theme}
          data-ik-reader-scroll tabIndex={0} aria-label="正文阅读区"
        >
          {loading ? <Spinner label="正在读取正文…" /> : null}
          {!loading && !content && !loadError ? <Empty title="选择左侧章节开始阅读" /> : null}
          {content ? (
            <article
              className="ik-reader__paper"
              data-theme={safePrefs.theme}
              data-font={safePrefs.fontFamily}
              data-width={safePrefs.width}
              data-ik-reader-body
              data-chapter-key={content.key}
              style={{ '--ik-reader-font-size': `${safePrefs.fontSize}px`, '--ik-reader-line-height': safePrefs.lineHeight }}
            >
              <div className="ik-reader__meta">
                <span className="ik-small ik-muted">第{content.chapter}章{content.title ? ` · ${content.title}` : ''}</span>
                <span className={`ik-pill ${content.kind === 'effective' ? 'ik-pill--good' : 'ik-pill--warning'}`}>
                  {content.kind === 'effective' ? '已完成 · 生效稿' : '待裁决候选'}
                </span>
              </div>
              {blocks.map((b, i) => renderBlock(b, i))}
            </article>
          ) : null}
        </div>
      </section>
    </div>
  );
}

export default ReadingReader;
