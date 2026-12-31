import { useEffect, useState } from 'react';
import { callBridge } from '../logic/bridge.js';
import {
  useBridgeQuery, useRun, Card, Stat, Banner, ErrorBanner, Empty, Details, KV, Pill, Loading,
} from './Common.jsx';
import { roleLabel } from '../logic/state.js';
import { appActions } from '../logic/nav.js';

function presetListOf(roster) {
  if (!roster) return [];
  if (Array.isArray(roster)) return roster;
  if (Array.isArray(roster.presets)) return roster.presets;
  if (Array.isArray(roster.items)) return roster.items;
  if (Array.isArray(roster.entries)) return roster.entries;
  for (const v of Object.values(roster)) {
    if (Array.isArray(v) && v.length > 0 && v.every((x) => x && typeof x === 'object' && (x.id || x.name || x.preset || x.agentPreset))) return v;
  }
  return [];
}

function presetNameOf(entry) {
  if (!entry || typeof entry !== 'object') return '';
  return String(entry.label || entry.title || entry.displayName || entry.name || entry.id || '');
}

function presetIdOf(entry) {
  if (!entry || typeof entry !== 'object') return '';
  return String(entry.id || entry.name || entry.preset || entry.agentPreset || entry.value || '');
}

export function RolesPage({ remote, sessionId, shell, refreshShell, useSessions }) {
  const rolesQ = useBridgeQuery(remote, sessionId, { op: 'roles' });
  const sessionsState = typeof useSessions === 'function' ? useSessions((s) => s) : null;
  const [presets, setPresets] = useState(null);
  const [presetErr, setPresetErr] = useState(null);

  useEffect(() => {
    let cancelled = false;
    const ap = remote && remote.agentPresets;
    if (!ap || typeof ap.list !== 'function') {
      setPresetErr('当前宿主未提供预设列表，角色以 ID 显示');
      return () => { cancelled = true; };
    }
    Promise.resolve().then(() => ap.list()).then((res) => {
      if (cancelled) return;
      if (res && res.ok === true) setPresets(res.value);
      else setPresetErr((res && res.error && res.error.message) || '读取预设列表失败');
    }).catch((err) => {
      if (!cancelled) setPresetErr(err && err.message ? err.message : String(err));
    });
    return () => { cancelled = true; };
  }, [remote]);

  const act = useRun();
  const data = rolesQ.data;
  const roles = data && Array.isArray(data.roles) ? data.roles : [];
  const rows = sessionsState && sessionsState.byId && typeof sessionsState.byId === 'object' ? Object.values(sessionsState.byId).filter(Boolean) : [];
  const childRows = rows
    .filter((r) => r && r.parentId === sessionId)
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  const interruptChild = async (child) => {
    const res = await act.run(`interrupt:${child.id}`, () => callBridge(remote, sessionId, {
      op: 'subagents.interrupt', childSessionId: child.id,
    }));
    if (res) refreshShell();
  };
  const elapsedOf = (r) => {
    const start = Number(r.createdAt) || Number(r.startedAt);
    if (!start) return '';
    const ms = Math.max(0, Date.now() - start);
    return ms < 60000 ? `${Math.round(ms / 1000)} 秒` : `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`;
  };

  const presetLabel = (id) => {
    if (!id) return '—';
    const list = presetListOf(presets);
    const hit = list.find((p) => p && (presetIdOf(p) === id || p.id === id || p.name === id || p.agentPreset === id));
    if (!hit) return id;
    const label = presetNameOf(hit);
    return label || id;
  };

  return (
    <>
      <div className="ik-page-head">
        <h2>角色与委派</h2>
        <div className="ik-row">
          <button type="button" className="ik-btn ik-btn--sm" onClick={() => { rolesQ.reload(); refreshShell(); }} disabled={rolesQ.loading}>刷新</button>
        </div>
      </div>

      {rolesQ.error ? <ErrorBanner error={rolesQ.error} title="读取角色策略失败" onRetry={rolesQ.reload} /> : null}
      {!data && rolesQ.loading ? <Card><Loading label="正在读取角色策略…" /></Card> : null}

      {data ? (
        <>
          <Card
            title={<>直接子代理 <span className="ik-title-note">{childRows.length}</span></>}
            actions={<button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => { if (typeof refreshShell === 'function') refreshShell(); }}>刷新会话</button>}
          >
            {childRows.length === 0 ? (
              <Empty title="暂无委派出去的会话">主编委派子代理后，会在这里看到对应的会话。</Empty>
            ) : (
              <div className="ik-list">
                {childRows.map((r) => (
                  <div className="ik-item" key={r.id} title={[r.id, r.cwd ? `工作目录 ${r.cwd}` : null].filter(Boolean).join(' · ')}>
                    <div className="ik-item__head">
                      <span className="ik-item__title ik-break">{r.displayTitle || r.title || r.id}</span>
                      {r.running ? <Pill tone="info">运行中</Pill> : <Pill tone="neutral">已结束</Pill>}
                      {elapsedOf(r) ? <span className="ik-small ik-muted">{elapsedOf(r)}</span> : null}
                      <span className="ik-spacer" />
                      <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => appActions.openSession(r.id)}>打开子会话</button>
                      {r.running ? (
                        <button type="button" className="ik-btn ik-btn--sm" disabled={Boolean(act.busyKey)} onClick={() => interruptChild(r)}>中断</button>
                      ) : null}
                    </div>
                    <div className="ik-item__meta">
                      <span>{presetLabel(r.agentPreset || r.preset || shell.roleId)}</span>
                      {r.summary ? <span> · {String(r.summary).slice(0, 120)}</span> : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {act.error ? <ErrorBanner error={act.error} onRetry={() => act.clearError()} /> : null}
          </Card>

          <div className="ik-metrics ik-grid--3">
            <Stat label="角色" value={roles.length} hint="主编与七位专职角色" />
            <Stat
              label="当前会话角色"
              value={shell.roleId ? roleLabel(shell.roleId) : '未识别'}
              hint={shell.roleId ? shell.roleId : '当前会话未绑定墨井角色'}
              tone={shell.roleId ? undefined : 'warn'}
              small
            />
            <Stat label="可委派工具" value={Array.isArray(data.chiefDelegation) ? data.chiefDelegation.length : 0} hint={`最多 ${data.maxDepth ?? '—'} 层`} small />
          </div>

          {!shell.roleId ? (
            <Banner tone="warning" title="当前会话未识别到墨井角色">模型工具调用会被拒绝；请在会话角色预设中选择墨井角色。</Banner>
          ) : null}
          {presetErr ? <Banner tone="warning" title="无法读取预设显示名">{presetErr}</Banner> : null}

          <div className="ik-grid ik-grid--2">
            {roles.map((role) => {
              const isCurrent = shell.roleId === role.id;
              const views = data.views && Array.isArray(data.views[role.id]) ? data.views[role.id] : [];
              const delegation = Array.isArray(role.delegation) ? role.delegation : [];
              const inkwellTools = Array.isArray(role.inkwellTools) ? role.inkwellTools : [];
              const hostTools = Array.isArray(role.hostTools) ? role.hostTools : [];
              return (
                <section className={isCurrent ? 'ik-card ik-role ik-role--current' : 'ik-card ik-role'} key={role.id} data-ik-role={role.id}>
                  <div className="ik-card__head">
                    <div className="ik-col ik-col--tight" style={{ minWidth: 0 }}>
                      <h3 className="ik-card__title">
                        <span>{roleLabel(role.id)}</span>
                        <span className="ik-mono ik-title-note">{role.id}</span>
                        {isCurrent ? <span className="ik-current-tag">当前会话</span> : null}
                      </h3>
                      <p className="ik-card__sub">{role.duty || '暂无职责说明'}</p>
                    </div>
                  </div>
                  <div className="ik-card__body">
                    <Details summary="权限与工具">
                      <div className="ik-col">
                        <KV
                          rows={[
                            ['会话预设', presetLabel(role.id)],
                            ['可直接写文件', Array.isArray(role.fsWrite) && role.fsWrite.length > 0 ? <span className="ik-mono">{role.fsWrite.join('、')}</span> : '否'],
                            ['逻辑写集', Array.isArray(role.writeScope) && role.writeScope.length > 0 ? <span className="ik-mono">{role.writeScope.join('、')}</span> : '—'],
                            ['可读范围', Array.isArray(role.readScope) && role.readScope.length > 0 ? <span className="ik-mono">{role.readScope.join('、')}</span> : '—'],
                            ['记忆视图', views.length > 0 ? views.join('、') : '—'],
                          ]}
                        />
                        <div className="ik-col ik-col--tight">
                          <span className="ik-field__label">墨井工具（{inkwellTools.length}）</span>
                          <div className="ik-chips">
                            {inkwellTools.length === 0 ? <span className="ik-small ik-dim">无</span> : inkwellTools.map((t) => <span key={t} className="ik-code">{t}</span>)}
                          </div>
                        </div>
                        <div className="ik-col ik-col--tight">
                          <span className="ik-field__label">宿主工具（{hostTools.length}）</span>
                          <div className="ik-chips">
                            {hostTools.length === 0 ? <span className="ik-small ik-dim">无</span> : hostTools.map((t) => <span key={t} className="ik-code">{t}</span>)}
                          </div>
                        </div>
                        {delegation.length > 0 ? (
                          <div className="ik-col ik-col--tight">
                            <span className="ik-field__label">可委派给（{delegation.length}）</span>
                            <div className="ik-table-wrap">
                              <table className="ik-table ik-table--compact">
                                <thead><tr><th>工具</th><th>子代理预设</th><th>显示名</th></tr></thead>
                                <tbody>
                                  {delegation.map((d) => (
                                    <tr key={`${d.tool}-${d.agentPreset}`}>
                                      <td className="ik-mono">{d.tool}</td>
                                      <td className="ik-mono">{d.agentPreset}</td>
                                      <td>{presetLabel(d.agentPreset)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        ) : null}
                        <Details summary={`全部可用工具（${Array.isArray(role.allowedTools) ? role.allowedTools.length : 0}）`}>
                          <div className="ik-chips">
                            {(Array.isArray(role.allowedTools) ? role.allowedTools : []).map((t) => <span key={t} className="ik-code">{t}</span>)}
                          </div>
                        </Details>
                      </div>
                    </Details>
                  </div>
                </section>
              );
            })}
          </div>

          <div className="ik-grid ik-grid--wide">
            <Card
              title={<>主编委派 <span className="ik-title-note">最多 {data.maxDepth ?? '—'} 层</span></>}
            >
              <div className="ik-table-wrap">
                <table className="ik-table">
                  <thead><tr><th>工具</th><th>子代理预设</th><th>显示名</th></tr></thead>
                  <tbody>
                    {(Array.isArray(data.chiefDelegation) ? data.chiefDelegation : []).map((tool) => {
                      const preset = `inkwell-${String(tool).replace(/^inkwell_/, '')}`;
                      return (
                        <tr key={tool}>
                          <td className="ik-mono">{tool}</td>
                          <td className="ik-mono">{preset}</td>
                          <td>{presetLabel(preset)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>
        </>
      ) : null}
    </>
  );
}

export default RolesPage;
