import { useState } from 'react';
import { nav, appActions } from '../logic/nav.js';
import { callBridge, bridgeErrorText } from '../logic/bridge.js';
import { useBridgeQuery, useRun, Card, Stat, Banner, ErrorBanner, Empty, Pre, Details, KV, Pill, Loading, Spinner, CopyButton, Field } from './Common.jsx';
import { formatTime } from '../logic/paths.js';
import { statusInfo, verdictInfo } from '../logic/state.js';
import { FIELD_BY_KEY } from '../logic/config-model.js';

function TitleCount({ value }) {
  return value > 0 ? <span className="ik-count">{value}</span> : null;
}

function InitProjectForm({ remote, sessionId, shell, refreshShell }) {
  const [title, setTitle] = useState('');
  const [dirName, setDirName] = useState('');
  const [parentDir, setParentDir] = useState('');
  const [subGenre, setSubGenre] = useState('');
  const [result, setResult] = useState(null);
  const genresQ = useBridgeQuery(remote, sessionId, { op: 'genres' }, { enabled: Boolean(sessionId) });
  const genreItems = genresQ.data && Array.isArray(genresQ.data.items) ? genresQ.data.items : [];
  const act = useRun();
  const submit = async () => {
    if (!title.trim()) { act.setError(new Error('请填写书名')); return; }
    const data = await act.run('project.init', () => callBridge(remote, sessionId, {
      op: 'project.init', title: title.trim(),
      ...(subGenre ? { subGenre } : {}),
      ...(dirName.trim() ? { dir: dirName.trim() } : {}),
      ...(parentDir.trim() ? { parentDir: parentDir.trim() } : {}),
    }));
    if (data) { setResult(data); refreshShell(); }
  };
  return (
    <Card title="开书">
      <div className="ik-form-grid">
        <Field label="书名" hint="中文书名可用；story id 会自动生成 ASCII 标识" htmlFor="ik-init-title">
          <input id="ik-init-title" aria-label="书名" className="ik-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：青石渡口" maxLength={120} />
        </Field>
        <Field label="题材样式（可选）" hint="写入 story.md 的 sub-genre，用于选题材语感包" htmlFor="ik-init-subgenre">
          <select id="ik-init-subgenre" aria-label="题材样式" className="ik-input" value={subGenre} onChange={(e) => setSubGenre(e.target.value)}>
            <option value="">自动（通用长篇）</option>
            {genreItems.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        </Field>
        <Field label="目录名（可选）" hint="留空则按书名生成" htmlFor="ik-init-dir">
          <input id="ik-init-dir" aria-label="目录名" className="ik-input" value={dirName} onChange={(e) => setDirName(e.target.value)} placeholder="留空自动命名" maxLength={80} />
        </Field>
        <Field label="父目录（可选）" hint={`留空默认放在当前项目同级：${shell.projectRoot ? shell.projectRoot.replace(/[\\/][^\\/]+$/, '') : '当前工作区'}`} htmlFor="ik-init-parent">
          <input id="ik-init-parent" aria-label="父目录" className="ik-input" value={parentDir} onChange={(e) => setParentDir(e.target.value)} placeholder="绝对路径" spellCheck="false" />
        </Field>
      </div>
      <div className="ik-row">
        <button type="button" className="ik-btn ik-btn--primary" onClick={submit} disabled={Boolean(act.busyKey) || !title.trim()}>
          {act.busyKey === 'project.init' ? <Spinner label="开书中…" /> : '初始化新书'}
        </button>
        {result ? <CopyButton text={result.dir} label="复制项目路径" /> : null}
      </div>
      {act.error ? <ErrorBanner error={act.error} onRetry={submit} /> : null}
      {result ? (
        <Banner tone="success" title={`已开书：${result.title || title.trim()}`}>
          <div>项目目录：<span className="ik-mono">{result.dir}</span>{result.storyId ? ` · story id：${result.storyId}` : ''}</div>
          <div className="ik-small ik-muted">在该目录打开新的 DSH 会话即可使用墨井工作台。</div>
        </Banner>
      ) : null}
    </Card>
  );
}

export function OverviewPage({ remote, sessionId, shell, overview, refreshShell }) {
  const doctorQ = useBridgeQuery(remote, sessionId, { op: 'doctor' }, { enabled: Boolean(shell.storyOk) });
  const d = doctorQ.data;
  const report = d && d.report;
  const cfg = shell.config || {};
  const collab = cfg.collaborationMode ? (FIELD_BY_KEY.collaborationMode.valueLabels[cfg.collaborationMode] || cfg.collaborationMode) : '—';

  const envRows = [];
  if (report) {
    if (report.storyCli) {
      const sc = report.storyCli;
      const pathText = sc.path || sc.cliPath || sc.command || '';
      const ver = sc.version ? `v${String(sc.version).replace(/^v/, '')}` : '';
      envRows.push(['story CLI', [pathText, ver].filter(Boolean).join(' · ') || '见体检报告']);
    }
    if (report.gateScripts) {
      const files = Array.isArray(report.gateScripts.files) ? report.gateScripts.files : [];
      envRows.push(['门禁脚本', report.gateScripts.allPresent ? `齐全（${files.length}）` : `缺失 ${files.filter((f) => f && f.present === false).length} 个`]);
    }
    envRows.push(['项目目录', report.projectRoot || shell.projectRoot]);
    envRows.push(['故事项目', report.isStoryProject ? '已初始化' : '未初始化']);
    envRows.push(['配置文件', report.config && report.config.configFile]);
  }

  return (
    <>
      <div className="ik-page-head">
        <h2>总览</h2>
      </div>

      {!shell.storyOk ? (
        <InitProjectForm remote={remote} sessionId={sessionId} shell={shell} refreshShell={refreshShell} />
      ) : null}

      {overview ? (
        <>
          <div className="ik-metrics ik-grid--4">
            <Stat label="作品" value={overview.title || '未命名作品'} hint={shell.storyOk ? 'story.md' : '尚未初始化'} />
            <Stat label="生效章节" value={overview.chapters.length} hint="chapters/" />
            <Stat label="待放行候选" value={overview.candidates.length} tone={overview.candidates.length > 0 ? 'warn' : undefined} />
            <Stat label="待裁决提案" value={overview.pendingProposals} tone={overview.pendingProposals > 0 ? 'warn' : undefined} />
          </div>

          {shell.storyOk ? (
          <Card
            title="体检"
            actions={(
              <button type="button" className="ik-btn ik-btn--sm" onClick={doctorQ.reload} disabled={doctorQ.loading}>
                {doctorQ.loading ? <Spinner label="体检中…" /> : '重新体检'}
              </button>
            )}
          >
            {doctorQ.error ? <ErrorBanner error={doctorQ.error} onRetry={doctorQ.reload} /> : null}
            {!d && doctorQ.loading ? <Loading label="正在运行墨井体检…" /> : null}
            {d && report ? (
              <div className="ik-col">
                <div className="ik-metrics ik-metrics--flat ik-grid--3">
                  <Stat
                    label="体检结论"
                    value={d.healthy ? '健康' : '需关注'}
                    hint={report.at ? `检查于 ${formatTime(report.at)}` : undefined}
                    tone={d.healthy ? 'good' : 'bad'}
                  />
                  <Stat
                    label="角色契约"
                    value={`${report.contracts.passed}/${report.contracts.total}`}
                    hint={report.contracts.failed.length > 0 ? `${report.contracts.failed.length} 个角色未通过` : '全部通过'}
                    tone={report.contracts.failed.length === 0 ? 'good' : 'bad'}
                  />
                  <Stat
                    label="结构"
                    value={report.structure ? (report.structure.ready ? '就绪' : '待处理') : '—'}
                    hint={report.structure ? `覆盖 ${report.structure.covered}/12 · 缺失 ${report.structure.missingStages} · 阻断 ${report.structure.blocking}` : '非故事项目'}
                    tone={report.structure ? (report.structure.ready ? 'good' : 'warn') : undefined}
                  />
                  <Stat
                    label="账本镜像"
                    value={report.ledger.mirrorConsistent ? '一致' : (report.ledger.mirrorReason === 'missing-mirror' ? '待生成' : '有差异')}
                    hint={`版本 ${report.ledger.corrupt ? '不可信' : report.ledger.revision}${report.ledger.mirrorReason === 'missing-mirror' ? ' · 新书正常，首次提交后生成镜像' : ''}`}
                    tone={report.ledger.corrupt ? 'bad' : (report.ledger.mirrorConsistent ? 'good' : (report.ledger.mirrorReason === 'missing-mirror' ? undefined : 'warn'))}
                  />
                  <Stat label="有效放行凭据" value={report.acks} hint={report.acksCorrupt ? '凭据库损坏' : '墨井/audit/acks.json'} tone={report.acksCorrupt ? 'bad' : undefined} />
                  <Stat label="章节 / 角色" value={`${report.chapters} / ${report.characters}`} hint="生效稿与角色卡" />
                </div>

                {Array.isArray(d.warnings) && d.warnings.length > 0 ? (
                  <div className="ik-stack">
                    {d.warnings.map((w, i) => <Banner key={i} tone="warning" title="体检警告">{String(w)}</Banner>)}
                  </div>
                ) : null}

                {report.contracts.failed.length > 0 ? (
                  <Details summary={`未通过的角色契约（${report.contracts.failed.length}）`} open={report.contracts.failed.length > 0}>
                    <div className="ik-list">
                      {report.contracts.failed.map((c) => (
                        <div className="ik-item ik-item--muted" key={c.role || `contract-${report.contracts.failed.indexOf(c)}`}>
                          <div className="ik-item__head"><Pill tone="danger">未通过</Pill><span className="ik-item__title">{c.role || '未知角色'}</span></div>
                          {Array.isArray(c.errors) && c.errors.length > 0 ? (
                            <ul style={{ margin: '2px 0 0', paddingLeft: 18 }}>
                              {c.errors.map((e, i) => <li key={i} className="ik-small">{String(e)}</li>)}
                            </ul>
                          ) : <span className="ik-item__body">无详细错误信息</span>}
                        </div>
                      ))}
                    </div>
                  </Details>
                ) : null}

                <div className="ik-details-row">
                  <Details summary="运行环境">
                    <KV rows={envRows} />
                  </Details>
                  <Details summary="完整体检报告">
                    <div className="ik-row" style={{ marginBottom: 8 }}>
                      <span className="ik-spacer" />
                      {d.text ? <CopyButton text={d.text} label="复制报告" /> : null}
                    </div>
                    {d.text ? <Pre tall>{d.text}</Pre> : <Empty title="没有可显示的体检文本" />}
                  </Details>
                </div>
              </div>
            ) : null}
          </Card>
          ) : null}

          <div className="ik-grid ik-grid--wide">
            <Card title={<>待放行候选<TitleCount value={overview.candidates.length} /></>}>
              {overview.candidates.length === 0 ? (
                <Empty title="暂无待放行候选">在「章节流水线」提交草稿后，候选会出现在这里。</Empty>
              ) : (
                <div className="ik-table-wrap">
                  <table className="ik-table">
                    <thead>
                      <tr><th>章节</th><th>候选</th><th>判定</th><th>发现</th><th>更新时间</th><th /></tr>
                    </thead>
                    <tbody>
                      {overview.candidates.map((c) => (
                        <tr key={c.candidateId}>
                          <td className="ik-nowrap">第 {c.chapter} 章</td>
                          <td><span className="ik-mono">{c.candidateId}</span></td>
                          <td><Pill tone={verdictInfo(c.verdict).tone}>{verdictInfo(c.verdict).label}</Pill></td>
                          <td>{c.findings} 条</td>
                          <td className="ik-nowrap ik-small ik-muted">{formatTime(c.updatedAt || c.createdAt)}</td>
                          <td style={{ textAlign: 'right' }}>
                            <button type="button" className="ik-btn ik-btn--sm" onClick={() => nav.setTab('pipeline', { chapter: c.chapter, candidateId: c.candidateId })}>去处理</button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>

            <Card
              title={<>写作配置{cfg.profileLabel ? <span className="ik-title-note">{cfg.profileLabel}</span> : null}</>}
              actions={<button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => appActions.openSettings()}>修改</button>}
            >
              {shell.config ? (
                <div className="ik-config-grid">
                  <div className="ik-config-item"><span>协作模式</span><strong>{collab}</strong></div>
                  <div className="ik-config-item"><span>严格模式</span><strong className={cfg.strict ? 'ik-tone-warn' : undefined}>{cfg.strict ? '开启' : '关闭'}</strong></div>
                  <div className="ik-config-item"><span>阶段卡</span><strong>{cfg.heroJourneyRequired ? '强制' : '仅提醒'}</strong></div>
                  <div className="ik-config-item"><span>细纲契约</span><strong>{cfg.outlineContractStrict ? '阻断' : '仅提醒'}</strong></div>
                  <div className="ik-config-item"><span>任务包预算</span><strong>{cfg.taskPackBudgetTokens ?? '—'} tokens</strong></div>
                  <div className="ik-config-item"><span>最大并行</span><strong>{cfg.maxParallel ?? '—'}</strong></div>
                  <div className="ik-config-item"><span>放行有效期</span><strong>{cfg.ackTtlHours ?? '—'} 小时</strong></div>
                  <div className="ik-config-item"><span>最大阶段跨越</span><strong>{cfg.heroMaxStageJump ?? '—'}</strong></div>
                </div>
              ) : (
                <Banner tone="danger" title="配置无法加载">{shell.configError || '请检查 墨井/config.json'}</Banner>
              )}
            </Card>
          </div>

          <Card title={<>最近运行<TitleCount value={overview.runs.length} /></>}>
            {overview.runs.length === 0 ? (
              <Empty title="暂无运行记录" />
            ) : (
              <div className="ik-table-wrap">
                <table className="ik-table">
                  <thead>
                    <tr><th>运行</th><th>章节</th><th>状态</th><th>模式</th><th>候选</th><th>更新时间</th></tr>
                  </thead>
                  <tbody>
                    {overview.runs.map((r) => (
                      <tr key={r.runId}>
                        <td className="ik-mono">{r.runId}</td>
                        <td className="ik-nowrap">{r.chapter != null ? `第 ${r.chapter} 章` : '—'}</td>
                        <td><Pill tone={statusInfo(r.state).tone}>{statusInfo(r.state).label}</Pill></td>
                        <td>{r.mode === 'revision' ? '修订' : (r.mode === 'append' ? '续写' : (r.mode || '—'))}</td>
                        <td className="ik-mono">{r.candidateId || '—'}</td>
                        <td className="ik-nowrap ik-small ik-muted">{formatTime(r.updatedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      ) : (
        <Card title="概览">
          <Loading label="正在读取项目概览…" />
        </Card>
      )}
    </>
  );
}

export default OverviewPage;
