import { useCallback, useEffect, useRef, useState } from 'react';
import { BridgeError, toBridgeError } from '../logic/bridge.js';
import {
  useBridgeQuery, useRun, Card, Stat, Banner, ErrorBanner, Empty, Pre, Details, Pill, Spinner, Loading, KV, CopyButton,
} from './Common.jsx';
import {
  joinProjectPath, basename, relativeWithin, parentDir, outlineKindOf, formatBytes, formatTime, safePromptText, isSafeRelativePath,
} from '../logic/paths.js';
import { findingGateInfo } from '../logic/state.js';
import { appActions } from '../logic/nav.js';
import { ProposalInbox } from './ProposalInbox.jsx';

const BROWSE_DIRS = ['大纲', '设定', 'characters', 'chapters', '正文', 'plot', 'continuity', '参考资料', '.inkwell/staging', '.inkwell/candidates'];
const PREVIEW_LIMIT = 400;

function missingStageInfo(report) {
  const cov = report && report.coverage;
  return cov && Array.isArray(cov.missing) ? cov.missing : [];
}

function StructureFindings({ findings }) {
  const list = Array.isArray(findings) ? findings : [];
  if (list.length === 0) return <Empty title="没有结构问题">没有未声明的阶段或非法阶段卡。</Empty>;
  return (
    <div className="ik-findings">
      {list.map((f, i) => {
        const g = findingGateInfo(f && f.gate);
        return (
          <div className={`ik-finding ik-finding--${(f && f.gate) || 'advisory'}`} key={`${(f && f.ruleId) || 'sf'}-${i}`}>
            <div className="ik-finding__head">
              <Pill tone={g.tone}>{g.label}</Pill>
              <span className="ik-finding__rule">{(f && f.ruleId) || 'RULE'}</span>
            </div>
            <div className="ik-finding__issue">{(f && (f.issue || f.message)) || '（无问题描述）'}</div>
            {f && f.fix ? <div className="ik-finding__fix">建议：{f.fix}</div> : null}
            {f && (f.location || f.evidence) ? <div className="ik-finding__where">{[f.location, f.evidence].filter(Boolean).join(' · ')}</div> : null}
          </div>
        );
      })}
    </div>
  );
}

function normalizeBrowseDir(raw) {
  const s = String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!s) return '';
  return (BROWSE_DIRS.includes(s) || BROWSE_DIRS.some((d) => s.startsWith(`${d}/`))) ? s : '';
}

function normalizeBrowseFile(raw) {
  const s = String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!s || !isSafeRelativePath(s)) return '';
  return s;
}

