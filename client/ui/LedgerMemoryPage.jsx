import { useEffect, useState } from 'react';
import { callBridge, BridgeError } from '../logic/bridge.js';
import {
  useBridgeQuery, useRun, Card, Stat, Banner, ErrorBanner, Empty, Pre, Details, KV, Pill, Spinner, Loading, cls,
} from './Common.jsx';
import { formatTime } from '../logic/paths.js';
import { proposalStatusInfo, parseChapter, nextChapterNumber } from '../logic/state.js';

const SECTIONS = [
  { id: 'ledger', label: '账本' },
  { id: 'clues', label: '伏笔与时间线' },
  { id: 'audit', label: '审计' },
  { id: 'memory', label: '记忆与提案' },
];
const SECTION_IDS = SECTIONS.map((s) => s.id);

function TitleCount({ value }) {
  return value > 0 ? <span className="ik-count">{value}</span> : null;
}

const ENTRY_STATUS = { active: '生效', resolved: '已回收', open: '未回收', pending: '待处理', closed: '已关闭' };

function describeEntry(x) {
  if (x === null || x === undefined) return '';
  if (typeof x !== 'object') return String(x);
  const parts = [];
  for (const k of ['id', 'summary', 'text', 'name', 'label', 'event', 'note']) {
    if (x[k] !== undefined && x[k] !== null && String(x[k]) !== '') parts.push(String(x[k]));
  }
  if (parts.length === 0) return JSON.stringify(x);
  const status = x.status ? `（${ENTRY_STATUS[String(x.status)] || String(x.status)}）` : '';
  return `${parts.join(' · ')}${status}`;
}

function EntryList({ items, emptyText, render }) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return <div className="ik-empty-line">{emptyText || '暂无数据'}</div>;
  return (
    <ul className="ik-plain-list">
      {list.map((x, i) => <li key={i} className="ik-break">{render ? render(x) : describeEntry(x)}</li>)}
    </ul>
  );
}

function ClueBlock({ title, count, items, emptyText }) {
  const n = Array.isArray(items) ? items.length : 0;
  return (
    <section className="ik-clue-block">
      <h4 className="ik-section-label">{title}<TitleCount value={n} /></h4>
      <EntryList items={items} emptyText={emptyText} />
    </section>
  );
}

function scopeText(scope) {
  if (scope && typeof scope === 'object') return `${scope.level || '?'}${scope.value !== undefined ? `: ${scope.value}` : ''}`;
  return scope === null || scope === undefined ? '—' : String(scope);
}

function auditHead(e) {
  if (!e || typeof e !== 'object') return '';
  const parts = [];
  if (e.verdict) parts.push(`判定 ${e.verdict}`);
  if (e.decision) parts.push(`决定 ${e.decision}`);
  if (e.accept !== undefined) parts.push(e.accept ? '接受' : '不接受');
  if (e.by) parts.push(e.by === 'author' ? '作者' : (e.by === 'model' ? '模型' : e.by));
  if (e.roleId) parts.push(e.roleId);
  if (e.chapter !== undefined && e.chapter !== null) parts.push(`第 ${e.chapter} 章`);
  if (e.tool || e.toolName) parts.push(String(e.tool || e.toolName));
  if (e.ruleId) parts.push(String(e.ruleId));
  return parts.join(' · ');
}

function AuditList({ entries }) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return <Empty title="暂无审计记录" />;
  return (
    <div className="ik-list">
      {list.slice().reverse().map((e, i) => (
        <div className="ik-item" key={i}>
          <div className="ik-item__head">
            <span className="ik-item__title ik-break">{auditHead(e) || '—'}</span>
            <span className="ik-spacer" />
            <span className="ik-xs ik-dim ik-nowrap">{formatTime(e && (e.at || e.ts || e.timestamp))}</span>
          </div>
          <div className="ik-item__meta">
            <span>{String((e && (e.kind || e.type)) || '记录')}</span>
            {e && Array.isArray(e.findings) && e.findings.length > 0 ? <span>发现 {e.findings.length} 条</span> : null}
          </div>
          {e && (e.issue || e.reason || e.summary) ? <div className="ik-item__body">{(e.issue || e.reason || e.summary)}</div> : null}
          <details className="ik-details">
            <summary>原始记录</summary>
            <div className="ik-details__body"><Pre>{JSON.stringify(e, null, 2)}</Pre></div>
          </details>
        </div>
      ))}
    </div>
  );
}

