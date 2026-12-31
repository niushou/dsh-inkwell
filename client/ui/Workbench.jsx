import { Fragment, useCallback, useRef, useSyncExternalStore } from 'react';
import { nav, appActions, WORKBENCH_TABS } from '../logic/nav.js';
import { useBridgeQuery, ErrorBanner, Banner, Pill, CopyButton, Empty, Spinner, Loading, cls } from './Common.jsx';
import { InkIcon } from './Chrome.jsx';
import { roleLabel } from '../logic/state.js';
import { OverviewPage } from './OverviewPage.jsx';
import { PipelinePage } from './PipelinePage.jsx';
import { ReadingPage } from './ReadingPage.jsx';
import { StructurePage } from './StructurePage.jsx';
import { LedgerMemoryPage } from './LedgerMemoryPage.jsx';
import { RolesPage } from './RolesPage.jsx';
import { ConversationTab } from './ConversationTab.jsx';

function NonStoryNotice({ root, sessionId }) {
  const command = '/inkwell-init --title "我的小说"';
  return (
    <div className="ik-card" data-ik-non-story>
      <div className="ik-card__body">
        <div className="ik-row ik-row--top" style={{ gap: 12 }}>
          <span className="ik-mark" aria-hidden="true"><InkIcon size={17} /></span>
          <div className="ik-col ik-col--tight" style={{ flex: '1 1 320px' }}>
            <h3 className="ik-card__title">当前目录还不是墨井故事项目</h3>
            <p className="ik-card__sub">初始化后会创建 story.md 与 墨井/ 配置；完成前不会写入任何文件。</p>
            <div className="ik-row" style={{ marginTop: 4 }}>
              <button type="button" className="ik-btn ik-btn--primary ik-btn--sm" onClick={() => appActions.insertPrompt(sessionId, command)} title="把初始化指令填入当前会话输入框，不会自动发送">填入初始化指令</button>
              <CopyButton text={command} label="复制指令" />
              <button type="button" className="ik-btn ik-btn--sm" onClick={() => nav.setTab('overview')}>先看体检</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function SessionEmpty({ rows, phase }) {
  const loading = phase === 'loading' || phase === 'idle';
  return (
    <div className="ik-main">
      <div className="ik-page">
        <Empty tall title="先打开或选择一个会话">
          <p style={{ margin: '0 auto' }}>打开会话后即可进入工作台，也可以从下面选择。</p>
          {rows.length > 0 ? (
            <div className="ik-session-list">
              {rows.slice(0, 8).map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className="ik-session-row"
                  onClick={() => {
                    appActions.openSession(r.id);
                    appActions.openPanel('overview');
                  }}
                >
                  <span className="ik-session-row__title">{r.displayTitle || r.title || r.id}</span>
                  <span className="ik-session-row__meta">{r.running ? '运行中' : (r.origin === 'subagent' ? '子代理' : '会话')}</span>
                </button>
              ))}
            </div>
          ) : null}
          {loading ? <div style={{ marginTop: 8 }}><Spinner label="正在读取会话列表…" /></div> : null}
        </Empty>
      </div>
    </div>
  );
}

