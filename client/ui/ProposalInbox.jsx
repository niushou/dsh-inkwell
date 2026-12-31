import { useState } from 'react';
import { callBridge } from '../logic/bridge.js';
import { useBridgeQuery, useRun, Card, Empty, ErrorBanner, Pre, Pill, Spinner, Loading, Details, Field } from './Common.jsx';
import { formatTime } from '../logic/paths.js';

export function ProposalInbox({ remote, sessionId, shell, refreshShell }) {
  const listQ = useBridgeQuery(remote, sessionId, { op: 'proposals.list' }, { enabled: Boolean(shell.storyOk) });
  const act = useRun();
  const [selected, setSelected] = useState(null);
  const [diff, setDiff] = useState(null);
  const [annotation, setAnnotation] = useState('');
  const [reason, setReason] = useState('');

  const items = listQ.data && Array.isArray(listQ.data.items) ? listQ.data.items : [];
  const pending = items.filter((p) => p.status === 'pending');
  const reload = () => { listQ.reload(); if (typeof refreshShell === 'function') refreshShell(); };

  const openDiff = async (p) => {
    setSelected(p.proposalId);
    setDiff(null);
    setAnnotation('');
    setReason('');
    const d = await act.run('diff', () => callBridge(remote, sessionId, { op: 'proposals.diff', proposalId: p.proposalId }));
    if (d) setDiff(d);
  };

  const decide = async (op) => {
    if (!selected) return;
    if (!reason.trim()) { act.setError(new Error('请填写裁决理由')); return; }
    const data = await act.run(op, () => callBridge(remote, sessionId, {
      op: `proposals.${op}`, proposalId: selected, reason: reason.trim(),
      ...(annotation.trim() ? { annotation: annotation.trim() } : {}),
    }));
    if (data) {
      setSelected(null);
      setDiff(null);
      reload();
    }
  };

  return (
    <Card
      title={<>方案提案 <span className="ik-title-note">{pending.length} 待裁决</span></>}
      actions={<button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={listQ.reload} disabled={listQ.loading}>刷新</button>}
    >
      {listQ.error ? <ErrorBanner error={listQ.error} onRetry={listQ.reload} /> : null}
      {!listQ.data && listQ.loading ? <Loading label="正在读取方案提案…" /> : null}
      {items.length === 0 ? (
        <Empty title="暂无方案提案">模型提交细纲或设定修订时会产生提案，真相源文件不会在批准前被覆盖。</Empty>
      ) : (
        <div className="ik-col">
          <div className="ik-list">
            {items.map((p) => (
              <div className="ik-item" key={p.proposalId}>
                <div className="ik-item__head">
                  <span className="ik-item__title">{p.title || '方案变更'}</span>
                  <Pill tone={p.status === 'pending' ? 'warning' : p.status === 'approved' ? 'success' : 'neutral'}>
                    {p.status === 'pending' ? '待裁决' : p.status === 'approved' ? '已批准' : '已驳回'}
                  </Pill>
                  <span className="ik-small ik-muted">v{p.version || 1}</span>
                  <span className="ik-spacer" />
                  <span className="ik-small ik-muted">{formatTime(p.createdAt)}</span>
                  {p.status === 'pending' ? (
                    <button type="button" className="ik-btn ik-btn--sm" onClick={() => openDiff(p)} disabled={Boolean(act.busyKey)}>
                      {selected === p.proposalId && diff ? '查看中' : '查看差异'}
                    </button>
                  ) : null}
                </div>
                <div className="ik-item__meta">
                  <span>{(p.targets || []).map((t) => t.path).join('、')}</span>
                  {p.roleId ? <span> · {p.roleId}</span> : null}
                </div>
              </div>
            ))}
          </div>

          {selected && diff ? (
            <div className="ik-col">
              {Array.isArray(diff.files) ? diff.files.map((f) => (
                <Details key={f.path} summary={`差异：${f.path}`} open>
                  <Pre>{f.diff || '（无行级差异）'}</Pre>
                </Details>
              )) : null}
              <Field label="批注回流（可选）" hint="随修订版本保存，供模型按批注调整后再提交">
                <input className="ik-input" value={annotation} onChange={(e) => setAnnotation(e.target.value)} placeholder="例如：第二阶段冲突需补交代…" maxLength={2000} />
              </Field>
              <Field label="裁决理由" hint="批准或驳回均写入审计记录">
                <input className="ik-input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="说明裁决理由…" maxLength={2000} />
              </Field>
              <div className="ik-row">
                {annotation.trim() ? (
                  <button type="button" className="ik-btn ik-btn--sm" disabled={Boolean(act.busyKey)} onClick={async () => {
                    const updated = await act.run('revise', () => callBridge(remote, sessionId, {
                      op: 'proposals.revise', proposalId: selected, annotation: annotation.trim(),
                    }));
                    if (updated) { setAnnotation(''); reload(); }
                  }}>{act.busyKey === 'revise' ? <Spinner label="保存中…" /> : '保存批注为新版本'}</button>
                ) : null}
                <button type="button" className="ik-btn ik-btn--sm ik-btn--primary" disabled={Boolean(act.busyKey)} onClick={() => decide('apply')}>批准并落盘</button>
                <button type="button" className="ik-btn ik-btn--sm" disabled={Boolean(act.busyKey)} onClick={() => decide('reject')}>驳回</button>
              </div>
            </div>
          ) : null}
          {act.error ? <ErrorBanner error={act.error} /> : null}
        </div>
      )}
    </Card>
  );
}

export default ProposalInbox;