function PreferenceVaultCard({ remote, sessionId }) {
  const vaultQ = useBridgeQuery(remote, sessionId, { op: 'vault.list' });
  const act = useRun();
  const [id, setId] = useState('');
  const [title, setTitle] = useState('');
  const [scope, setScope] = useState('user');
  const [body, setBody] = useState('');
  const [query, setQuery] = useState('');
  const [why, setWhy] = useState(null);
  const [reflectRes, setReflectRes] = useState(null);
  const notes = vaultQ.data && Array.isArray(vaultQ.data.notes) ? vaultQ.data.notes : [];
  const active = notes.filter((n) => n.status === 'active');

  const save = async () => {
    if (!id.trim() || !body.trim()) { act.setError(new Error('主题名与正文必填')); return; }
    const data = await act.run('vault.write', () => callBridge(remote, sessionId, {
      op: 'vault.write', id: id.trim(), title: title.trim() || id.trim(), scope, body: body.trim(),
    }));
    if (data) { setBody(''); setTitle(''); vaultQ.reload(); }
  };
  const withdraw = async (noteId) => {
    const data = await act.run(`vault.withdraw:${noteId}`, () => callBridge(remote, sessionId, {
      op: 'vault.withdraw', id: noteId, reason: '作者在界面撤回',
    }));
    if (data) vaultQ.reload();
  };
  const search = async () => {
    const data = await act.run('vault.search', () => callBridge(remote, sessionId, { op: 'vault.search', query: query.trim() }));
    if (data) setWhy(data.hits || []);
  };

  return (
    <Card title={<>用户偏好 Vault <span className="ik-title-note">{active.length} 条生效</span></>} actions={<button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={vaultQ.reload} disabled={vaultQ.loading}>刷新</button>}>
      <div className="ik-list">
        {active.length === 0 ? <Empty title="暂无生效偏好">作者可在下方写入跨书或书级偏好；撤回后不再进入任务包与检索。</Empty> : active.map((n) => (
          <div className="ik-item" key={n.id}>
            <div className="ik-item__head">
              <span className="ik-item__title">[[{n.id}]] {n.title}</span>
              <Pill tone={n.scope === 'user' ? 'info' : 'neutral'}>{n.scope === 'user' ? '跨书' : '本书'}</Pill>
              <span className="ik-spacer" />
              <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" disabled={Boolean(act.busyKey)} onClick={() => withdraw(n.id)}>撤回</button>
            </div>
            <div className="ik-item__body ik-break">{n.excerpt}</div>
          </div>
        ))}
      </div>
      <div className="ik-form-grid" style={{ marginTop: 12 }}>
        <div className="ik-field"><label className="ik-field__label" htmlFor="ik-vault-id">主题名</label><input id="ik-vault-id" className="ik-input" value={id} onChange={(e) => setId(e.target.value)} placeholder="例如：偏好冷色调描写" /></div>
        <div className="ik-field"><label className="ik-field__label" htmlFor="ik-vault-scope">作用域</label><select id="ik-vault-scope" className="ik-input" value={scope} onChange={(e) => setScope(e.target.value)}><option value="user">跨书</option><option value="book">本书</option></select></div>
        <div className="ik-field"><label className="ik-field__label" htmlFor="ik-vault-title">标题（可选）</label><input id="ik-vault-title" className="ik-input" value={title} onChange={(e) => setTitle(e.target.value)} /></div>
      </div>
      <textarea className="ik-textarea" rows={2} value={body} onChange={(e) => setBody(e.target.value)} placeholder="偏好正文；支持 [[其它主题]] 链接" />
      <div className="ik-row">
        <button type="button" className="ik-btn ik-btn--sm ik-btn--primary" disabled={Boolean(act.busyKey)} onClick={save}>{act.busyKey === 'vault.write' ? <Spinner label="保存中…" /> : '保存偏好'}</button>
        <input className="ik-input" style={{ maxWidth: 260 }} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="检索偏好并查看命中原因" />
        <button type="button" className="ik-btn ik-btn--sm" disabled={Boolean(act.busyKey)} onClick={search}>检索</button>
      </div>
      {Array.isArray(why) && why.length > 0 ? (
        <Details summary={`命中原因（${why.length}）`} open>
          <div className="ik-list">{why.map((h) => (
            <div className="ik-item" key={h.note.id}>
              <div className="ik-item__head"><span className="ik-item__title">[[{h.note.id}]]</span><span className="ik-small ik-muted">score {h.score}</span></div>
              <div className="ik-item__meta">命中词：{(h.why.matched || []).join('、') || '索引'} · 标签加权 {h.why.tagBoost} · 显式用户 {h.why.explicitBoost}</div>
            </div>
          ))}</div>
        </Details>
      ) : null}
      <div className="ik-row" style={{ marginTop: 10 }}>
        {['reflect', 'ruminate', 'meditate'].map((op) => (
          <button key={op} type="button" className="ik-btn ik-btn--sm ik-btn--ghost" disabled={Boolean(act.busyKey)} onClick={async () => {
            const data = await act.run(`vault.${op}`, () => callBridge(remote, sessionId, { op: `vault.${op}` }));
            if (data) setReflectRes({ op, ...data });
          }}>{{ reflect: '反思分流', ruminate: '反刍原话', meditate: '偏好库体检' }[op]}</button>
        ))}
      </div>
      {reflectRes ? (
        <Banner tone="info" title={`${reflectRes.op} 只产提案，不自动改写偏好或全局技能`}>
          {reflectRes.proposalIds ? `生成 ${reflectRes.proposalIds.length} 条待批准提案（${reflectRes.file}）` : `审计发现 ${reflectRes.findings.length} 项${reflectRes.earlyExit ? '（可执行项不足 3，已早退）' : ''}（${reflectRes.file}）`}
        </Banner>
      ) : null}
      {act.error ? <ErrorBanner error={act.error} /> : null}
    </Card>
  );
}