export function Workbench({ remote, useSessions }) {
  const navState = useSyncExternalStore(nav.subscribe, nav.getSnapshot, nav.getSnapshot);
  const sessions = typeof useSessions === 'function' ? useSessions((s) => s) : null;
  const rows = sessions && sessions.byId && typeof sessions.byId === 'object' ? Object.values(sessions.byId).filter(Boolean) : [];
  const visibleRows = rows.filter((r) => r.origin !== 'subagent').sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  const mainRow = rows.find((r) => r.retainedBy && (Number(r.retainedBy.mainView) || 0) > 0) || null;
  const choice = navState.sessionChoice && rows.some((r) => r.id === navState.sessionChoice) ? navState.sessionChoice : null;
  // 工作台是 main 面板时，mainView 保留的会话可能是一个空白占位会话。默认优先“非空白、最近更新”的会话，
  // 这样刚在对话里用过的工作台会话（以及它的角色 preset）就是工作台默认目标。
  const nonBlankRows = visibleRows.filter((r) => r.blank !== true);
  const fallbackRow = (mainRow && mainRow.blank !== true ? mainRow : null) || nonBlankRows[0] || mainRow || visibleRows[0] || null;
  const sessionId = choice || (fallbackRow && fallbackRow.id) || null;
  const row = rows.find((r) => r.id === sessionId) || null;

  const contextQ = useBridgeQuery(remote, sessionId, { op: 'context' }, { enabled: Boolean(sessionId) });
  const overviewQ = useBridgeQuery(remote, sessionId, { op: 'overview' }, { enabled: Boolean(sessionId) });
  const refreshShell = useCallback(() => {
    contextQ.reload();
    overviewQ.reload();
  }, [contextQ.reload, overviewQ.reload]);

  // 刷新期间保留同一会话的最近上下文，避免卸载页面丢失流水线草稿与结果；会话切换时立即清空缓存。
  const cacheRef = useRef(null);
  if (!cacheRef.current || cacheRef.current.sessionId !== sessionId) {
    cacheRef.current = { sessionId, ctx: null, overview: null };
  }
  const freshCtx = contextQ.data;
  const freshOverview = overviewQ.data;
  const rootMismatch = Boolean(freshCtx && freshOverview && freshCtx.projectRoot && freshOverview.projectRoot && freshCtx.projectRoot !== freshOverview.projectRoot);
  if (freshCtx && !rootMismatch) cacheRef.current.ctx = freshCtx;
  if (freshOverview && !rootMismatch) cacheRef.current.overview = freshOverview;
  const ctx = freshCtx || cacheRef.current.ctx;
  const overview = freshOverview || cacheRef.current.overview;
  const switching = Boolean(sessionId) && (contextQ.loading || overviewQ.loading || rootMismatch || !freshCtx);
  const storyOk = Boolean(ctx && ctx.storyOk && !rootMismatch);
  const tab = navState.tab;
  const configBroken = Boolean(ctx && !ctx.config);
  const ledgerCorrupt = Boolean(ctx && ctx.ledger && ctx.ledger.corrupt);

  const tabs = WORKBENCH_TABS.map((t) => {
    let count = 0;
    if (t.id === 'pipeline' && overview) count = Array.isArray(overview.candidates) ? overview.candidates.length : 0;
    if (t.id === 'ledger' && ctx) count = Number(ctx.pendingProposals) || 0;
    return { ...t, count };
  });

  const shell = { ...ctx, storyOk, switching };

  return (
    <div className="ik-root" data-ik-workbench>
      <header className="ik-top">
        <div className="ik-brand">
          <span className="ik-mark" aria-hidden="true"><InkIcon size={17} /></span>
          <div className="ik-brand-text">
            <h1>墨井工作台</h1>
            <p className="ik-brand-sub" title={ctx && ctx.projectRoot ? `项目目录：${ctx.projectRoot}` : undefined}>
              {sessionId
                ? `${ctx ? (storyOk ? (overview && overview.title ? `《${overview.title}》` : '墨井项目') : '未初始化的项目') : '正在读取会话…'}${row && (row.displayTitle || row.title) ? ` · ${row.displayTitle || row.title}` : ''}`
                : '先打开或选择一个会话'}
            </p>
          </div>
        </div>
        <div className="ik-top-meta">
          {visibleRows.length > 1 ? (
            <select
              className="ik-select ik-input--sm"
              value={sessionId || ''}
              aria-label="选择工作台会话"
              title="切换工作台使用的会话"
              onChange={(e) => nav.chooseSession(e.target.value || null)}
              style={{ maxWidth: 190 }}
            >
              {visibleRows.map((r) => {
                const preset = r.agentPreset || r.preset || '';
                const title = r.displayTitle || r.title || r.id;
                const suffix = preset ? ` · ${roleLabel(preset)}` : (r.origin === 'subagent' ? ' · 子代理' : '');
                return <option key={r.id} value={r.id}>{title + suffix}</option>;
              })}
            </select>
          ) : null}
          {ctx && ctx.ledger && ledgerCorrupt ? <Pill tone="danger" title={ctx.ledger.error || ''}>账本损坏</Pill> : null}
          {ctx && ctx.config && !(ctx.ledger && ledgerCorrupt) ? (
            <span className="ik-top__fact" title="当前配置方案与账本版本">
              <span>{ctx.config.profileLabel || ctx.config.profile || '配置'}</span>
              {ctx.ledger ? <span>版本 {ctx.ledger.revision ?? '—'}</span> : null}
            </span>
          ) : null}
          <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={refreshShell} disabled={!sessionId || contextQ.loading} title="重新读取项目状态">
            {contextQ.loading ? '刷新中…' : '刷新'}
          </button>
          {sessionId ? (
            <button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openAssistant(sessionId)} title="打开右侧墨井创作助手">
              <InkIcon size={14} /> 助手
            </button>
          ) : null}
        </div>
      </header>

      {!sessionId ? (
        <SessionEmpty rows={visibleRows} phase={sessions && sessions.phase} />
      ) : (contextQ.error && !ctx) ? (
        <div className="ik-main">
          <div className="ik-page">
            <ErrorBanner error={contextQ.error} title="无法读取该会话的墨井上下文" onRetry={contextQ.reload} />
            <p className="ik-small ik-muted" style={{ margin: 0 }}>确认会话已绑定项目目录；宿主刚重启时可重开会话。</p>
          </div>
        </div>
      ) : !ctx ? (
        <div className="ik-main"><Loading label="正在读取会话的墨井上下文…" /></div>
      ) : (
        <>
          <nav className="ik-tabs" role="tablist" aria-label="墨井工作台页面">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                className="ik-tab"
                onClick={() => nav.setTab(t.id)}
              >
                {t.label}
                {t.count > 0 ? <span className="ik-tab-count">{t.count}</span> : null}
              </button>
            ))}
          </nav>

          <div className="ik-main">
            <div className="ik-page" key={sessionId}>
              {switching ? <Banner tone="info" title="正在切换项目…">状态未就绪期间写入操作已停用。</Banner> : null}
              {ctx.configError && !ctx.config ? (
                <Banner tone="danger" title="墨井配置无法加载，写入操作已停用">
                  {ctx.configError}
                </Banner>
              ) : null}
              {ctx.configParseError && ctx.config ? (
                <Banner
                  tone="warning"
                  title="配置文件格式有误，暂按默认配置运行"
                  actions={<button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openSettings()}>打开设置</button>}
                >
                  {ctx.configParseError}
                </Banner>
              ) : null}
              {ctx.ledger && ctx.ledger.corrupt ? (
                <Banner tone="danger" title="账本损坏，放行与提交已停用" actions={<button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openSettings()}>打开设置</button>}>
                  {ctx.ledger.error || '请先备份并修复账本状态文件。'}
                </Banner>
              ) : null}
              {ctx.acksCorrupt ? (
                <Banner tone="warning" title="放行凭据库损坏，放行与提交已停用">
                  {ctx.acksError || '请先备份并修复凭据库。'}
                </Banner>
              ) : null}
              {overview && overview.externalChangeHint ? (
                <Banner tone="warning" title="检测到项目文件可能在外部被修改">账本派生镜像落后于状态文件，可点击刷新重新核对后再提交。</Banner>
              ) : null}
              {overviewQ.error ? (
                <Banner tone="warning" title="概览读取失败">
                  {overviewQ.error && overviewQ.error.message ? `${overviewQ.error.code || 'ERROR'}：${overviewQ.error.message}` : '部分摘要暂不可用，其它页面仍可读取。'}
                </Banner>
              ) : null}
              {ctx.pendingProposals > 0 ? (
                <Banner
                  tone="info"
                  title={`有 ${ctx.pendingProposals} 条记忆提案待你裁决`}
                  actions={<button type="button" className="ik-btn ik-btn--sm" onClick={() => nav.setTab('ledger', { ledger: 'memory' })}>去处理</button>}
                />
              ) : null}

              <Fragment key={sessionId}>
                {!storyOk && tab !== 'overview' ? <NonStoryNotice root={ctx.projectRoot} sessionId={sessionId} /> : null}

                {tab === 'overview' ? (
                  <OverviewPage remote={remote} sessionId={sessionId} shell={shell} overview={overview} refreshShell={refreshShell} />
                ) : null}
                {tab === 'pipeline' ? (
                  <PipelinePage remote={remote} sessionId={sessionId} shell={shell} overview={overview} refreshShell={refreshShell} params={navState.params} />
                ) : null}
                {tab === 'reading' ? (
                  <ReadingPage remote={remote} sessionId={sessionId} shell={shell} overview={overview} refreshShell={refreshShell} params={navState.params} />
                ) : null}
                {tab === 'structure' ? (
                  <StructurePage remote={remote} sessionId={sessionId} shell={shell} refreshShell={refreshShell} params={navState.params} />
                ) : null}
                {tab === 'ledger' ? (
                  <LedgerMemoryPage remote={remote} sessionId={sessionId} shell={shell} overview={overview} refreshShell={refreshShell} params={navState.params} />
                ) : null}
                {tab === 'roles' ? (
                  <RolesPage remote={remote} sessionId={sessionId} shell={shell} refreshShell={refreshShell} useSessions={useSessions} />
                ) : null}
                {tab === 'conversation' ? (
                  <ConversationTab sessionId={sessionId} shell={shell} />
                ) : null}
              </Fragment>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export default Workbench;