export function StructurePage({ remote, sessionId, shell, refreshShell, params }) {
  const [dir, setDir] = useState(() => normalizeBrowseDir(params && params.dir) || '大纲');
  const autoOpenedRef = useRef('');
  const [requiredMode, setRequiredMode] = useState('config');
  const [selected, setSelected] = useState('');
  const [preview, setPreview] = useState(null);
  const [insertMsg, setInsertMsg] = useState(null);

  const structureReq = requiredMode === 'config' ? { op: 'structure' } : { op: 'structure', required: requiredMode === 'required' };
  const structureQ = useBridgeQuery(remote, sessionId, structureReq);
  const filesQ = useBridgeQuery(remote, sessionId, { op: 'files.list', dir }, { enabled: Boolean(shell.storyOk) });
  const act = useRun();
  const busy = act.busyKey;

  const report = structureQ.data && structureQ.data.report;
  const heroStages = structureQ.data && Array.isArray(structureQ.data.heroStages) ? structureQ.data.heroStages : [];
  const entries = filesQ.data && Array.isArray(filesQ.data.entries) ? filesQ.data.entries : [];
  const entriesSorted = entries.slice().sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return String(a.name).localeCompare(String(b.name));
  });

  const resetPreview = () => { setSelected(''); setPreview(null); setInsertMsg(null); act.clearError(); };
  const changeDir = (next) => { setDir(next); resetPreview(); };

  // 来自其它页面（如成书阅读「查看源文件」）的深链：切换目录并自动打开指定文件一次。
  const paramDir = normalizeBrowseDir(params && params.dir);
  const paramFile = normalizeBrowseFile(params && params.file);
  useEffect(() => {
    if (!paramFile && !paramDir) return;
    const targetDir = paramDir || normalizeBrowseDir(parentDir(paramFile));
    if (targetDir && targetDir !== dir) changeDir(targetDir);
  }, [paramDir, paramFile, dir]);
  useEffect(() => {
    if (!paramFile || !filesQ.data) return;
    const targetDir = paramDir || normalizeBrowseDir(parentDir(paramFile));
    if (targetDir && dir !== targetDir) return;
    const tag = `${targetDir}|${paramFile}`;
    if (autoOpenedRef.current === tag) return;
    const hit = entries.find((e) => e.type !== 'directory' && e.relativePath === paramFile);
    if (!hit) return;
    autoOpenedRef.current = tag;
    openFile(paramFile);
  }, [paramDir, paramFile, dir, filesQ.data, entries]);
  const goUp = () => {
    const parent = parentDir(dir);
    if (BROWSE_DIRS.includes(parent) || BROWSE_DIRS.some((d) => parent.startsWith(`${d}/`))) changeDir(parent || '大纲');
  };

  const readWindow = useCallback(async (relPath, offset) => {
    const wf = remote && remote.workspaceFiles;
    if (!wf || typeof wf.read !== 'function') {
      throw new BridgeError('REMOTE_UNAVAILABLE', '宿主未提供 workspaceFiles 只读文件服务，无法预览文件内容');
    }
    let abs;
    try { abs = joinProjectPath(shell.projectRoot, relPath); } catch (err) { throw new BridgeError('PATH_DENIED', err.message); }
    let res;
    try {
      res = await wf.read(sessionId, { path: abs }, { offset, limit: PREVIEW_LIMIT });
    } catch (err) {
      throw toBridgeError(err);
    }
    if (!res || res.ok !== true) {
      const e = res && res.error;
      throw new BridgeError((e && e.code) || 'FILE_READ_FAILED', (e && e.message) || '读取文件失败');
    }
    return res.value;
  }, [remote, sessionId, shell.projectRoot]);

  const openFile = async (relPath) => {
    setSelected(relPath);
    setPreview(null);
    setInsertMsg(null);
    const value = await act.run('preview', () => readWindow(relPath, 1));
    if (value) setPreview({ ...value, relativePath: relPath, mtimeMs: (entries.find((e) => e.relativePath === relPath) || {}).mtimeMs });
  };

  const loadMore = async () => {
    if (!preview) return;
    const nextOffset = (Number(preview.offset) || 1) + (Number(preview.lines) || 0);
    const more = await act.run('more', () => readWindow(preview.relativePath, nextOffset));
    if (more) {
      setPreview((cur) => ({
        ...cur,
        text: `${cur.text || ''}${more.text || ''}`,
        offset: cur.offset,
        lines: (Number(cur.lines) || 0) + (Number(more.lines) || 0),
        eof: Boolean(more.eof),
        bytes: more.bytes ?? cur.bytes,
        version: more.version ?? cur.version,
      }));
    }
  };

  const insertRevisePrompt = async () => {
    if (!selected) return;
    const kind = outlineKindOf(selected);
    const root = safePromptText(shell.projectRoot || '', 260);
    const rel = safePromptText(selected, 200);
    let prompt;
    if (kind === 'outline') {
      prompt = `请以墨井架构师角色修订细纲 ${rel}（项目根：${root}）。先读取该文件、相关设定与阶段卡，遵循英雄之旅与细纲契约；完成后用 inkwell_submit_outline 提交修订，不要直接写入真相源文件。`;
    } else if (kind === 'setting') {
      prompt = `请以墨井设定/角色相关角色修订 ${rel}（项目根：${root}）。先读取现有设定与相关契约；完成后用 inkwell_submit_setting 提交修订，不要直接写受保护文件。`;
    } else {
      prompt = `请阅读项目 ${root} 中的 ${rel}，结合墨井的小说结构与当前章节任务给出具体的修订建议或后续行动；不要直接写入受保护文件。`;
    }
    const res = await appActions.insertPrompt(sessionId, prompt);
    const ok = Boolean(res && res.ok);
    setInsertMsg({ ok, message: ok ? '已填入当前会话输入框，确认或修改后手动发送。' : ((res && res.message) || '无法填入输入框，请检查会话状态。') });
  };

  const coveredOrders = new Set((report && Array.isArray(report.chapters) ? report.chapters : []).map((c) => c.order));
  const missingCount = report && report.coverage && Array.isArray(report.coverage.missing) ? report.coverage.missing.length : 0;
  const totalStages = report && report.coverage && Number(report.coverage.total) ? Number(report.coverage.total) : 12;
  const coveredCount = report && report.coverage && Number.isFinite(Number(report.coverage.covered)) ? Number(report.coverage.covered) : coveredOrders.size;
  const activeRoot = BROWSE_DIRS.find((d) => dir === d || dir.startsWith(`${d}/`)) || dir;

  return (
    <>
      <div className="ik-page-head">
        <h2>结构与设定</h2>
        <div className="ik-row">
          <button type="button" className="ik-btn ik-btn--sm" onClick={() => { structureQ.reload(); filesQ.reload(); }} disabled={structureQ.loading || filesQ.loading}>刷新</button>
        </div>
      </div>

      {!shell.storyOk ? (
        <Banner tone="warning" title="当前目录还不是墨井故事项目">请先初始化项目，或切换到已有故事的会话。</Banner>
      ) : null}

      {shell.storyOk ? <ProposalInbox remote={remote} sessionId={sessionId} shell={shell} refreshShell={refreshShell} /> : null}

      <Card
        title="英雄之旅结构"
        actions={(
          <div className="ik-seg" role="group" aria-label="阶段卡检查口径">
            <button type="button" className="ik-seg__btn" aria-pressed={requiredMode === 'config'} onClick={() => setRequiredMode('config')} title="按当前配置检查阶段卡">按配置</button>
            <button type="button" className="ik-seg__btn" aria-pressed={requiredMode === 'required'} onClick={() => setRequiredMode('required')} title="要求每章细纲都声明阶段卡">强制要求</button>
            <button type="button" className="ik-seg__btn" aria-pressed={requiredMode === 'optional'} onClick={() => setRequiredMode('optional')} title="缺失阶段卡时只提醒，不阻断">仅提醒</button>
          </div>
        )}
      >
        {structureQ.error ? <ErrorBanner error={structureQ.error} title="结构检查失败" onRetry={structureQ.reload} /> : null}
        {!structureQ.data && structureQ.loading ? <Loading label="正在检查结构…" /> : null}
        {structureQ.data && report ? (
          <div className="ik-col">
            <div className="ik-metrics ik-metrics--flat ik-grid--4">
              <Stat label="结构状态" value={report.ready ? '就绪' : '未就绪'} tone={report.ready ? 'good' : 'warn'} hint={report.required ? '按强制口径' : '按提醒口径'} small />
              <Stat label="细纲 / 已声明" value={`${report.total} / ${report.declared}`} hint={`无效 ${report.invalidDeclared} · 未声明 ${Array.isArray(report.undeclared) ? report.undeclared.length : 0}`} small />
              <Stat label="阶段覆盖" value={`${coveredCount}/${totalStages}`} hint={`还缺 ${missingCount} 个阶段`} tone={coveredCount >= totalStages ? 'good' : 'warn'} small />
              <Stat label="结构问题" value={Array.isArray(report.findings) ? report.findings.length : 0} hint={`阻断 ${Array.isArray(report.findings) ? report.findings.filter((f) => f && f.gate === 'blocking').length : 0}`} small />
            </div>

            {report.exists === false || report.total === 0 ? (
              <Empty title={report.exists === false ? '大纲目录不存在' : '还没有细纲文件'}>
                请在 <code className="ik-code">{report.outlineDir || '大纲'}</code> 中补齐细纲与阶段卡。
              </Empty>
            ) : null}

            <div className="ik-grid ik-grid--2" style={{ gap: 16 }}>
              <div className="ik-col">
                <span className="ik-section-label">英雄之旅 12 阶段</span>
                <div className="ik-hero-grid">
                  {heroStages.map((s) => {
                    const covered = coveredOrders.has(s.order);
                    return (
                      <div key={s.order} className={`ik-hero ${covered ? 'ik-hero--covered' : 'ik-hero--missing'}`}>
                        <span className="ik-hero__order">{String(s.order).padStart(2, '0')}{s.act != null ? ` · 第${s.act}幕` : ''}</span>
                        <span className="ik-hero__label">{s.label}</span>
                        <span className="ik-hero__state">{covered ? '已覆盖' : '未覆盖'}</span>
                      </div>
                    );
                  })}
                </div>
                {report.coverage && report.coverage.regressions && report.coverage.regressions.length > 0 ? (
                  <Banner tone="warning" title="阶段顺序倒序（非刻意倒序）">
                    {report.coverage.regressions.map((r, i) => `阶段 ${r.from}→${r.to}`).join('；')}
                  </Banner>
                ) : null}
                {report.coverage && report.coverage.byTrack && Object.keys(report.coverage.byTrack).filter((k) => k !== 'main').length > 0 ? (
                  <div className="ik-row ik-small ik-muted">
                    <span>其它轨道：</span>
                    {Object.entries(report.coverage.byTrack).filter(([k]) => k !== 'main').map(([track, info]) => (
                      <span key={track}><code className="ik-code">{track}</code> {info && info.covered}/{info && info.total}</span>
                    ))}
                  </div>
                ) : null}
                {missingStageInfo(report).length > 0 ? (
                  <div className="ik-small ik-muted ik-break">缺少：{missingStageInfo(report).map((m) => m.label || m.id || m.order).join('、')}</div>
                ) : null}
              </div>

              <div className="ik-col">
                <span className="ik-section-label">细纲阶段卡与发现</span>
                {Array.isArray(report.chapters) && report.chapters.length > 0 ? (
                  <div className="ik-table-wrap">
                    <table className="ik-table ik-table--compact">
                      <thead><tr><th>章</th><th>文件</th><th>阶段</th><th>轨道</th><th>发现</th></tr></thead>
                      <tbody>
                        {report.chapters.map((c, i) => (
                          <tr key={`${c.relFile || c.file || 'ch'}-${i}`}>
                            <td className="ik-nowrap">{c.chapter != null ? `第 ${c.chapter} 章` : '—'}</td>
                            <td className="ik-mono ik-break">{c.relFile || c.file || '—'}</td>
                            <td>{c.order != null ? `${c.order} · ` : ''}{c.label || c.stage || '—'}{c.actLabel || c.act ? `（第${c.actLabel || c.act}幕）` : ''}</td>
                            <td>{c.track || 'main'}{c.regression ? '（倒序）' : ''}</td>
                            <td>{Array.isArray(c.findings) && c.findings.length > 0 ? <Pill tone="warning">{c.findings.length} 条</Pill> : <span className="ik-dim">—</span>}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : <span className="ik-small ik-muted">尚无阶段卡。</span>}

                {Array.isArray(report.invalidItems) && report.invalidItems.length > 0 ? (
                  <Details summary={`非法阶段卡（${report.invalidItems.length}）`}>
                    <div className="ik-list">
                      {report.invalidItems.map((item, i) => (
                        <div className="ik-item ik-item--muted" key={`${item.relFile || item.file || 'bad'}-${i}`}>
                          <div className="ik-item__head"><Pill tone="danger">无效</Pill><span className="ik-item__title">{item.relFile || item.file || '未知文件'}</span><span className="ik-xs ik-dim">{item.reason || ''}</span></div>
                          {Array.isArray(item.findings) && item.findings.length > 0 ? <StructureFindings findings={item.findings} /> : null}
                        </div>
                      ))}
                    </div>
                  </Details>
                ) : null}

                {Array.isArray(report.undeclared) && report.undeclared.length > 0 ? (
                  <div className="ik-item ik-item--muted">
                    <div className="ik-item__head"><Pill tone="warning">未声明阶段</Pill><span className="ik-item__title">{report.undeclared.length} 个细纲</span></div>
                    <div className="ik-item__meta">
                      {report.undeclared.map((u, i) => <span key={`${u.relFile || u.file || 'u'}-${i}`} className="ik-mono">{u.relFile || u.file || '未知文件'}</span>)}
                    </div>
                  </div>
                ) : null}

                {Array.isArray(report.findings) && report.findings.length > 0 ? (
                  <Details summary={`结构发现（${report.findings.length}）`}>
                    <StructureFindings findings={report.findings} />
                  </Details>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
      </Card>

      <div className="ik-split">
        <div className="ik-split__side">
          <Card
            title="项目文件"
            actions={<button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={filesQ.reload} disabled={filesQ.loading}>刷新</button>}
          >
            <div className="ik-dir-bar">
              <select
                className="ik-select ik-input--sm"
                aria-label="切换目录"
                value={activeRoot}
                onChange={(e) => changeDir(e.target.value)}
              >
                {BROWSE_DIRS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
              {parentDir(dir) && (BROWSE_DIRS.includes(parentDir(dir)) || BROWSE_DIRS.some((d) => parentDir(dir).startsWith(`${d}/`))) ? (
                <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={goUp}>上一级</button>
              ) : null}
            </div>
            <div className="ik-dir-path ik-mono ik-break" title={dir}>{dir}/</div>
            {filesQ.error ? <ErrorBanner error={filesQ.error} title="读取目录失败" onRetry={filesQ.reload} /> : null}
            {filesQ.loading && !filesQ.data ? <Spinner label="读取目录中…" /> : null}
            {filesQ.data ? (
              filesQ.data.exists === false ? (
                <Empty title="目录不存在">尚未创建 <code className="ik-code">{dir}</code>。</Empty>
              ) : entriesSorted.length === 0 ? (
                <Empty title="目录为空" />
              ) : (
                <div className="ik-tree" role="tree">
                  {parentDir(dir) && (BROWSE_DIRS.includes(parentDir(dir)) || BROWSE_DIRS.some((d) => parentDir(dir).startsWith(`${d}/`))) ? (
                    <button type="button" className="ik-tile" onClick={goUp}><span className="ik-tile__icon" aria-hidden="true">↑</span><span className="ik-tile__name">..</span><span className="ik-tile__meta">上一级</span></button>
                  ) : null}
                  {entriesSorted.map((e) => {
                    const isDir = e.type === 'directory';
                    const active = !isDir && selected === e.relativePath;
                    return (
                      <button
                        key={e.relativePath}
                        type="button"
                        className="ik-tile"
                        aria-current={active ? 'true' : undefined}
                        title={e.relativePath}
                        onClick={() => (isDir ? changeDir(e.relativePath) : openFile(e.relativePath))}
                      >
                        <span className="ik-tile__icon" aria-hidden="true">{isDir ? '▸' : '·'}</span>
                        <span className="ik-tile__name">{e.name}</span>
                        <span className="ik-tile__meta">{isDir ? '目录' : formatTime(e.mtimeMs)}</span>
                      </button>
                    );
                  })}
                </div>
              )
            ) : null}
          </Card>
        </div>

        <Card
          title={selected ? basename(selected) : '文件预览'}
          actions={selected ? (
            <>
              <button type="button" className="ik-btn ik-btn--sm ik-btn--soft" onClick={insertRevisePrompt} disabled={!preview} title="把修订要求填入当前会话输入框，不会自动发送">填入修订指令</button>
              {preview && preview.text ? <CopyButton text={preview.text} label="复制内容" /> : null}
              <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => openFile(selected)} disabled={busy === 'preview'}>重新读取</button>
            </>
          ) : null}
        >
          {selected ? (
            <div className="ik-col">
              <div className="ik-item__meta" title={preview && preview.version ? `版本 ${String(preview.version).slice(0, 12)}` : undefined}>
                <span className="ik-mono ik-break">{selected}</span>
                {preview && preview.mtimeMs ? <span>修改于 {formatTime(preview.mtimeMs)}</span> : null}
                {preview && preview.bytes != null ? <span>{formatBytes(preview.bytes)}</span> : null}
              </div>
              {insertMsg ? (
                <Banner
                  tone={insertMsg.ok ? 'success' : 'warning'}
                  title={insertMsg.ok ? '修订指令已填入输入框' : '未能填入修订指令'}
                  actions={insertMsg.ok ? <button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openConversation()}>切回对话</button> : null}
                >
                  {insertMsg.message}
                </Banner>
              ) : null}
              {act.error ? <ErrorBanner error={act.error} title="读取或处理失败" /> : null}
              {busy === 'preview' && !preview ? <Loading label="正在读取文件…" /> : null}
              {preview ? (
                <>
                  <Pre className="ik-pre--viewer">{preview.text || ''}</Pre>
                  <div className="ik-row ik-row--between">
                    <span className="ik-small ik-muted">
                      {preview.lines != null ? preview.lines : '—'} 行 · {preview.eof ? '已读完' : '还有更多'}
                    </span>
                    {!preview.eof ? (
                      <button type="button" className="ik-btn ik-btn--sm" onClick={loadMore} disabled={busy === 'more'}>{busy === 'more' ? '加载中…' : `继续读取 ${PREVIEW_LIMIT} 行`}</button>
                    ) : null}
                  </div>
                </>
              ) : (!busy && !act.error ? <Empty title="尚未读取">点击“重新读取”，或从左侧选择其它文件。</Empty> : null)}
            </div>
          ) : (
            <Empty title="选择左侧的文件开始预览" />
          )}
        </Card>
      </div>
    </>
  );
}

export default StructurePage;
