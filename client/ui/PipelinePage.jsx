import { useEffect, useState } from 'react';
import { callBridge, callAuthorAck, BridgeError, bridgeErrorText } from '../logic/bridge.js';
import {
  useBridgeQuery, useRun, Card, Stat, Banner, ErrorBanner, Empty, Pre, Details, KV, Pill, Spinner, Loading, cls, Field,
} from './Common.jsx';
import {
  verdictInfo, statusInfo, mergeGateSteps, countFindings, sortedFindings, findingGateInfo, findingLocation,
  parseChapter, nextChapterNumber, candidateLabel, isCommitAccepted, isRevisionConflict, commitHint, parseRuleList,
} from '../logic/state.js';
import { formatTime } from '../logic/paths.js';
import { formatSha } from '../logic/config-model.js';

function Stage({ num, title, desc, badge, actions, children }) {
  return (
    <section className="ik-card ik-stage">
      <div className="ik-stage__body">
        <div className="ik-row ik-row--between ik-row--top">
          <div className="ik-row ik-row--top" style={{ flex: '1 1 300px' }}>
            <span className="ik-stage__num" aria-hidden="true">{num}</span>
            <div className="ik-col ik-col--tight" style={{ minWidth: 0 }}>
              <h3 className="ik-card__title" title={desc}>
                {title}
                {badge ? <span className="ik-title-note">{badge}</span> : null}
              </h3>
            </div>
          </div>
          {actions ? <div className="ik-card__actions">{actions}</div> : null}
        </div>
        {children}
      </div>
    </section>
  );
}

function FindingsList({ findings }) {
  const list = sortedFindings(findings);
  if (!Array.isArray(findings) || findings.length === 0) {
    return <Empty title="没有发现" />;
  }
  return (
    <div className="ik-findings">
      {list.map((f, i) => {
        const g = findingGateInfo(f && f.gate);
        const where = findingLocation(f);
        return (
          <div className={cls('ik-finding', `ik-finding--${(f && f.gate) || 'advisory'}`)} key={`${(f && f.ruleId) || 'finding'}-${i}`}>
            <div className="ik-finding__head">
              <Pill tone={g.tone}>{g.label}</Pill>
              <span className="ik-finding__rule" title={[f && f.category, f && f.acked === true ? '已放行' : null].filter(Boolean).join(' · ')}>{(f && f.ruleId) || 'RULE'}</span>
            </div>
            <div className="ik-finding__issue">{(f && (f.issue || f.message)) || '（无问题描述）'}</div>
            {f && f.fix ? <div className="ik-finding__fix">建议：{f.fix}</div> : null}
            {where ? <div className="ik-finding__where">{where}</div> : null}
          </div>
        );
      })}
    </div>
  );
}

function modeOf(value) {
  return value === 'revision' ? 'revision' : 'append';
}

function pipelineDraftKey(shell, sessionId) {
  return `inkwell:pipeline-draft:${shell && shell.projectRoot ? shell.projectRoot : (sessionId || '')}`;
}
function readPipelineDraft(key) {
  try { return JSON.parse(sessionStorage.getItem(key) || '{}') || {}; } catch { return {}; }
}

