import { useEffect, useState } from 'react';
import { useBridgeQuery, useRun, Card, Banner, ErrorBanner, Empty, Pill, Spinner, Loading, CopyButton, Details, KV, cls } from './Common.jsx';
import { callBridge } from '../logic/bridge.js';
import {
  CONFIG_GROUPS, CONFIG_FIELDS, PROFILE_OPTIONS, FIELD_BY_KEY, draftFromEffective, buildPatch, isDirty, formatSha, patchKeys,
} from '../logic/config-model.js';
import { roleLabel } from '../logic/state.js';

export function SettingsPage({ remote, useSessions }) {
  const sessions = typeof useSessions === 'function' ? useSessions((s) => s) : null;
  const rows = sessions && sessions.byId && typeof sessions.byId === 'object' ? Object.values(sessions.byId).filter(Boolean) : [];
  const visibleRows = rows.filter((r) => r.origin !== 'subagent').sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  const mainRow = rows.find((r) => r.retainedBy && (Number(r.retainedBy.mainView) || 0) > 0) || null;
  const [chosen, setChosen] = useState(null);
  const choice = chosen && rows.some((r) => r.id === chosen) ? chosen : null;
  const nonBlankRows = visibleRows.filter((r) => r.blank !== true);
  const fallbackRow = (mainRow && mainRow.blank !== true ? mainRow : null) || nonBlankRows[0] || mainRow || visibleRows[0] || null;
  const sessionId = choice || (fallbackRow && fallbackRow.id) || null;

  const contextQ = useBridgeQuery(remote, sessionId, { op: 'context' }, { enabled: Boolean(sessionId) });
  const configQ = useBridgeQuery(remote, sessionId, { op: 'config.get' }, { enabled: Boolean(sessionId) });
  const genresQ = useBridgeQuery(remote, sessionId, { op: 'genres' }, { enabled: Boolean(sessionId) });
  const genreItems = genresQ.data && Array.isArray(genresQ.data.items) ? genresQ.data.items : [];
  const act = useRun();
  const busy = act.busyKey;

  const [draft, setDraft] = useState(null);
  const [fieldErrors, setFieldErrors] = useState({});
  const [notice, setNotice] = useState(null);
  const [conflict, setConflict] = useState(false);
  const [pendingProfile, setPendingProfile] = useState(null);

  const data = configQ.data;
  const ctx = contextQ.data;
  const base = data && data.effective && typeof data.effective === 'object' ? data.effective : {};
  const storyOk = Boolean(ctx && ctx.storyOk);
  const parseError = Boolean(data && data.parseError);
  const saveBlocked = !data || !draft || !storyOk || parseError || conflict;

  useEffect(() => {
    if (!data) return;
    setDraft(draftFromEffective(data.effective));
    setFieldErrors({});
    setConflict(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  useEffect(() => { setNotice(null); setConflict(false); setDraft(null); setFieldErrors({}); }, [sessionId]);

  const diff = draft ? buildPatch(base, draft) : { ok: true, patch: {}, errors: [] };
  const dirty = draft ? isDirty(base, draft) : false;
  const dirtyCount = patchKeys(diff.patch).length || (diff.errors.length > 0 ? diff.errors.length : 0);

  const setField = (key, value) => {
    setDraft((cur) => (cur ? { ...cur, [key]: value } : cur));
    setFieldErrors((cur) => { if (!cur[key]) return cur; const next = { ...cur }; delete next[key]; return next; });
    setNotice(null);
  };

  const reloadConfig = () => {
    setNotice(null);
    setConflict(false);
    configQ.reload();
  };

  const resetDraft = () => {
    setDraft(draftFromEffective(base));
    setFieldErrors({});
    setNotice(null);
    setConflict(false);
    act.clearError();
  };

  const applySaveSuccess = (res, title, text) => {
    if (res && res.effective) {
      configQ.setData(res);
      setDraft(draftFromEffective(res.effective));
    } else {
      configQ.reload();
    }
    setFieldErrors({});
    setConflict(false);
    setNotice({ tone: 'success', title, text });
  };

  const handleSaveError = (err) => {
    if (err && err.code === 'CONFIG_CONFLICT') {
      setConflict(true);
      setNotice(null);
    }
  };

  const savePatch = async () => {
    if (!draft) return;
    const res = buildPatch(base, draft);
    if (!res.ok) {
      const map = {};
      for (const e of res.errors) map[e.key] = e.message;
      setFieldErrors(map);
      setNotice({ tone: 'danger', title: '有字段填写不正确，未保存', text: res.errors.map((e) => `${e.label}：${e.message}`).join('；') });
      return;
    }
    const keys = Object.keys(res.patch);
    if (keys.length === 0) {
      setNotice({ tone: 'info', title: '没有需要保存的修改' });
      return;
    }
    const expectedSha256 = data.exists ? data.sha256 : null;
    const out = await act.run('save', async () => {
      try {
        return await callBridge(remote, sessionId, { op: 'config.save', expectedSha256, patch: res.patch });
      } catch (err) {
        handleSaveError(err);
        throw err;
      }
    });
    if (out) applySaveSuccess(out, `已保存 ${keys.length} 项修改`);
  };

  const saveProfile = async (profile) => {
    if (!data) return;
    const expectedSha256 = data.exists ? data.sha256 : null;
    setPendingProfile(profile);
    const out = await act.run('profile', async () => {
      try {
        return await callBridge(remote, sessionId, { op: 'config.save', expectedSha256, profile });
      } catch (err) {
        handleSaveError(err);
        throw err;
      }
    });
    setPendingProfile(null);
    if (out) {
      const opt = PROFILE_OPTIONS.find((p) => p.value === profile);
      applySaveSuccess(out, `已切换为「${opt ? opt.label : profile}」方案`, '与方案相关的检查强度已同时生效。');
    }
  };

  return (
    <div className="ik-settings-shell" data-ik-settings>
      <div className="ik-settings">
        <div className="ik-page-head">
          <h2>墨井设置</h2>
          <div className="ik-row">
            {visibleRows.length > 1 ? (
              <select
                className="ik-select ik-input--sm"
                value={sessionId || ''}
                aria-label="设置使用的会话"
                onChange={(e) => setChosen(e.target.value || null)}
                style={{ maxWidth: 200 }}
              >
                {visibleRows.map((r) => {
                  const preset = r.agentPreset || r.preset || '';
                  return <option key={r.id} value={r.id}>{(r.displayTitle || r.title || r.id) + (preset ? ` · ${roleLabel(preset)}` : '')}</option>;
                })}
              </select>
            ) : null}
            <button type="button" className="ik-btn ik-btn--sm" onClick={() => { contextQ.reload(); reloadConfig(); }} disabled={!sessionId || Boolean(busy)}>重新读取</button>
          </div>
        </div>

        {!sessionId ? (
          <div className="ik-card"><div className="ik-card__body">
            <Empty title="先打开一个会话">设置会跟随会话绑定的故事项目。</Empty>
          </div></div>
        ) : (
          <>
            {contextQ.error ? <ErrorBanner error={contextQ.error} title="读取会话上下文失败" onRetry={contextQ.reload} /> : null}
            {configQ.error ? <ErrorBanner error={configQ.error} title="读取墨井配置失败" onRetry={configQ.reload} /> : null}
            {act.error && !(act.error && act.error.code === 'CONFIG_CONFLICT') ? <ErrorBanner error={act.error} title="保存失败" /> : null}

            {ctx && !storyOk ? (
              <Banner tone="warning" title="当前会话还不是墨井故事项目">保存已停用。请先初始化故事项目，或切换到已有项目的会话。</Banner>
            ) : null}
            {ctx && !ctx.config ? <Banner tone="danger" title="墨井配置加载失败">{ctx.configError || '请检查 config.json'}</Banner> : null}
            {data && parseError ? (
              <Banner tone="danger" title="配置文件解析失败，保存已停用">
                {data.parseError}。请先修复 墨井/config.json，再重新读取。
              </Banner>
            ) : null}
            {conflict ? (
              <Banner
                tone="warning"
                title="配置文件已在别处被修改"
                actions={<button type="button" className="ik-btn ik-btn--sm" onClick={reloadConfig}>重新读取并放弃草稿</button>}
              >
                本次修改尚未写入，草稿仍保留在表单里。重新读取后再决定是否保存。
              </Banner>
            ) : null}
            {notice ? (
              <Banner tone={notice.tone || 'info'} title={notice.title}>{notice.text || null}</Banner>
            ) : null}

            {!data && configQ.loading ? <Card><Loading label="正在读取配置…" /></Card> : null}

            {data && draft ? (
              <>
                <Card title="配置方案" subtitle="切换方案会同时调整阶段卡和细纲契约的检查强度。">
                  <div className="ik-profile-options">
                    {PROFILE_OPTIONS.map((p) => {
                      const active = data.profile === p.value;
                      const pending = pendingProfile === p.value;
                      return (
                        <button
                          key={p.value}
                          type="button"
                          className="ik-profile"
                          aria-pressed={active}
                          disabled={saveBlocked || Boolean(busy)}
                          onClick={() => saveProfile(p.value)}
                          title={saveBlocked ? '当前不可保存' : p.hint}
                        >
                          <span className="ik-profile__label">
                            {p.label}
                            {active ? <span className="ik-profile__current">当前</span> : null}
                            {pending ? <Spinner label="切换中…" /> : null}
                          </span>
                          <span className="ik-profile__hint">{p.hint}</span>
                        </button>
                      );
                    })}
                  </div>
                  {data.profile === 'partial' ? (
                    <div className="ik-small ik-muted" style={{ marginTop: 10 }}>当前是自定义组合；选择任一方案会覆盖对应开关。</div>
                  ) : null}
                </Card>

                {CONFIG_GROUPS.map((group) => {
                  const fields = CONFIG_FIELDS.filter((f) => f.group === group.id);
                  if (fields.length === 0) return null;
                  return (
                    <Card key={group.id} title={group.title} subtitle={group.hint} subtitleVisible>
                      <div className="ik-settings__group">
                        {fields.map((f) => {
                          const tip = `${f.key}${f.type === 'number' ? ` · 范围 ${f.min}–${f.max}` : ''}`;
                          if (f.type === 'boolean') {
                            const checked = draft[f.key] === true;
                            return (
                              <div className="ik-toggle-row" key={f.key} title={tip}>
                                <div className="ik-toggle-row__text">
                                  <div className="ik-toggle-row__label">{f.label}</div>
                                  <div className="ik-toggle-row__hint">{f.hint}</div>
                                </div>
                                <div className="ik-toggle-row__control">
                                  <button
                                    type="button"
                                    className="ik-switch-btn"
                                    role="switch"
                                    aria-checked={checked}
                                    aria-label={f.label}
                                    disabled={!draft || Boolean(busy)}
                                    onClick={() => setField(f.key, !checked)}
                                  />
                                </div>
                              </div>
                            );
                          }
                          if (f.type === 'enum') {
                            return (
                              <div className="ik-toggle-row" key={f.key} title={tip}>
                                <div className="ik-toggle-row__text">
                                  <div className="ik-toggle-row__label">{f.label}</div>
                                  <div className="ik-toggle-row__hint">{f.hint}</div>
                                </div>
                                <div className="ik-toggle-row__control">
                                  <select className="ik-input ik-input--sm" value={draft ? draft[f.key] : ''} disabled={!draft || Boolean(busy)} onChange={(e) => setField(f.key, e.target.value)} aria-label={f.label}>
                                    {f.values.map((v) => <option key={v} value={v}>{f.valueLabels && f.valueLabels[v] ? f.valueLabels[v] : v}</option>)}
                                  </select>
                                </div>
                              </div>
                            );
                          }
                          if (f.type === 'string') {
                            const items = f.optionsFrom === 'genres' ? genreItems : null;
                            const currentVal = draft ? draft[f.key] : '';
                            return (
                              <div className="ik-toggle-row" key={f.key} title={tip}>
                                <div className="ik-toggle-row__text">
                                  <div className="ik-toggle-row__label">{f.label}</div>
                                  <div className="ik-toggle-row__hint">{f.hint}</div>
                                </div>
                                <div className="ik-toggle-row__control">
                                  {items ? (
                                    <select className="ik-input ik-input--sm" value={currentVal} disabled={!draft || Boolean(busy)} onChange={(e) => setField(f.key, e.target.value)} aria-label={f.label}>
                                      <option value="">自动（读取 story.md）</option>
                                      {items.map((name) => <option key={name} value={name}>{name}</option>)}
                                      {currentVal && !items.includes(currentVal) ? <option value={currentVal}>{currentVal}（本机未安装）</option> : null}
                                    </select>
                                  ) : (
                                    <input className="ik-input ik-input--sm" type="text" value={currentVal} disabled={!draft || Boolean(busy)} onChange={(e) => setField(f.key, e.target.value)} aria-label={f.label} maxLength={f.maxLength || 64} />
                                  )}
                                </div>
                              </div>
                            );
                          }
                          const liveError = fieldErrors[f.key] || (diff.errors.find((e) => e.key === f.key) || {}).message;
                          return (
                            <div className="ik-number-row" key={f.key} title={tip}>
                              <div className="ik-number-row__text">
                                <div className="ik-number-row__label">{f.label}</div>
                                <div className="ik-number-row__hint">{f.hint}</div>
                              </div>
                              <div>
                                <input
                                  className={cls('ik-input', liveError && 'ik-input--invalid')}
                                  type="number"
                                  min={f.min}
                                  max={f.max}
                                  step={f.integer ? 1 : (f.step || 'any')}
                                  inputMode={f.integer ? 'numeric' : 'decimal'}
                                  value={draft ? draft[f.key] : ''}
                                  disabled={!draft || Boolean(busy)}
                                  onChange={(e) => setField(f.key, e.target.value)}
                                  aria-label={f.label}
                                  aria-invalid={liveError ? 'true' : undefined}
                                />
                                {liveError ? <div className="ik-field__error" role="alert">{liveError}</div> : null}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </Card>
                  );
                })}

                <Details summary="配置文件与只读边界">
                  <div className="ik-col">
                    <KV
                      rows={[
                        ['配置文件', <span className="ik-mono ik-break">{data.file || '—'}</span>],
                        ['状态', data.exists ? <Pill tone="success">已存在</Pill> : <Pill tone="info">保存时创建</Pill>],
                        ['文件校验值', <span className="ik-mono" title={data.sha256 || ''}>{formatSha(data.sha256)}</span>],
                        ['当前方案', data.profileLabel || data.profile || '—'],
                        ['项目根目录', base.root ? <span className="ik-mono ik-break">{String(base.root)}</span> : '—'],
                        ['正文目录', base.proseDir ? <span className="ik-mono">{String(base.proseDir)}</span> : '—'],
                        ['扫描深度', base.maxDepth != null ? String(base.maxDepth) : '—'],
                        ['故事项目', storyOk ? '是' : '否'],
                      ]}
                    />
                    <div className="ik-row">
                      <CopyButton text={data.file || ''} label="复制配置路径" />
                    </div>
                  </div>
                </Details>

                <div className="ik-savebar">
                  <div className="ik-col ik-col--tight" style={{ flex: '1 1 260px' }}>
                    <div className="ik-savebar__state">
                      {dirty ? `${dirtyCount} 项未保存` : '没有改动'}
                      {conflict ? <span className="ik-tone-warn"> · 存在外部修改冲突</span> : null}
                      {parseError ? <span className="ik-tone-danger"> · 配置文件损坏</span> : null}
                    </div>
                    {dirty && diff.ok && patchKeys(diff.patch).length > 0 ? (
                      <div className="ik-change-list">
                        {patchKeys(diff.patch).map((k) => {
                          const f = FIELD_BY_KEY[k];
                          const raw = base[k];
                          const next = diff.patch[k];
                          const show = (v) => (typeof v === 'boolean' ? (v ? '开启' : '关闭') : (f && f.valueLabels && f.valueLabels[v]) || String(v));
                          return <span key={k} className="ik-change">{f ? f.label : k}：{show(raw)} → {show(next)}</span>;
                        })}
                      </div>
                    ) : null}
                    {dirty && diff.errors.length > 0 ? (
                      <div className="ik-change-list">
                        {diff.errors.map((e) => <span key={e.key} className="ik-change ik-change--error">{e.label}：{e.message}</span>)}
                      </div>
                    ) : null}
                  </div>
                  <div className="ik-row">
                    <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={resetDraft} disabled={!dirty || Boolean(busy)}>放弃修改</button>
                    <button type="button" className="ik-btn ik-btn--sm ik-btn--primary" onClick={savePatch} disabled={!dirty || !diff.ok || Boolean(busy) || !storyOk || parseError || conflict}>
                      {busy === 'save' ? '保存中…' : '保存修改'}
                    </button>
                  </div>
                </div>
              </>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

export default SettingsPage;
