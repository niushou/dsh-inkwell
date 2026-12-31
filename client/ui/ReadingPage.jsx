import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { callBridge } from '../logic/bridge.js';
import {
  useBridgeQuery, Card, Stat, Banner, ErrorBanner, Empty, Loading, CopyButton,
} from './Common.jsx';
import { formatBytes, formatTime, parentDir, safePromptText } from '../logic/paths.js';
import {
  sortReadingItems, filterReadingItems, summarizeReading, pickInitialReadingKey, statusTextOf,
  resolveExportTargets, buildManuscriptMarkdown, buildExportFilename, scopeLabelForTargets, downloadMarkdownFile,
  READING_PREFS_DEFAULT,
} from '../logic/reading.js';
import { nav, appActions } from '../logic/nav.js';
import { ReadingReader } from './ReadingReader.jsx';

const VIEWS = Object.freeze([
  { id: 'reader', label: '阅读器' },
  { id: 'completed', label: '已完成章节' },
  { id: 'export', label: '导出' },
]);

const normalizeView = (v) => (VIEWS.some((x) => x.id === v) ? v : 'reader');

function timeText(iso) {
  if (!iso) return '—';
  const t = formatTime(iso);
  return t || '—';
}

function ProgressCell({ item }) {
  const pct = Math.max(0, Math.min(100, Number(item && item.progress) || 0));
  return (
    <div className="ik-reading-progress-cell">
      <div className="ik-progress ik-reading-progress-cell__bar">
        <span className="ik-progress__fill" style={{ width: `${pct}%` }} />
      </div>
      <span className="ik-small ik-nowrap">{pct}% · {statusTextOf(item)}</span>
    </div>
  );
}