export function PipelinePage({ remote, sessionId, shell, overview, refreshShell, params }) {
  const chapters = overview && Array.isArray(overview.chapters) ? overview.chapters : [];
  const candidates = overview && Array.isArray(overview.candidates) ? overview.candidates : [];
  const nextNo = nextChapterNumber(chapters);
  const draftKey = pipelineDraftKey(shell, sessionId);
  const initial = readPipelineDraft(draftKey);
  const bind = (setter, field) => (value) => {
    setter(value);
    try {
      const next = readPipelineDraft(draftKey);
      next[field] = value;
      sessionStorage.setItem(draftKey, JSON.stringify(next));
    } catch { /* 会话存储不可用时仅保留内存状态 */ }
  };

  const [chapterInput, setChapterInputRaw] = useState(params && params.chapter ? String(params.chapter) : (initial.chapterInput ?? ''));
  const setChapterInput = bind(setChapterInputRaw, 'chapterInput');
  const [chapterTouched, setChapterTouched] = useState(Boolean(params && params.chapter));
  const [mode, setModeRaw] = useState(initial.mode === 'revision' ? 'revision' : 'append');
  const setMode = bind(setModeRaw, 'mode');
  const [budgetInput, setBudgetInput] = useState(shell.config && shell.config.taskPackBudgetTokens ? String(shell.config.taskPackBudgetTokens) : '');
  const [stagingInput, setStagingInputRaw] = useState(initial.stagingInput ?? '');
  const setStagingInput = bind(setStagingInputRaw, 'stagingInput');
  const [candidateId, setCandidateIdRaw] = useState(params && params.candidateId ? params.candidateId : (initial.candidateId ?? ''));
  const setCandidateId = bind(setCandidateIdRaw, 'candidateId');
  const [forCommit, setForCommit] = useState(false);
  const [reason, setReasonRaw] = useState(initial.reason ?? '');
  const setReason = bind(setReasonRaw, 'reason');
  const [ackAll, setAckAllRaw] = useState(initial.ackAll !== false);
  const setAckAll = bind(setAckAllRaw, 'ackAll');
  const [rulesText, setRulesTextRaw] = useState(initial.rulesText ?? '');
  const setRulesText = bind(setRulesTextRaw, 'rulesText');
  const [expectedRevisionInput, setExpectedRevisionInputRaw] = useState(initial.expectedRevisionInput ?? (shell.ledger && !shell.ledger.corrupt ? String(shell.ledger.revision ?? '') : ''));
  const setExpectedRevisionInput = bind(setExpectedRevisionInputRaw, 'expectedRevisionInput');
  const [revTouched, setRevTouchedRaw] = useState(initial.revTouched === true);
  const setRevTouched = bind(setRevTouchedRaw, 'revTouched');
  const [summary, setSummaryRaw] = useState(initial.summary ?? '');
  const setSummary = bind(setSummaryRaw, 'summary');
  const [packRes, setPackRes] = useState(null);
  const [gateRes, setGateRes] = useState(null);
  const [submitRes, setSubmitRes] = useState(null);
  const [ackRes, setAckRes] = useState(null);
  const [commitRes, setCommitRes] = useState(null);

  const stagingQ = useBridgeQuery(remote, sessionId, { op: 'files.list', dir: '.inkwell/staging' }, { enabled: Boolean(shell.storyOk) });
  const act = useRun();
  const busy = act.busyKey;

  const storyOk = Boolean(shell.storyOk);
  const configBlocked = !shell.config || Boolean(shell.switching);
  const ledgerCorrupt = Boolean(shell.ledger && shell.ledger.corrupt);
  const acksCorrupt = Boolean(shell.acksCorrupt);
  const blockedReason = !storyOk ? '当前根目录还不是墨井项目' : (configBlocked ? '墨井配置无法加载' : '');

  useEffect(() => {
    if (!chapterTouched && !chapterInput && overview) setChapterInput(String(nextChapterNumber(chapters)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overview, chapterTouched, chapterInput]);

  useEffect(() => {
    if (params && params.candidateId) setCandidateId((cur) => cur || params.candidateId);
    if (params && params.chapter) { setChapterInput(String(params.chapter)); setChapterTouched(true); }
  }, [params && params.candidateId, params && params.chapter]);

  const stagingEntries = stagingQ.data && Array.isArray(stagingQ.data.entries)
    ? stagingQ.data.entries.filter((e) => e && e.type === 'file')
    : [];
  useEffect(() => {
    if (stagingInput) return;
    const md = stagingEntries.find((e) => /\.md$/i.test(e.name || '')) || stagingEntries[0];
    if (md && md.relativePath) setStagingInput(md.relativePath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stagingQ.data]);

  useEffect(() => {
    if (revTouched) return;
    if (shell.ledger && !shell.ledger.corrupt) setExpectedRevisionInput(String(shell.ledger.revision ?? ''));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shell.ledger && shell.ledger.revision, shell.ledger && shell.ledger.corrupt, revTouched]);

  const chapterNum = parseChapter(chapterInput);
  const selectedCandidate = candidates.find((c) => c.candidateId === candidateId) || null;
  const remainingUnacked = ackRes && ackRes.remainingUnacked !== undefined
    ? Number(ackRes.remainingUnacked)
    : (selectedCandidate ? Number(selectedCandidate.remainingUnacked) || 0 : 0);

  const refreshAfterMutation = () => {
    refreshShell();
    if (stagingQ && typeof stagingQ.reload === 'function') stagingQ.reload();
  };

  const errorWith = (message) => { act.setError(new BridgeError('UI_REQUEST_INVALID', message)); };

  const doPack = async () => {
    if (!chapterNum) { errorWith('章号必须是 ≥1 的整数'); return; }
    const budgetNum = Number(budgetInput);
    const data = await act.run('pack', () => callBridge(remote, sessionId, {
      op: 'pack', chapter: chapterNum, ...(Number.isFinite(budgetNum) && budgetNum > 0 ? { budgetTokens: Math.round(budgetNum) } : {}),
    }));
    if (data) setPackRes(data);
  };

  const doGate = async () => {
    if (!chapterNum) { errorWith('章号必须是 ≥1 的整数'); return; }
    if (!stagingInput.trim()) { errorWith('请先选择或填写待检查的草稿路径（相对项目根）'); return; }
    const data = await act.run('gate', () => callBridge(remote, sessionId, {
      op: 'gate', chapter: chapterNum, stagingPath: stagingInput.trim(), mode, forCommit,
    }));
    if (data) setGateRes(data);
  };

  const doSubmit = async () => {
    if (!chapterNum) { errorWith('章号必须是 ≥1 的整数'); return; }
    if (!stagingInput.trim()) { errorWith('请先选择或填写待提交的草稿路径（相对项目根）'); return; }
    const data = await act.run('submit', () => callBridge(remote, sessionId, {
      op: 'submit', chapter: chapterNum, stagingPath: stagingInput.trim(), mode,
    }));
    if (data) {
      setSubmitRes(data);
      if (data.candidateId) setCandidateId(data.candidateId);
      refreshAfterMutation();
    }
  };

  const doAck = async () => {
    if (!candidateId) { errorWith('请先选择要放行的候选'); return; }
    if (!reason.trim()) { errorWith('请填写放行理由'); return; }
    const ruleList = parseRuleList(rulesText);
    if (!ackAll && ruleList.length === 0) { errorWith('请至少填写一个规则 ID，或勾选“放行全部未放行项”'); return; }
    const data = await act.run('ack', () => callAuthorAck(remote, sessionId, {
      candidateId,
      reason: reason.trim(),
      all: ackAll,
      scope: 'chapter',
      ...(ackAll ? {} : { rules: ruleList }),
    }));
    if (data) {
      setAckRes(data);
      refreshAfterMutation();
    }
  };

  const doCommit = async () => {
    if (!candidateId) { errorWith('请选择要提交的候选'); return; }
    let expectedRevision;
    if (expectedRevisionInput.trim() !== '') {
      expectedRevision = Number(expectedRevisionInput.trim());
      if (!Number.isInteger(expectedRevision) || expectedRevision < 0) { errorWith('预期版本必须是不小于 0 的整数，留空则使用当前版本'); return; }
    }
    const data = await act.run('commit', () => callBridge(remote, sessionId, {
      op: 'commit', candidateId,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      ...(summary.trim() ? { summary: summary.trim() } : {}),
    }));
    if (data) {
      setCommitRes(data);
      if (isCommitAccepted(data)) {
        setCandidateId('');
        setReason('');
        setAckRes(null);
        setRevTouched(false);
        if (Number.isInteger(data.revision)) setExpectedRevisionInput(String(data.revision));
      }
      refreshAfterMutation();
    }
  };

  const applyChapter = (value, touched = true) => {
    setChapterInput(String(value));
    if (touched) setChapterTouched(true);
  };

  return (
    <>
      <div className="ik-page-head">
        <h2>章节流水线</h2>
        <div className="ik-row">
          <button type="button" className="ik-btn ik-btn--sm" onClick={refreshAfterMutation} disabled={Boolean(busy)}>刷新</button>
        </div>
      </div>

      {act.error ? <ErrorBanner error={act.error} title="操作未完成" /> : null}
      {blockedReason ? <Banner tone="warning" title="流水线暂不可用">{blockedReason}，请先修复配置或切换会话。</Banner> : null}
      {ledgerCorrupt ? <Banner tone="danger" title="账本损坏，放行与提交已停用">请先备份并修复 墨井/ledger/state.json。</Banner> : null}
      {acksCorrupt ? <Banner tone="warning" title="放行凭据库损坏，作者放行已停用">请先备份并修复 墨井/audit/acks.json。</Banner> : null}

      {!overview ? (
        <Card title="章节与候选"><Loading label="正在读取章节与候选…" /></Card>
      ) : (
        <>
          <div className="ik-metrics ik-grid--4">
            <Stat label="当前章" value={chapterNum ? `第 ${chapterNum} 章` : '未指定'} hint={chapterNum ? (chapters.some((c) => Number(c.fileNumber ?? c.number) === chapterNum) ? '已有生效稿' : `新章，默认第 ${nextNo} 章`) : '请输入不小于 1 的整数'} tone={chapterNum ? undefined : 'warn'} />
            <Stat label="已有章节" value={chapters.length} hint="生效稿" />
            <Stat label="待放行候选" value={candidates.length} tone={candidates.length > 0 ? 'warn' : undefined} />
            <Stat label="草稿文件" value={stagingEntries.length} hint=".inkwell/staging" />
          </div>

          <Stage
            num="1"
            title="装配任务包"
            desc="按依赖关系和预算生成本章写作任务包，不写入文件。"
            actions={(
              <button type="button" className="ik-btn ik-btn--primary" onClick={doPack} disabled={Boolean(busy) || configBlocked || !storyOk || !chapterNum}>
                {busy === 'pack' ? <Spinner label="装配中…" /> : '装配任务包'}
              </button>
            )}
          >
            <div className="ik-form-grid">
              <Field label="章号" hint={`默认下一章（第 ${nextNo} 章），也可点选下方已有章节`} htmlFor="ik-chapter-input">
                <input
                  id="ik-chapter-input"
                  className="ik-input ik-input--num"
                  type="number"
                  min="1"
                  step="1"
                  inputMode="numeric"
                  value={chapterInput}
                  placeholder={String(nextNo)}
                  onChange={(e) => applyChapter(e.target.value)}
                />
              </Field>
              <Field label="写作模式" hint="续写新章，或修订已有章节">
                <div className="ik-seg" role="group" aria-label="章节模式">
                  <button type="button" className="ik-seg__btn" aria-pressed={mode === 'append'} onClick={() => setMode('append')} title="续写下一章">续写</button>
                  <button type="button" className="ik-seg__btn" aria-pressed={mode === 'revision'} onClick={() => setMode('revision')} title="修订已有章节，不改变章节编号">修订</button>
                </div>
              </Field>
              <Field label="任务包预算（tokens）" hint="留空使用当前配置">
                <input
                  className="ik-input ik-input--num"
                  type="number"
                  min="500"
                  max="200000"
                  step="500"
                  inputMode="numeric"
                  value={budgetInput}
                  onChange={(e) => setBudgetInput(e.target.value)}
                  placeholder={shell.config ? String(shell.config.taskPackBudgetTokens ?? '') : '—'}
                />
              </Field>
            </div>
            {chapters.length > 0 ? (
              <div className="ik-chips" aria-label="已有章节">
                {chapters.map((c) => {
                  const n = Number(c.fileNumber ?? c.number);
                  return (
                    <button
                      key={c.id || c.name || n}
                      type="button"
                      className="ik-chip"
                      aria-pressed={chapterNum === n}
                      title={c.name || ''}
                      onClick={() => applyChapter(n)}
                    >
                      第 {n} 章 · {(c.title || c.name || '未命名').slice(0, 16)}
                    </button>
                  );
                })}
                <button type="button" className="ik-chip" aria-pressed={chapterNum === nextNo} onClick={() => applyChapter(nextNo)}>下一章 · 第 {nextNo} 章</button>
              </div>
            ) : null}
            {packRes ? (
              <div className="ik-result">
                <div className="ik-row">
                  <Pill tone={packRes.withinBudget ? 'success' : 'warning'}>{packRes.withinBudget ? '预算内' : '超出预算'}</Pill>
                  <span className="ik-small ik-muted">第 {packRes.chapter} 章 · {packRes.tokens} / {packRes.budget} tokens</span>
                </div>
                <div className="ik-progress" aria-label="token 预算使用比例">
                  <div
                    className={cls('ik-progress__fill', !packRes.withinBudget && 'ik-progress__fill--over')}
                    style={{ width: `${Math.max(0, Math.min(100, Math.round((Number(packRes.tokens) || 0) / Math.max(1, Number(packRes.budget) || 1) * 100)))}%` }}
                  />
                </div>
                <div className="ik-row ik-small ik-muted" title={packRes.outlineFile || undefined}>
                  <span>细纲{packRes.hasOutline ? '已就绪' : '缺失'} · {packRes.clues} 条线索 · {packRes.characters} 个角色 · {packRes.requiredScenes} 个必写场景</span>
                </div>
                {Array.isArray(packRes.omissions) && packRes.omissions.length > 0 ? (
                  <Banner tone="warning" title={`省略项（${packRes.omissions.length}）`}>
                    {packRes.omissions.map((o) => (typeof o === 'string' ? o : (o && (o.reason || o.label || o.name)) || JSON.stringify(o))).join('；')}
                  </Banner>
                ) : null}
                <Details summary="任务包全文">
                  {packRes.packText ? <Pre tall>{packRes.packText}</Pre> : <Empty>任务包为空</Empty>}
                </Details>
              </div>
            ) : null}
          </Stage>

          <Stage
            num="2"
            title="门禁自检"
            desc="检查草稿是否满足结构、连续性与文风要求，只记录本次检查结果。"
            actions={(
              <button type="button" className="ik-btn ik-btn--primary" onClick={doGate} disabled={Boolean(busy) || configBlocked || !storyOk || !chapterNum || !stagingInput.trim()}>
                {busy === 'gate' ? <Spinner label="检查中…" /> : '运行门禁自检'}
              </button>
            )}
          >
            <div className="ik-form-grid">
              <Field label="待检查草稿" hint="从 .inkwell/staging 选择，或填写相对项目目录的路径" htmlFor="ik-staging-input">
                <input
                  id="ik-staging-input"
                  className="ik-input"
                  list="ik-staging-list"
                  value={stagingInput}
                  onChange={(e) => setStagingInput(e.target.value)}
                  placeholder=".inkwell/staging/chapter-03.md"
                  spellCheck="false"
                  autoComplete="off"
                />
                <datalist id="ik-staging-list">
                  {stagingEntries.map((e) => <option key={e.relativePath} value={e.relativePath}>{`${e.size ?? ''} bytes`}</option>)}
                </datalist>
              </Field>
              <Field label="复核方式" hint="勾选后包含提交前的额外复核步骤">
                <label className="ik-check">
                  <input type="checkbox" checked={forCommit} onChange={(e) => setForCommit(e.target.checked)} />
                  按提交口径检查
                </label>
              </Field>
            </div>
            {stagingQ.loading ? <Spinner label="正在列出草稿…" /> : null}
            {stagingQ.error ? <ErrorBanner error={stagingQ.error} title="列出草稿失败" onRetry={stagingQ.reload} /> : null}
            {gateRes ? (
              <div className="ik-result">
                <div className="ik-row">
                  <Pill tone={verdictInfo(gateRes.verdict).tone}>判定：{verdictInfo(gateRes.verdict).label}</Pill>
                  <span className="ik-small ik-muted" title={gateRes.contentSha256 ? `内容 SHA256 ${formatSha(gateRes.contentSha256)}` : undefined}>
                    {gateRes.localFailure ? '本地核心失败 · ' : ''}{gateRes.canCommit ? '可提交' : '暂不可提交'}{gateRes.coverageComplete ? '' : ' · 步骤覆盖不完整'}
                  </span>
                </div>
                {Array.isArray(gateRes.unavailableSteps) && gateRes.unavailableSteps.length > 0 ? (
                  <Banner tone="warning" title={`门禁步骤不可用（${gateRes.unavailableSteps.length}）`}>
                    {gateRes.unavailableSteps.join('、')}；不能据此放行。
                  </Banner>
                ) : null}
                <div className="ik-steps">
                  {mergeGateSteps(gateRes).map((s) => (
                    <div className="ik-stepdef" key={s.id} title={[s.gate === 'blocking' ? '阻断级' : s.gate === 'review_required' ? '提醒级' : null, s.commitOnly ? '仅提交阶段' : null].filter(Boolean).join(' · ')}>
                      <span className="ik-stepdef__title">{s.title}</span>
                      <div className="ik-stepdef__meta">
                        <Pill tone={s.info.tone}>{s.info.label}</Pill>
                      </div>
                    </div>
                  ))}
                </div>
                <Details summary={`发现（${Array.isArray(gateRes.findings) ? gateRes.findings.length : 0}）`} open={countFindings(gateRes.findings).blocking > 0 || countFindings(gateRes.findings).review > 0}>
                  <FindingsList findings={gateRes.findings} />
                </Details>
                {gateRes.text ? (
                  <Details summary="门禁报告文本">
                    <Pre>{gateRes.text}</Pre>
                  </Details>
                ) : null}
              </div>
            ) : null}
          </Stage>

          <Stage
            num="3"
            title="提交正文候选"
            desc="生成本章候选稿；不改动生效稿与账本。"
            actions={(
              <button type="button" className="ik-btn ik-btn--primary" onClick={doSubmit} disabled={Boolean(busy) || configBlocked || !storyOk || !chapterNum || !stagingInput.trim()}>
                {busy === 'submit' ? <Spinner label="提交中…" /> : '提交并记录候选'}
              </button>
            )}
          >
            {submitRes ? (
              <div className="ik-result">
                <div className="ik-row">
                  <Pill tone={submitRes.verdict === 'pass' ? 'success' : 'warning'}>
                    {submitRes.verdict === 'pass' ? '门禁通过 · 待确认提交' : statusInfo(submitRes.status).label}
                  </Pill>
                  {submitRes.verdict ? <span className="ik-small ik-muted">门禁：{verdictInfo(submitRes.verdict).label}</span> : null}
                </div>
                <div title={submitRes.candidatePath ? `候选路径：${submitRes.candidatePath}${submitRes.candidateSha256 ? ` · SHA256 ${formatSha(submitRes.candidateSha256)}` : ''}` : undefined}>
                  <KV
                    rows={[
                      ['候选编号', submitRes.candidateId ? <span className="ik-mono">{submitRes.candidateId}</span> : null],
                      ['目标', submitRes.target],
                      ['原因', submitRes.reason || null],
                    ]}
                  />
                </div>
                {Array.isArray(submitRes.findings) && submitRes.findings.length > 0 ? (
                  <Details summary={`发现（${submitRes.findings.length}）`} open={!submitRes.ok}>
                    <FindingsList findings={submitRes.findings} />
                  </Details>
                ) : null}
              </div>
            ) : null}
          </Stage>

          <Stage
            num="4"
            title="作者放行"
            badge="仅作者"
            desc="确认接受门禁发现后，签发本次放行凭据；理由会写入审计记录。"
            actions={(
              <button type="button" className="ik-btn ik-btn--primary" onClick={doAck} disabled={Boolean(busy) || configBlocked || !storyOk || ledgerCorrupt || acksCorrupt || !candidateId || !reason.trim()}>
                {busy === 'ack' ? <Spinner label="签发中…" /> : '签发放行凭据'}
              </button>
            )}
          >
            <div className="ik-form-grid">
              <Field label="候选" hint={candidates.length === 0 ? '请先完成第 3 步，提交正文候选' : '选择待放行的候选'}>
                <select className="ik-input" value={candidateId} onChange={(e) => setCandidateId(e.target.value)} disabled={candidates.length === 0}>
                  <option value="">{candidates.length === 0 ? '暂无待放行候选' : '选择候选…'}</option>
                  {candidates.map((c) => <option key={c.candidateId} value={c.candidateId}>{candidateLabel(c)}</option>)}
                </select>
              </Field>
              <Field label="放行范围" hint="放行全部未放行项，或按规则 ID 指定">
                <label className="ik-check">
                  <input type="checkbox" checked={ackAll} onChange={(e) => setAckAll(e.target.checked)} />
                  放行全部未放行项
                </label>
              </Field>
            </div>
            {selectedCandidate ? (
              <div className="ik-item__meta" title={selectedCandidate.candidateSha256 ? `内容校验值 ${formatSha(selectedCandidate.candidateSha256)}` : undefined}>
                <span>第 {selectedCandidate.chapter} 章 · {verdictInfo(selectedCandidate.verdict).label} · 发现 {selectedCandidate.findings} 条 · 未放行 {selectedCandidate.remainingUnacked ?? 0} 条</span>
              </div>
            ) : null}
            {selectedCandidate && selectedCandidate.verdict === 'pass' ? (
              <p className="ik-small ik-muted" style={{ margin: 0 }}>门禁已通过，无需放行凭据，可直接受控提交。</p>
            ) : null}
            {!ackAll ? (
              <Field label="规则 ID（逗号或空格分隔）" hint="只放行填写的规则，其余未放行项仍会阻断提交">
                <input className="ik-input ik-input--wide" value={rulesText} onChange={(e) => setRulesText(e.target.value)} placeholder="例如 INK-HERO-001, INK-AI-001" spellCheck="false" />
              </Field>
            ) : null}
            <Field label="放行理由" hint="必填，会写入审计记录">
              <textarea className="ik-textarea" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="说明为什么可以接受这些发现…" maxLength={2000} />
            </Field>
            {ackRes ? (
              <div className="ik-result">
                <div className="ik-row">
                  <Pill tone={ackRes.issued && ackRes.issued.length > 0 ? 'success' : 'info'}>{ackRes.issued && ackRes.issued.length > 0 ? '凭据已签发' : '无需签发'}</Pill>
                  {ackRes.noUnacked ? <span className="ik-small ik-muted">没有未放行项</span> : null}
                  {ackRes.remainingUnacked > 0 ? <span className="ik-small ik-tone-warn">剩余未放行 {ackRes.remainingUnacked} 条</span> : null}
                </div>
                {Array.isArray(ackRes.issued) && ackRes.issued.length > 0 ? (
                  <div className="ik-table-wrap">
                    <table className="ik-table ik-table--compact">
                      <thead><tr><th>规则</th><th>范围</th><th>有效期至</th></tr></thead>
                      <tbody>
                        {ackRes.issued.map((a, i) => (
                          <tr key={`${(a && (a.ruleId || a.rule)) || 'ack'}-${i}`}>
                            <td className="ik-mono">{a && (a.ruleId || a.rule || '—')}</td>
                            <td>{a && a.scope || '—'}</td>
                            <td className="ik-nowrap">{a && (a.expiresAt || a.at) ? formatTime(a.expiresAt || a.at) : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
                <KV
                  rows={[
                    ['章节', ackRes.chapter ? `第 ${ackRes.chapter} 章` : null],
                    ['范围', ackRes.scope],
                    ['目标 SHA256', ackRes.sha ? <span className="ik-mono">{formatSha(ackRes.sha)}</span> : null],
                  ]}
                />
                {ackRes.text ? <Details summary="放行结果文本"><Pre>{ackRes.text}</Pre></Details> : null}
              </div>
            ) : null}
          </Stage>

          <Stage
            num="5"
            title="受控提交"
            badge="仅作者"
            desc="复核放行凭据与账本版本，通过后写入生效稿、账本和记忆。"
            actions={(
              <button type="button" className="ik-btn ik-btn--primary" onClick={doCommit} disabled={Boolean(busy) || configBlocked || !storyOk || ledgerCorrupt || acksCorrupt || !candidateId || remainingUnacked > 0}>
                {busy === 'commit' ? <Spinner label="提交中…" /> : '受控提交'}
              </button>
            )}
          >
            <div className="ik-form-grid">
              <Field label="候选" hint={remainingUnacked > 0 ? `仍有 ${remainingUnacked} 条未放行项，先完成第 4 步` : '已放行且没有未处理阻断项的候选才可提交'}>
                <select className="ik-input" value={candidateId} onChange={(e) => setCandidateId(e.target.value)} disabled={candidates.length === 0}>
                  <option value="">{candidates.length === 0 ? '暂无可提交候选' : '选择候选…'}</option>
                  {candidates.map((c) => <option key={c.candidateId} value={c.candidateId}>{candidateLabel(c)}</option>)}
                </select>
              </Field>
              <Field label="预期版本" hint={shell.ledger && shell.ledger.corrupt ? '账本损坏，提交已停用' : '默认使用当前账本版本；留空自动读取'}>
                <input
                  className="ik-input ik-input--num"
                  type="number"
                  min="0"
                  step="1"
                  inputMode="numeric"
                  value={expectedRevisionInput}
                  onChange={(e) => { setRevTouched(true); setExpectedRevisionInput(e.target.value); }}
                  placeholder="当前版本"
                />
              </Field>
              <Field label="提交摘要（可选）">
                <input className="ik-input" value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="例如：第 3 章定稿" maxLength={500} />
              </Field>
            </div>
            {commitRes ? (
              <div className="ik-result">
                <div className="ik-row">
                  <Pill tone={isCommitAccepted(commitRes) ? 'success' : 'danger'}>{statusInfo(commitRes.status).label}</Pill>
                  {commitRes.errorCode ? <span className="ik-small ik-muted">{commitRes.errorCode}</span> : null}
                </div>
                <Banner tone={isCommitAccepted(commitRes) ? 'success' : (isRevisionConflict(commitRes) ? 'warning' : 'danger')} title={isCommitAccepted(commitRes) ? '提交成功' : '提交未成功'}>
                  {commitHint(commitRes)}
                </Banner>
                <KV
                  rows={[
                    ['候选', commitRes.candidateId ? <span className="ik-mono">{commitRes.candidateId}</span> : null],
                    ['版本', commitRes.revision != null ? String(commitRes.revision) : null],
                    ['原因', commitRes.reason || null],
                  ]}
                />
                {Array.isArray(commitRes.warnings) && commitRes.warnings.length > 0 ? (
                  <Banner tone="warning" title={`提交后警告（${commitRes.warnings.length}）`}>
                    {commitRes.warnings.map((w) => (typeof w === 'string' ? w : JSON.stringify(w))).join('；')}
                  </Banner>
                ) : null}
                {Array.isArray(commitRes.findings) && commitRes.findings.length > 0 ? (
                  <Details summary={`复核发现（${commitRes.findings.length}）`} open={!isCommitAccepted(commitRes)}>
                    <FindingsList findings={commitRes.findings} />
                  </Details>
                ) : null}
                {commitRes.rollback ? (
                  <Details summary="回滚信息">
                    <Pre>{typeof commitRes.rollback === 'string' ? commitRes.rollback : JSON.stringify(commitRes.rollback, null, 2)}</Pre>
                  </Details>
                ) : null}
                {isRevisionConflict(commitRes) ? (
                  <div className="ik-row">
                    <button type="button" className="ik-btn ik-btn--sm" onClick={() => { refreshAfterMutation(); setCommitRes(null); }}>刷新并重新核对</button>
                  </div>
                ) : null}
                {commitRes.text ? <Details summary="提交结果文本"><Pre tall>{commitRes.text}</Pre></Details> : null}
              </div>
            ) : null}
          </Stage>
        </>
      )}
    </>
  );
}

export default PipelinePage;