export function LedgerMemoryPage({ remote, sessionId, shell, overview, refreshShell, params }) {
  const initialSection = params && SECTION_IDS.includes(params.ledger) ? params.ledger : 'ledger';
  const [section, setSection] = useState(initialSection);
  const [queryInput, setQueryInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [cluesChapterInput, setCluesChapterInput] = useState(params && params.chapter ? String(params.chapter) : '');
  const [cluesTouched, setCluesTouched] = useState(Boolean(params && params.chapter));
  const [cluesApplied, setCluesApplied] = useState(null);
  const [decidingId, setDecidingId] = useState(null);
  const [decisionKind, setDecisionKind] = useState('approve');
  const [decisionReason, setDecisionReason] = useState('');
  const [decisionRes, setDecisionRes] = useState(null);

  const ledgerQ = useBridgeQuery(remote, sessionId, { op: 'ledger' });
  const proposalsQ = useBridgeQuery(remote, sessionId, { op: 'memory.proposals' });
  const auditQ = useBridgeQuery(remote, sessionId, { op: 'audit.recent', limit: 60 }, { enabled: section === 'audit' });
  const memoryQ = useBridgeQuery(remote, sessionId, { op: 'memory.search', ...(appliedQuery ? { query: appliedQuery } : {}), limit: 100 }, { enabled: section === 'memory' });
  const cluesQ = useBridgeQuery(remote, sessionId, { op: 'clues', chapter: cluesApplied || 1 }, { enabled: section === 'clues' && Boolean(cluesApplied) });
  const act = useRun();
  const busy = act.busyKey;

  useEffect(() => {
    if (params && SECTION_IDS.includes(params.ledger) && params.ledger !== section) setSection(params.ledger);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params && params.ledger]);

  useEffect(() => {
    if (!cluesTouched && !cluesChapterInput && overview) setCluesChapterInput(String(nextChapterNumber(overview.chapters)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overview, cluesTouched]);

  useEffect(() => {
    if (section !== 'clues' || cluesApplied !== null) return;
    const n = parseChapter(cluesChapterInput) || (overview ? nextChapterNumber(overview.chapters) : 0);
    if (n) setCluesApplied(n);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section, cluesApplied, cluesChapterInput, overview]);

  const ld = ledgerQ.data;
  const proposals = proposalsQ.data && Array.isArray(proposalsQ.data.items) ? proposalsQ.data.items : [];
  const pendingProposals = proposals.filter((p) => p.status === 'pending');

  const reloadAll = () => {
    ledgerQ.reload();
    proposalsQ.reload();
    if (section === 'audit') auditQ.reload();
    if (section === 'memory') memoryQ.reload();
    if (section === 'clues' && cluesApplied) cluesQ.reload();
  };

  const searchMemory = () => {
    setAppliedQuery(queryInput.trim());
    memoryQ.reload();
  };

  const loadClues = () => {
    const n = parseChapter(cluesChapterInput);
    if (!n) { act.setError(new BridgeError('UI_REQUEST_INVALID', '章号必须是不小于 1 的整数')); return; }
    setCluesApplied(n);
    cluesQ.reload();
  };

  const openDecision = (proposalId, kind) => {
    setDecidingId(proposalId);
    setDecisionKind(kind);
    setDecisionReason('');
    setDecisionRes(null);
    act.clearError();
  };

  const submitDecision = async (proposalId) => {
    if (!decisionReason.trim()) { act.setError(new BridgeError('UI_REQUEST_INVALID', '请填写裁决理由')); return; }
    const data = await act.run('decide', () => callBridge(remote, sessionId, {
      op: 'memory.decide', proposalId, decision: decisionKind, reason: decisionReason.trim(),
    }));
    if (data) {
      setDecisionRes({ proposalId, decision: decisionKind, data });
      setDecidingId(null);
      setDecisionReason('');
      proposalsQ.reload();
      if (section === 'memory') memoryQ.reload();
      refreshShell();
    }
  };

  return (
    <>
      <div className="ik-page-head">
        <h2>账本与记忆</h2>
        <div className="ik-row">
          <div className="ik-seg" role="group" aria-label="账本与记忆分区">
            {SECTIONS.map((s) => (
              <button key={s.id} type="button" className="ik-seg__btn" aria-pressed={section === s.id} onClick={() => setSection(s.id)}>
                {s.label}
                {s.id === 'memory' && pendingProposals.length > 0 ? <span className="ik-seg__count">{pendingProposals.length}</span> : null}
              </button>
            ))}
          </div>
          <button type="button" className="ik-btn ik-btn--sm" onClick={reloadAll} disabled={Boolean(busy)}>刷新</button>
        </div>
      </div>

      {act.error ? <ErrorBanner error={act.error} title="操作未完成" /> : null}

      <div className="ik-metrics ik-grid--auto">
        <Stat
          label="账本版本"
          value={ld ? (ld.state.corrupt ? '损坏' : String(ld.state.revision ?? '—')) : '读取中'}
          hint={ld ? (ld.state.corrupt ? 'state.json 不可信' : (ld.state.updatedAt ? `更新于 ${formatTime(ld.state.updatedAt)}` : '尚未提交')) : ''}
          tone={ld && ld.state.corrupt ? 'bad' : undefined}
          small={Boolean(ld && ld.state.corrupt)}
        />
        <Stat
          label="状态镜像"
          value={ld ? (ld.mirror.ok ? '一致' : '有差异') : '读取中'}
          hint={ld ? (ld.mirror.ok ? '与账本同步' : '镜像与账本不一致') : ''}
          title={ld && ld.mirror.reason ? String(ld.mirror.reason) : undefined}
          tone={ld ? (ld.mirror.ok ? 'good' : 'warn') : undefined}
          small
        />
        <Stat label="章节变更" value={ld ? ld.deltas.length : '—'} hint="由受控提交生成" small />
        <Stat label="审计条目" value={ld ? `${ld.audit.gates} / ${ld.audit.decisions}` : '—'} hint="门禁 / 决定" small />
        <Stat label="待裁决提案" value={pendingProposals.length} hint="批准后写入记忆" tone={pendingProposals.length > 0 ? 'warn' : undefined} small />
      </div>

      {section === 'ledger' ? (
        <>
          {ledgerQ.error ? <ErrorBanner error={ledgerQ.error} title="读取账本失败" onRetry={ledgerQ.reload} /> : null}
          {!ld && ledgerQ.loading ? <Card><Loading label="正在读取账本…" /></Card> : null}
          {ld ? (
            <>
              {ld.state.corrupt ? (
                <Banner tone="danger" title="账本损坏或不可读">
                  {ld.state.error || '无法读取 state.json'}。版本不可信，放行与提交已停用；请先备份并修复。
                </Banner>
              ) : null}

              <Card title="账本与状态镜像">
                <div className="ik-grid ik-grid--wide">
                  <div className="ik-col">
                    <KV
                      rows={[
                        ['当前版本', ld.state.corrupt ? null : String(ld.state.revision ?? '—')],
                        ['最后更新', formatTime(ld.state.updatedAt)],
                        ['读取状态', ld.state.corrupt ? '损坏' : '正常'],
                        ['上次提交', ld.postOps.lastCommitAt ? formatTime(ld.postOps.lastCommitAt) : '尚未提交'],
                        ['后置检查', ld.postOps.lastPostOpsOk === null || ld.postOps.lastPostOpsOk === undefined ? null : (ld.postOps.lastPostOpsOk ? '通过' : '有失败')],
                        ['镜像重建', ld.postOps.pendingRebuild ? '待重建' : '无需重建'],
                        ['审计条目', `门禁 ${ld.audit.gates} · 决定 ${ld.audit.decisions}`],
                        ['错误', ld.state.corrupt ? (ld.state.error || '未知错误') : null],
                      ]}
                    />
                    {ld.postOps.lastPostOpsOk === false || (Array.isArray(ld.postOps.failedSteps) && ld.postOps.failedSteps.length > 0) ? (
                      <Banner tone="warning" title="上次提交后的收尾步骤有失败">
                        {Array.isArray(ld.postOps.failedSteps) && ld.postOps.failedSteps.length > 0 ? ld.postOps.failedSteps.join('；') : '请检查镜像重建与记忆写入。'}
                        {ld.postOps.pendingRebuild ? ' 镜像可能需要重建。' : ''}
                      </Banner>
                    ) : null}
                  </div>
                  <div className="ik-col">
                    <div className="ik-row">
                      <span className={cls('ik-status-dot', ld.mirror.ok ? 'ik-status-dot--good' : 'ik-status-dot--warn')} aria-hidden="true" />
                      <span className="ik-strong">{ld.mirror.ok ? '镜像一致' : '镜像有差异'}</span>
                    </div>
                    {Array.isArray(ld.mirror.differences) && ld.mirror.differences.length > 0 ? (
                      <div className="ik-table-wrap">
                        <table className="ik-table ik-table--compact">
                          <thead><tr><th>字段</th><th>期望</th><th>实际</th></tr></thead>
                          <tbody>
                            {ld.mirror.differences.map((d, i) => (
                              <tr key={i}>
                                <td className="ik-mono">{d && d.field != null ? String(d.field) : '—'}</td>
                                <td className="ik-break">{d && d.expected !== undefined ? (typeof d.expected === 'string' ? d.expected : JSON.stringify(d.expected)) : '—'}</td>
                                <td className="ik-break">{d && d.actual !== undefined ? (typeof d.actual === 'string' ? d.actual : JSON.stringify(d.actual)) : '—'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <div className="ik-small ik-muted">{ld.mirror.ok ? '没有字段差异。' : '镜像尚未生成或与账本不一致，提交下一章后会自动更新。'}</div>
                    )}
                    {ld.tracking ? (
                      <Details summary="追踪状态镜像">
                        <KV
                          rows={[
                            ['来源', ld.tracking.source || null],
                            ['生成于', formatTime(ld.tracking.generated_at)],
                            ['当前位置', ld.tracking.context && ld.tracking.context.position ? Object.entries(ld.tracking.context.position).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ') : null],
                            ['近期章节', Array.isArray(ld.tracking.context && ld.tracking.context.recent_chapters) ? String(ld.tracking.context.recent_chapters.length) : null],
                            ['活跃角色', Array.isArray(ld.tracking.context && ld.tracking.context.active_character_names) ? String(ld.tracking.context.active_character_names.length) : null],
                            ['伏笔 / 时间线', `${ld.tracking.foreshadow.length} / ${ld.tracking.timeline_events.length}`],
                          ]}
                        />
                      </Details>
                    ) : null}
                  </div>
                </div>
              </Card>

              <Card title={<>章节变更<TitleCount value={ld.deltas.length} /></>}>
                {ld.deltas.length === 0 ? (
                  <Empty title="还没有章节变更">受控提交成功后，每章的变更记录会出现在这里。</Empty>
                ) : (
                  <div className="ik-list">
                    {ld.deltas.map((d) => (
                      <div className="ik-item" key={d.file} title={[d.file, `期望版本 ${d.expected_state_revision ?? '—'}`, `结构版本 v${d.schema_version ?? '—'}`].join(' · ')}>
                        <div className="ik-item__head">
                          <span className="ik-item__title">{d.chapter_title || `第 ${d.chapter} 章`}</span>
                          <span className="ik-title-note">{d.mode === 'revision' ? '修订' : '续写'}</span>
                          <span className="ik-spacer" />
                          <span className="ik-xs ik-dim ik-mono">{d.file}</span>
                        </div>
                        {d.result ? <div className="ik-item__body">{d.result}</div> : null}
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            </>
          ) : null}
        </>
      ) : null}

      {section === 'clues' ? (
        <Card
          title="本章伏笔与时间线"
          actions={(
            <div className="ik-row">
              <input
                className="ik-input ik-input--num ik-input--sm"
                type="number" min="1" step="1" inputMode="numeric"
                value={cluesChapterInput}
                aria-label="伏笔查询章节"
                placeholder="章号"
                onChange={(e) => { setCluesTouched(true); setCluesChapterInput(e.target.value); }}
              />
              <button type="button" className="ik-btn ik-btn--sm ik-btn--primary" onClick={loadClues} disabled={busy === 'clues'}>查看</button>
            </div>
          )}
        >
          {cluesQ.error ? <ErrorBanner error={cluesQ.error} title="读取伏笔失败" onRetry={cluesQ.reload} /> : null}
          {!cluesQ.data && cluesQ.loading ? <Loading label="正在整理本章线索…" /> : null}
          {cluesQ.data ? (
            <div className="ik-col">
              <div className="ik-row" title={cluesQ.data.outlineFile || undefined}>
                <span className="ik-card__title" style={{ fontSize: 14 }}>{cluesQ.data.title || `第 ${cluesQ.data.chapter} 章`}</span>
                <span className="ik-meta-inline">第 {cluesQ.data.chapter} 章 · {cluesQ.data.hasOutline ? '有细纲' : '缺少细纲'}</span>
              </div>
              {!cluesQ.data.hasOutline ? <Banner tone="warning" title="本章还没有细纲">补齐细纲后，才能核对伏笔、时间线与必写场景。</Banner> : null}
              <div className="ik-clue-grid">
                <ClueBlock title="伏笔 / 线索" items={cluesQ.data.clues} emptyText="细纲没有声明线索" />
                <ClueBlock title="时间线" items={cluesQ.data.timeline} emptyText="细纲没有时间线事件" />
                <ClueBlock title="必写场景" items={cluesQ.data.requiredScenes} emptyText="细纲没有必写场景" />
                <ClueBlock title="涉及角色" items={cluesQ.data.characters} emptyText="细纲没有点名角色" />
                <ClueBlock title="读者已知" items={cluesQ.data.readerKnown} emptyText="没有声明读者已知边界" />
                <ClueBlock title="对读者隐藏" items={cluesQ.data.hidden} emptyText="没有声明隐藏信息" />
              </div>
              {cluesQ.data.hero ? (
                <Details summary="本章英雄之旅阶段">
                  <KV
                    rows={[
                      ['阶段', cluesQ.data.hero.label || cluesQ.data.hero.stage || (cluesQ.data.hero.order != null ? String(cluesQ.data.hero.order) : null)],
                      ['轨道', cluesQ.data.hero.track || null],
                      ['倒序', cluesQ.data.hero.regression === true ? '是（刻意）' : '否'],
                    ]}
                  />
                </Details>
              ) : null}
            </div>
          ) : null}
        </Card>
      ) : null}

      {section === 'audit' ? (
        <>
          {auditQ.error ? <ErrorBanner error={auditQ.error} title="读取审计失败" onRetry={auditQ.reload} /> : null}
          {!auditQ.data && auditQ.loading ? <Card><Loading label="正在读取审计记录…" /></Card> : null}
          {auditQ.data ? (
            <div className="ik-grid ik-grid--2">
              <Card title={<>门禁审计 <span className="ik-title-note">最近 {auditQ.data.gates.length} 条</span></>}>
                <AuditList entries={auditQ.data.gates} />
              </Card>
              <Card title={<>决定审计 <span className="ik-title-note">最近 {auditQ.data.decisions.length} 条</span></>}>
                <AuditList entries={auditQ.data.decisions} />
              </Card>
            </div>
          ) : null}
        </>
      ) : null}

      {section === 'memory' ? (
        <>
          <PreferenceVaultCard remote={remote} sessionId={sessionId} />
          {decisionRes ? (
            <Banner
              tone="success"
              title={decisionRes.decision === 'approve' ? '已批准并写入正式记忆' : '已驳回，未写入记忆'}
            >
              提案 <span className="ik-mono">{decisionRes.proposalId}</span> 已记录到审计日志。
            </Banner>
          ) : null}

          <Card
            title="记忆记录"
            actions={<button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={memoryQ.reload} disabled={memoryQ.loading}>刷新</button>}
          >
            <div className="ik-toolbar">
              <input
                className="ik-input"
                style={{ flex: '1 1 240px' }}
                value={queryInput}
                placeholder="搜索记忆内容…"
                onChange={(e) => setQueryInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); searchMemory(); } }}
                aria-label="搜索记忆内容"
              />
              <button type="button" className="ik-btn ik-btn--primary" onClick={searchMemory} disabled={memoryQ.loading}>搜索</button>
              {appliedQuery ? <button type="button" className="ik-btn ik-btn--ghost" onClick={() => { setQueryInput(''); setAppliedQuery(''); memoryQ.reload(); }}>清除</button> : null}
            </div>
            {memoryQ.error ? <ErrorBanner error={memoryQ.error} title="读取记忆失败" onRetry={memoryQ.reload} /> : null}
            {!memoryQ.data && memoryQ.loading ? <Loading label="正在读取记忆记录…" /> : null}
            {memoryQ.data ? (
              <div className="ik-col">
                {memoryQ.data.items.length === 0 ? (
                  <Empty title={memoryQ.data.query ? '没有找到匹配的记忆' : '记忆库为空'}>
                    {memoryQ.data.query ? '试试更短的关键词，或清除筛选。' : null}
                  </Empty>
                ) : (
                  <div className="ik-list">
                    {memoryQ.data.items.map((r) => {
                      const st = r.status === 'active' ? { label: '有效', tone: 'success' } : (r.status === 'disputed' ? { label: '有争议', tone: 'warning' } : (r.status === 'superseded' ? { label: '已被替代', tone: 'neutral' } : (r.status === 'withdrawn' ? { label: '已撤回', tone: 'danger' } : { label: r.status || '—', tone: 'neutral' })));
                      const vis = Array.isArray(r.visibleRoles) ? r.visibleRoles : [];
                      const meta = [`范围：${scopeText(r.scope)}`, r.valid_from ? `自 ${r.valid_from}` : null, Array.isArray(r.tags) && r.tags.length > 0 ? `标签：${r.tags.join('、')}` : null, `可见角色：${vis.length === 0 ? '仅作者视图' : vis.join('、')}`, r.source ? `来源：${typeof r.source === 'string' ? r.source : JSON.stringify(r.source)}` : null].filter(Boolean).join(' · ');
                      return (
                        <article className="ik-item" key={r.id} title={meta}>
                          <div className="ik-memory__text">{r.assertion || '（无正文）'}</div>
                          <div className="ik-item__meta">
                            <span className="ik-mono">{r.id}</span>
                            <span>{r.kind || '记录'}</span>
                            <Pill tone={st.tone}>{st.label}</Pill>
                            {r.valid_from ? <span>自 {r.valid_from}</span> : null}
                            {r.visibleToCurrentRole === false ? <span>当前角色不可见</span> : null}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}
          </Card>

          <Card
            title={<>记忆提案<TitleCount value={proposals.length} />{pendingProposals.length > 0 ? <span className="ik-title-note">待裁决 {pendingProposals.length}</span> : null}</>}
            actions={<button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={proposalsQ.reload} disabled={proposalsQ.loading}>刷新</button>}
          >
            {proposalsQ.error ? <ErrorBanner error={proposalsQ.error} title="读取提案失败" onRetry={proposalsQ.reload} /> : null}
            {!proposalsQ.data && proposalsQ.loading ? <Loading label="正在读取记忆提案…" /> : null}
            {proposalsQ.data ? (
              proposals.length === 0 ? (
                <Empty title="还没有记忆提案" />
              ) : (
                <div className="ik-list">
                  {proposals.map((p) => {
                    const st = proposalStatusInfo(p.status);
                    const rec = p.record && typeof p.record === 'object' ? p.record : null;
                    const pending = p.status === 'pending';
                    const deciding = decidingId === p.proposalId;
                    return (
                      <div className="ik-item" key={p.proposalId}>
                        <div className="ik-item__head">
                          <Pill tone={st.tone}>{st.label}</Pill>
                          <span className="ik-item__title ik-break">{rec && rec.assertion ? rec.assertion : (p.parseError || '提案内容不可用')}</span>
                        </div>
                        <div className="ik-item__meta" title={[
                          p.roleId ? `角色 ${p.roleId}` : null,
                          p.by ? `由 ${String(p.by)}` : null,
                          p.createdAt ? `创建于 ${formatTime(p.createdAt)}` : null,
                          rec && rec.kind ? `类型 ${rec.kind}` : null,
                          rec && rec.scope ? `范围 ${scopeText(rec.scope)}` : null,
                        ].filter(Boolean).join(' · ')}>
                          <span className="ik-mono">{p.proposalId}</span>
                          {p.chapter != null ? <span>第 {p.chapter} 章</span> : null}
                          {p.createdAt ? <span>{formatTime(p.createdAt)}</span> : null}
                        </div>
                        {Array.isArray(p.validationErrors) && p.validationErrors.length > 0 ? (
                          <Banner tone="danger" title="提案格式有误，无法批准">
                            {p.validationErrors.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('；')}
                          </Banner>
                        ) : null}
                        {p.parseError ? <Banner tone="danger" title="提案文件解析失败">{p.parseError}</Banner> : null}
                        {p.decision ? (
                          <div className="ik-proposal-decision">
                            <span className="ik-item__meta">{p.decision.decision === 'approve' ? '已批准' : '已驳回'} · {formatTime(p.decision.at)}</span>
                            <div className="ik-item__body">理由：{p.decision.reason || '（未填写）'}</div>
                          </div>
                        ) : null}
                        {pending ? (
                          deciding ? (
                            <div className="ik-proposal-form">
                              <div className="ik-proposal-form__title">{decisionKind === 'approve' ? '批准并写入正式记忆' : '驳回此提案'}</div>
                              <textarea
                                className="ik-textarea"
                                rows={2}
                                value={decisionReason}
                                onChange={(e) => setDecisionReason(e.target.value)}
                                placeholder={decisionKind === 'approve' ? '填写批准理由（必填）…' : '填写驳回理由（必填）…'}
                                maxLength={2000}
                                aria-label="裁决理由"
                              />
                              <div className="ik-row">
                                <button type="button" className={cls('ik-btn', 'ik-btn--sm', decisionKind === 'approve' ? 'ik-btn--primary' : 'ik-btn--danger')} onClick={() => submitDecision(p.proposalId)} disabled={busy === 'decide' || !decisionReason.trim()}>
                                  {busy === 'decide' ? '提交中…' : (decisionKind === 'approve' ? '确认批准' : '确认驳回')}
                                </button>
                                <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => { setDecidingId(null); setDecisionReason(''); }} disabled={busy === 'decide'}>取消</button>
                                <span className="ik-xs ik-muted">提交后不可撤销</span>
                              </div>
                            </div>
                          ) : (
                            <div className="ik-row">
                              <button type="button" className="ik-btn ik-btn--sm ik-btn--primary" onClick={() => openDecision(p.proposalId, 'approve')} disabled={Boolean(busy) || p.status === 'invalid'} title="批准后写入正式记忆">批准</button>
                              <button type="button" className="ik-btn ik-btn--sm ik-btn--danger" onClick={() => openDecision(p.proposalId, 'reject')} disabled={Boolean(busy)} title="驳回只记录到审计日志">驳回</button>
                              <span className="ik-xs ik-muted">需要填写理由，提交后不可撤销</span>
                            </div>
                          )
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )
            ) : null}
          </Card>
        </>
      ) : null}
    </>
  );
}

export default LedgerMemoryPage;