export function ReadingPage({ remote, sessionId, shell, refreshShell, params }) {
  const pView = params && params.view;
  const pKey = params && params.key;
  const pScope = params && params.scope;
  const bookQ = useBridgeQuery(remote, sessionId, { op: 'reading.book' }, {
    enabled: Boolean(shell.storyOk && !shell.switching),
  });
  const book = bookQ.data;
  const bookRef = useRef(book);
  bookRef.current = book;
  const applyBookData = useCallback((nextOrUpdater) => {
    const prev = bookRef.current;
    if (!prev) return;
    const next = typeof nextOrUpdater === 'function' ? nextOrUpdater(prev) : nextOrUpdater;
    bookRef.current = next;
    bookQ.setData(next);
  }, [bookQ.setData]);
  const items = useMemo(() => sortReadingItems(book && Array.isArray(book.items) ? book.items : []), [book]);
  const counts = (book && book.counts) || { effective: items.filter((i) => i.kind === 'effective').length, pending: items.filter((i) => i.kind === 'candidate').length, total: items.length };
  const summary = useMemo(() => summarizeReading(items), [items]);

  const [view, setView] = useState(() => normalizeView(pView));
  const [currentKey, setCurrentKey] = useState(() => pKey || null);
  const [prefs, setPrefs] = useState(null);
  const prefsTouchedRef = useRef(false);
  const [selectedEffective, setSelectedEffective] = useState([]);
  const [selectedPending, setSelectedPending] = useState([]);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [notice, setNotice] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null);
  const [exportScope, setExportScope] = useState(() => pScope || 'all-effective');
  const [includeBookTitle, setIncludeBookTitle] = useState(true);
  const [exportState, setExportState] = useState({ phase: 'idle', done: 0, total: 0, percent: 0, error: null, result: null });
  const prefsTimerRef = useRef(null);
  const pendingPrefsRef = useRef(null);
  const cancelExportRef = useRef(false);
  const remoteRef = useRef(remote);
  const sessionRef = useRef(sessionId);
  const bookPrefsRef = useRef(READING_PREFS_DEFAULT);
  remoteRef.current = remote;
  sessionRef.current = sessionId;
  bookPrefsRef.current = (book && book.prefs) || READING_PREFS_DEFAULT;

  const showNotice = useCallback((text, tone = 'success', dialog = false) => {
    setNotice({ text, tone, dialog });
  }, []);

  // params 外部跳转同步
  useEffect(() => { if (pView) setView(normalizeView(pView)); }, [pView]);
  useEffect(() => { if (pKey) setCurrentKey(pKey); }, [pKey]);
  useEffect(() => { if (pScope) setExportScope(pScope); }, [pScope]);

  // 偏好初始化与卸载刷出
  useEffect(() => {
    if (book && !prefsTouchedRef.current) setPrefs(book.prefs || READING_PREFS_DEFAULT);
  }, [book]);
  useEffect(() => () => {
    if (prefsTimerRef.current) clearTimeout(prefsTimerRef.current);
    const pending = pendingPrefsRef.current;
    pendingPrefsRef.current = null;
    if (pending) callBridge(remoteRef.current, sessionRef.current, { op: 'reading.prefs', prefs: pending }).catch(() => {});
  }, []);
  const effectivePrefs = { ...READING_PREFS_DEFAULT, ...(prefs || bookPrefsRef.current || {}) };

  // 当前阅读项回退/初始化
  useEffect(() => {
    if (!book) return;
    if (items.length === 0) { if (currentKey) setCurrentKey(null); return; }
    if (!currentKey || !items.some((it) => it.key === currentKey)) {
      const next = pickInitialReadingKey(items, pKey, book.lastKey);
      if (next) setCurrentKey(next);
    }
  }, [book, items, currentKey, pKey]);

  const updateItemProgress = useCallback((key, entry) => {
    if (!key || !entry) return;
    applyBookData((prev) => ({
      ...prev,
      lastKey: key,
      items: prev.items.map((it) => (it.key === key ? {
        ...it,
        progress: entry.progress !== undefined ? entry.progress : it.progress,
        ratio: entry.ratio !== undefined ? entry.ratio : it.ratio,
        readingStatus: entry.status || entry.readingStatus || it.readingStatus,
        lastReadAt: entry.lastReadAt !== undefined ? entry.lastReadAt : it.lastReadAt,
        finishedAt: entry.finishedAt !== undefined ? entry.finishedAt : it.finishedAt,
      } : it)),
    }));
  }, [applyBookData]);

  const applyMarkLocally = useCallback((keys, finished) => {
    const now = new Date().toISOString();
    const keySet = new Set(keys);
    applyBookData((prev) => ({
      ...prev,
      lastKey: (!finished && prev.lastKey && keySet.has(prev.lastKey)) ? null : prev.lastKey,
      items: prev.items.map((it) => (keySet.has(it.key) ? {
        ...it,
        progress: finished ? 100 : 0,
        ratio: finished ? 1 : 0,
        readingStatus: finished ? 'finished' : 'unread',
        lastReadAt: finished ? now : null,
        finishedAt: finished ? now : null,
      } : it)),
    }));
  }, [applyBookData]);

  const refreshBook = useCallback(async () => {
    try {
      const data = await callBridge(remoteRef.current, sessionRef.current, { op: 'reading.book' });
      bookRef.current = data;
      bookQ.setData(data);
      return data;
    } catch (err) {
      setError(err);
      return null;
    }
  }, [bookQ.setData]);

  const changePrefs = useCallback((patch) => {
    prefsTouchedRef.current = true;
    setPrefs((prev) => ({ ...READING_PREFS_DEFAULT, ...(prev || bookPrefsRef.current || {}), ...patch }));
    pendingPrefsRef.current = { ...(pendingPrefsRef.current || {}), ...patch };
    if (prefsTimerRef.current) clearTimeout(prefsTimerRef.current);
    prefsTimerRef.current = setTimeout(() => {
      prefsTimerRef.current = null;
      const body = pendingPrefsRef.current;
      pendingPrefsRef.current = null;
      if (!body) return;
      callBridge(remoteRef.current, sessionRef.current, { op: 'reading.prefs', prefs: body })
        .then((res) => {
          if (res && res.prefs) setPrefs(res.prefs);
          setError(null);
        })
        .catch((err) => setError(err));
    }, 300);
  }, []);

  const goView = useCallback((next, extra = {}) => {
    const v = normalizeView(next);
    setView(v);
    nav.patchParams({ view: v, ...extra });
  }, []);

  const openReader = useCallback((key) => {
    if (!key) return;
    setCurrentKey(key);
    setView('reader');
    nav.patchParams({ view: 'reader', key });
  }, []);

  const openExport = useCallback((scope, key) => {
    const nextKey = key || currentKey;
    if (key) setCurrentKey(key);
    setExportScope(scope);
    setView('export');
    setNotice(null);
    nav.patchParams({ view: 'export', scope, ...(nextKey ? { key: nextKey } : {}) });
  }, [currentKey]);

  const onChangeKey = useCallback((key) => {
    if (!key) return;
    setCurrentKey(key);
    nav.patchParams({ view: 'reader', key });
  }, []);

  const markKeys = useCallback(async (group, keys, finished) => {
    if (!Array.isArray(keys) || keys.length === 0 || busy) return;
    setBusy(`mark-${group}`);
    setError(null);
    try {
      await callBridge(remoteRef.current, sessionRef.current, { op: 'reading.mark', keys, finished });
      applyMarkLocally(keys, finished);
      if (group === 'effective') setSelectedEffective([]);
      else setSelectedPending([]);
      showNotice(`已标记 ${keys.length} 项为${finished ? '已读' : '未读'}。`, 'success');
      refreshBook();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }, [busy, applyMarkLocally, refreshBook, showNotice]);

  const markCurrent = useCallback(async (key, finished) => {
    await callBridge(remoteRef.current, sessionRef.current, { op: 'reading.mark', keys: [key], finished });
    applyMarkLocally([key], finished);
    showNotice(`已标记当前项为${finished ? '已读' : '未读'}。`, 'success');
    refreshBook();
  }, [applyMarkLocally, refreshBook, showNotice]);

  const jumpSource = useCallback((item) => {
    if (!item || !item.relativePath) return;
    const dir = parentDir(item.relativePath) || (item.kind === 'effective' ? 'chapters' : '.inkwell/candidates');
    nav.setTab('structure', { dir, file: item.relativePath });
  }, []);

  const revise = useCallback(async (item) => {
    if (!item) return;
    const root = safePromptText(shell.projectRoot || '', 260);
    const rel = safePromptText(item.relativePath || '', 200);
    const kindText = item.kind === 'effective'
      ? `生效稿（第${item.chapter}章 · ${item.title || ''}）`
      : `待裁决候选稿（第${item.chapter}章 · ${item.title || ''}）`;
    const prompt = `请阅读项目 ${root} 中的${kindText} ${rel}，结合墨井的结构、设定与伏笔给出具体修订建议或修订方案；不要直接写入受保护文件；如需改稿请走正常写作/提交链路。`;
    let res;
    try {
      res = await appActions.insertPrompt(sessionId, prompt);
    } catch (err) {
      res = { ok: false, message: err && err.message ? err.message : String(err) };
    }
    const ok = Boolean(res && res.ok);
    showNotice(
      ok ? '已填入当前会话输入框，确认或修改后手动发送。' : ((res && res.message) || '无法填入输入框，请检查会话状态。'),
      ok ? 'success' : 'warning',
      ok,
    );
  }, [sessionId, shell.projectRoot, showNotice]);

  // 列表筛选与选择
  const filtered = useMemo(() => filterReadingItems(items, { query, statusFilter }), [items, query, statusFilter]);
  const effectiveRows = useMemo(() => filtered.filter((it) => it.kind === 'effective'), [filtered]);
  const pendingRows = useMemo(() => filtered.filter((it) => it.kind === 'candidate'), [filtered]);
  const toggleSelected = useCallback((group, key) => {
    const setter = group === 'effective' ? setSelectedEffective : setSelectedPending;
    setter((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  }, []);
  const toggleAll = useCallback((group, visibleRows) => {
    const selected = group === 'effective' ? selectedEffective : selectedPending;
    const setter = group === 'effective' ? setSelectedEffective : setSelectedPending;
    const keys = visibleRows.map((it) => it.key);
    const allSelected = keys.length > 0 && keys.every((k) => selected.includes(k));
    setter(allSelected ? selected.filter((k) => !keys.includes(k)) : [...new Set([...selected, ...keys])]);
  }, [selectedEffective, selectedPending]);

  // 导出范围与目标
  const exportOptions = useMemo(() => {
    const opts = [];
    if (summary.effective > 0) opts.push({ value: 'all-effective', label: `整本书（已完成生效稿）· ${summary.effective} 章` });
    if (selectedEffective.length > 0) opts.push({ value: 'selected-effective', label: `所选已完成章节 · ${selectedEffective.length} 章` });
    if (selectedPending.length > 0) opts.push({ value: 'selected-pending', label: `所选待裁决候选 · ${selectedPending.length} 篇` });
    const cur = items.find((it) => it.key === currentKey);
    if (cur) opts.push({ value: 'current', label: `当前阅读项 · 第 ${cur.chapter} 章${cur.kind === 'candidate' ? '（待裁决）' : ''}` });
    return opts;
  }, [summary.effective, selectedEffective.length, selectedPending.length, items, currentKey]);
  const activeScope = exportOptions.some((o) => o.value === exportScope) ? exportScope : (exportOptions[0] ? exportOptions[0].value : '');
  const targets = useMemo(() => resolveExportTargets(book, {
    scope: activeScope, selectedEffective, selectedPending, currentKey,
  }), [book, activeScope, selectedEffective, selectedPending, currentKey]);
  const exportBusy = exportState.phase === 'reading' || exportState.phase === 'building';

  const runExport = useCallback(async () => {
    if (exportBusy) return;
    const list = targets.items || [];
    if (list.length === 0) {
      showNotice('请选择要导出的章节。', 'warning');
      return;
    }
    setError(null);
    setNotice(null);
    cancelExportRef.current = false;
    const total = list.length;
    setExportState({ phase: 'reading', done: 0, total, percent: 0, error: null, result: null });
    const loaded = [];
    for (let i = 0; i < list.length; i += 1) {
      if (cancelExportRef.current) {
        setExportState({ phase: 'idle', done: 0, total: 0, percent: 0, error: null, result: null });
        showNotice('已取消导出，未生成文件。', 'info');
        return;
      }
      try {
        const data = await callBridge(remoteRef.current, sessionRef.current, { op: 'reading.chapter', key: list[i].key });
        loaded.push(data);
        setExportState({
          phase: 'reading', done: i + 1, total, percent: Math.round(((i + 1) / total) * 100), error: null, result: null,
        });
      } catch (err) {
        setExportState({ phase: 'error', done: i, total, percent: Math.round((i / total) * 100), error: err, result: null });
        return;
      }
    }
    if (cancelExportRef.current) {
      setExportState({ phase: 'idle', done: 0, total: 0, percent: 0, error: null, result: null });
      showNotice('已取消导出，未生成文件。', 'info');
      return;
    }
    setExportState({ phase: 'building', done: total, total, percent: 100, error: null, result: null });
    try {
      const bookTitle = (book && book.title) || '';
      const content = buildManuscriptMarkdown({ title: bookTitle, items: loaded, includeBookTitle });
      const label = scopeLabelForTargets(targets);
      const filename = buildExportFilename({ title: bookTitle, scopeLabel: label, now: new Date() });
      const dl = downloadMarkdownFile(filename, content);
      const result = {
        filename, content, bytes: dl.ok ? dl.bytes : null, chapters: total, scopeLabel: label,
        downloaded: Boolean(dl.ok), downloadReason: dl.reason || null,
      };
      setExportState({ phase: 'done', done: total, total, percent: 100, error: null, result });
      showNotice(
        dl.ok ? `导出完成：${filename}（${total} 章）。` : `已生成 Markdown，但下载不可用：${dl.reason || '未知原因'}，可使用“复制全文”。`,
        dl.ok ? 'success' : 'warning',
      );
    } catch (err) {
      setExportState({ phase: 'error', done: total, total, percent: 100, error: err, result: null });
    }
  }, [exportBusy, targets, includeBookTitle, book, showNotice]);

  const retryDownload = useCallback(() => {
    const result = exportState.result;
    if (!result) return;
    const dl = downloadMarkdownFile(result.filename, result.content);
    if (dl.ok) {
      setExportState((prev) => (prev.result ? {
        ...prev,
        result: { ...prev.result, downloaded: true, bytes: dl.bytes, downloadReason: null },
      } : prev));
      showNotice(`已重新触发下载：${result.filename}`, 'success');
    } else {
      setExportState((prev) => (prev.result ? {
        ...prev,
        result: { ...prev.result, downloaded: false, downloadReason: dl.reason || '未知原因' },
      } : prev));
      showNotice(`下载不可用：${dl.reason || '未知原因'}`, 'warning');
    }
  }, [exportState.result, showNotice]);

  const lastItem = items.find((it) => it.key === (book && book.lastKey));
  const readingTarget = lastItem || items[0] || null;

  if (!shell.storyOk) return null;

  return (
    <div data-ik-reading>
      <div className="ik-page-head">
        <div>
          <h2>成书阅读</h2>
          <p>连贯阅读生效稿与待裁决候选，自动保存阅读进度；支持导出 Markdown 与返修定位。</p>
        </div>
        <div className="ik-row">
          <div className="ik-seg ik-reading-nav" role="tablist" aria-label="成书阅读视图" data-ik-reading-nav>
            {VIEWS.map((v) => (
              <button
                key={v.id} type="button" role="tab" className="ik-seg__btn"
                aria-selected={view === v.id} aria-pressed={view === v.id}
                onClick={() => goView(v.id)}
              >{v.label}</button>
            ))}
          </div>
          <button
            type="button" className="ik-btn ik-btn--sm"
            onClick={() => { setError(null); bookQ.reload(); }}
            disabled={bookQ.loading || shell.switching}
          >刷新</button>
        </div>
      </div>

      {error ? <ErrorBanner error={error} title="成书阅读操作失败" onRetry={() => setError(null)} retryLabel="关闭" /> : null}
      {notice ? (
        <Banner
          tone={notice.tone || 'info'}
          title={notice.tone === 'warning' ? '提示' : notice.tone === 'success' ? '已完成' : '提示'}
          actions={notice.dialog ? <button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openConversation()}>切回对话</button> : null}
        >{notice.text}</Banner>
      ) : null}
      {book && book.state && book.state.corrupt ? (
        <Banner tone="warning" title="阅读进度文件损坏">
          已按初始进度显示；继续阅读、标记或修改设置后会重建状态文件。{book.state.error ? `（${book.state.error}）` : ''}
        </Banner>
      ) : null}

      {!book && bookQ.loading ? <Loading label="正在读取成书数据…" /> : null}
      {!book && bookQ.error ? <ErrorBanner error={bookQ.error} title="读取成书数据失败" onRetry={bookQ.reload} /> : null}

      {book && view === 'reader' ? (
        <ReadingReader
          remote={remote}
          sessionId={sessionId}
          items={items}
          currentKey={currentKey}
          onChangeKey={onChangeKey}
          prefs={effectivePrefs}
          onPrefsChange={changePrefs}
          onProgressSaved={updateItemProgress}
          onMarkCurrent={markCurrent}
          onJumpSource={jumpSource}
          onRevise={revise}
          onExportCurrent={(item) => { if (item) openExport('current', item.key); }}
        />
      ) : null}

      {book && view === 'completed' ? (
        <div className="ik-reading-library" data-ik-reading-library>
          <div className="ik-metrics ik-metrics--flat ik-grid--4">
            <Stat label="已完成章节" value={counts.effective} hint="chapters/ 生效稿" small />
            <Stat label="待裁决候选" value={counts.pending} hint="待作者裁决的候选稿" tone={counts.pending > 0 ? 'warn' : undefined} small />
            <Stat label="已读完" value={`${summary.finishedEffective} / ${summary.effective}`} hint="已读完生效稿" tone={summary.effective > 0 && summary.finishedEffective === summary.effective ? 'good' : undefined} small />
            <Stat label="阅读中" value={summary.readingCount} hint="进行中的阅读项" small />
          </div>

          <Card
            headless
            className="ik-reading-library__toolbar-card"
          >
            <div className="ik-reading-library__toolbar">
              <div className="ik-row ik-reading-library__filters">
                <input
                  type="search" className="ik-input ik-input--sm ik-reading-library__search"
                  aria-label="搜索章节" placeholder="搜索章节号、标题或候选编号"
                  value={query} onChange={(e) => setQuery(e.target.value)}
                />
                <div className="ik-seg" role="group" aria-label="章节状态筛选">
                  {[['all', '全部'], ['effective', '已完成'], ['pending', '待裁决']].map(([id, label]) => (
                    <button
                      key={id} type="button" className="ik-seg__btn" aria-pressed={statusFilter === id}
                      onClick={() => setStatusFilter(id)}
                    >{label}</button>
                  ))}
                </div>
              </div>
              <div className="ik-row">
                {readingTarget ? (
                  <button type="button" className="ik-btn ik-btn--sm ik-btn--soft" onClick={() => openReader(readingTarget.key)}>
                    {lastItem ? '继续上次阅读' : '开始阅读'}
                  </button>
                ) : null}
                <span className="ik-small ik-muted">共 {items.length} 篇</span>
              </div>
            </div>
          </Card>

          {items.length === 0 ? (
            <Empty title="还没有可管理的章节">完成章节提交后生效稿会出现在这里；待作者裁决的候选稿会列在「待裁决候选稿」。</Empty>
          ) : (effectiveRows.length === 0 && pendingRows.length === 0) ? (
            <Empty title="没有匹配的章节">调整搜索关键字或状态筛选后再试。</Empty>
          ) : null}

          {items.length > 0 && statusFilter !== 'pending' ? (
            <section className="ik-reading-section" data-ik-reading-effective>
              <div className="ik-row ik-row--between ik-reading-section__head">
                <h3 className="ik-reading-section__title">已完成（生效稿）<span className="ik-small ik-muted"> · {effectiveRows.length} 章</span></h3>
                <div className="ik-row ik-reading-batch">
                  <label className="ik-reading-check-label">
                    <input
                      type="checkbox" aria-label="全选已完成章节"
                      checked={effectiveRows.length > 0 && effectiveRows.every((it) => selectedEffective.includes(it.key))}
                      disabled={effectiveRows.length === 0}
                      onChange={() => toggleAll('effective', effectiveRows)}
                    /> 全选
                  </label>
                  <span className="ik-small ik-muted">已选 {selectedEffective.length} 项</span>
                  <button type="button" className="ik-btn ik-btn--sm ik-btn--soft" disabled={selectedEffective.length === 0 || Boolean(busy)} onClick={() => openExport('selected-effective')}>导出所选</button>
                  <button type="button" className="ik-btn ik-btn--sm" disabled={selectedEffective.length === 0 || Boolean(busy)} onClick={() => markKeys('effective', selectedEffective, true)}>标记已读</button>
                  <button type="button" className="ik-btn ik-btn--sm" disabled={selectedEffective.length === 0 || Boolean(busy)} onClick={() => markKeys('effective', selectedEffective, false)}>标记未读</button>
                  <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" disabled={selectedEffective.length === 0 || Boolean(busy)} onClick={() => setSelectedEffective([])}>清除选择</button>
                </div>
              </div>
              {effectiveRows.length === 0 ? <span className="ik-small ik-muted">没有匹配的已完成章节。</span> : (
                <div className="ik-table-wrap">
                  <table className="ik-table ik-table--compact ik-reading-table">
                    <thead>
                      <tr>
                        <th className="ik-reading-col-check"><span className="ik-sr-only">选择</span></th>
                        <th>章节</th><th>完成状态</th><th>阅读进度</th><th>最后阅读时间</th><th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {effectiveRows.map((it) => (
                        <tr key={it.key} data-ik-reading-row={it.key}>
                          <td>
                            <input
                              type="checkbox" aria-label={`选择第${it.chapter}章 ${it.title}`}
                              checked={selectedEffective.includes(it.key)}
                              onChange={() => toggleSelected('effective', it.key)}
                            />
                          </td>
                          <td>
                            <button type="button" className="ik-reading-title-btn" onClick={() => openReader(it.key)}>
                              第 {it.chapter} 章 {it.title}
                            </button>
                            <div className="ik-xs ik-muted ik-mono ik-break">{it.relativePath}</div>
                          </td>
                          <td>
                            <div className="ik-row ik-reading-pills">
                              <span className="ik-pill ik-pill--good">已完成</span>
                              {it.hasPendingCandidate ? <span className="ik-pill ik-pill--warning">有待裁决修订</span> : null}
                            </div>
                          </td>
                          <td><ProgressCell item={it} /></td>
                          <td className="ik-nowrap">{timeText(it.lastReadAt)}</td>
                          <td>
                            <div className="ik-row ik-reading-actions">
                              <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => openReader(it.key)}>阅读</button>
                              <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => jumpSource(it)}>查看源文件</button>
                              <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => revise(it)}>修订</button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          ) : null}

          {items.length > 0 && statusFilter !== 'effective' ? (
            <section className="ik-reading-section" data-ik-reading-pending>
              <div className="ik-row ik-row--between ik-reading-section__head">
                <h3 className="ik-reading-section__title">待裁决候选稿<span className="ik-small ik-muted"> · {pendingRows.length} 篇</span></h3>
                <div className="ik-row ik-reading-batch">
                  <label className="ik-reading-check-label">
                    <input
                      type="checkbox" aria-label="全选待裁决候选稿"
                      checked={pendingRows.length > 0 && pendingRows.every((it) => selectedPending.includes(it.key))}
                      disabled={pendingRows.length === 0}
                      onChange={() => toggleAll('candidate', pendingRows)}
                    /> 全选
                  </label>
                  <span className="ik-small ik-muted">已选 {selectedPending.length} 项</span>
                  <button type="button" className="ik-btn ik-btn--sm ik-btn--soft" disabled={selectedPending.length === 0 || Boolean(busy)} onClick={() => openExport('selected-pending')}>导出所选</button>
                  <button type="button" className="ik-btn ik-btn--sm" disabled={selectedPending.length === 0 || Boolean(busy)} onClick={() => markKeys('candidate', selectedPending, true)}>标记已读</button>
                  <button type="button" className="ik-btn ik-btn--sm" disabled={selectedPending.length === 0 || Boolean(busy)} onClick={() => markKeys('candidate', selectedPending, false)}>标记未读</button>
                  <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" disabled={selectedPending.length === 0 || Boolean(busy)} onClick={() => setSelectedPending([])}>清除选择</button>
                </div>
              </div>
              {pendingRows.length === 0 ? <span className="ik-small ik-muted">没有匹配的待裁决候选稿。</span> : (
                <div className="ik-table-wrap">
                  <table className="ik-table ik-table--compact ik-reading-table">
                    <thead>
                      <tr>
                        <th className="ik-reading-col-check"><span className="ik-sr-only">选择</span></th>
                        <th>章节 / 候选</th><th>状态</th><th>阅读进度</th><th>最后阅读时间</th><th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pendingRows.map((it) => (
                        <tr key={it.key} data-ik-reading-row={it.key}>
                          <td>
                            <input
                              type="checkbox" aria-label={`选择候选稿 第${it.chapter}章 ${it.title}`}
                              checked={selectedPending.includes(it.key)}
                              onChange={() => toggleSelected('candidate', it.key)}
                            />
                          </td>
                          <td>
                            <button type="button" className="ik-reading-title-btn" onClick={() => openReader(it.key)}>
                              第 {it.chapter} 章 {it.title}
                            </button>
                            <div className="ik-xs ik-muted ik-mono ik-break">
                              {it.relativePath}
                              {it.candidateId ? ` · ${it.candidateId.slice(0, 8)}` : ''}
                            </div>
                          </td>
                          <td>
                            <div className="ik-row ik-reading-pills">
                              <span className="ik-pill ik-pill--warning">待裁决</span>
                              <span className="ik-pill">{it.mode === 'revision' ? '修订' : '续写'}</span>
                              {it.verdict ? <span className="ik-pill">{it.verdict}</span> : null}
                            </div>
                          </td>
                          <td><ProgressCell item={it} /></td>
                          <td className="ik-nowrap">{timeText(it.lastReadAt)}</td>
                          <td>
                            <div className="ik-row ik-reading-actions">
                              <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => openReader(it.key)}>阅读</button>
                              <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => jumpSource(it)}>查看候选文件</button>
                              <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => revise(it)}>修订</button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          ) : null}
        </div>
      ) : null}

      {book && view === 'export' ? (
        <div className="ik-reading-export" data-ik-reading-export>
          <Card title="导出 Markdown" subtitle="正文原样保留，仅输出所选章节；整本只包含已完成生效稿，不含候选稿。">
            {exportOptions.length === 0 ? (
              <Empty title="暂无可导出的内容">请先完成章节，或在「已完成章节」中勾选要导出的条目。</Empty>
            ) : (
              <div className="ik-col ik-reading-export__form">
                <div className="ik-col ik-reading-export__scopes" role="radiogroup" aria-label="导出范围">
                  {exportOptions.map((opt) => (
                    <label key={opt.value} className="ik-reading-radio">
                      <input
                        type="radio" name="ik-reading-export-scope" value={opt.value}
                        checked={activeScope === opt.value}
                        onChange={() => { setExportScope(opt.value); nav.patchParams({ view: 'export', scope: opt.value }); }}
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                </div>
                <label className="ik-reading-check-label">
                  <input
                    type="checkbox" aria-label="包含书名标题"
                    checked={includeBookTitle} onChange={(e) => setIncludeBookTitle(e.target.checked)}
                  /> 包含书名标题
                </label>
                <div className="ik-reading-export__summary">
                  <div className="ik-small ik-muted">将导出 {targets.items.length} 篇 · 格式 Markdown（.md）</div>
                  {targets.items.length > 0 ? (
                    <ul className="ik-reading-export__list">
                      {targets.items.slice(0, 12).map((it) => (
                        <li key={it.key}>
                          第 {it.chapter} 章 {it.title}
                          <span className="ik-small ik-muted">{it.kind === 'effective' ? ' · 已完成' : ' · 待裁决候选'}</span>
                        </li>
                      ))}
                      {targets.items.length > 12 ? <li className="ik-small ik-muted">…另 {targets.items.length - 12} 篇</li> : null}
                    </ul>
                  ) : null}
                </div>
                <div className="ik-row">
                  <button
                    type="button" className="ik-btn ik-btn--primary"
                    onClick={runExport} disabled={exportBusy || targets.items.length === 0}
                  >{exportBusy ? '导出中…' : '导出并下载 .md'}</button>
                  {exportBusy ? <button type="button" className="ik-btn ik-btn--sm" onClick={() => { cancelExportRef.current = true; }}>取消导出</button> : null}
                </div>

                {exportBusy ? (
                  <div className="ik-reading-export__progress" role="status" data-ik-reading-export-status>
                    <div className="ik-progress">
                      <span className="ik-progress__fill" style={{ width: `${exportState.percent}%` }} />
                    </div>
                    <div className="ik-row ik-row--between">
                      <span className="ik-small">
                        {exportState.phase === 'reading'
                          ? `正在读取第 ${exportState.done} / ${exportState.total} 章…`
                          : '正在生成 Markdown…'}
                      </span>
                      <span className="ik-small ik-muted">{exportState.percent}%</span>
                    </div>
                  </div>
                ) : null}

                {exportState.phase === 'error' && exportState.error ? (
                  <ErrorBanner error={exportState.error} title="导出失败" onRetry={runExport} />
                ) : null}

                {exportState.phase === 'done' && exportState.result ? (
                  <div className="ik-reading-export__result" data-ik-reading-export-result>
                    <div className="ik-reading-export__result-title">导出完成</div>
                    <div className="ik-small">
                      文件：<span className="ik-mono ik-break">{exportState.result.filename}</span>
                      {' · '}{exportState.result.chapters} 章
                      {exportState.result.bytes != null ? ` · ${formatBytes(exportState.result.bytes)}` : ''}
                    </div>
                    {!exportState.result.downloaded ? (
                      <Banner tone="warning" title="自动下载不可用">
                        {exportState.result.downloadReason || '当前宿主未允许自动下载'}；可点击“复制全文”手动保存 .md 文件。
                      </Banner>
                    ) : null}
                    <div className="ik-row">
                      <button type="button" className="ik-btn ik-btn--sm ik-btn--soft" onClick={retryDownload}>重新下载 .md</button>
                      <CopyButton text={exportState.result.content} label="复制全文" title="复制导出的 Markdown 全文" />
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </Card>
        </div>
      ) : null}
    </div>
  );
}

export default ReadingPage;
