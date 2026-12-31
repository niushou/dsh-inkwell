import { useEffect, useState } from 'react';
import { useBridgeQuery, ErrorBanner, Banner, Card, Pill, Loading } from './Common.jsx';
import { InkIcon } from './Chrome.jsx';
import { nav, appActions } from '../logic/nav.js';
import { nextChapterNumber, parseChapter, verdictInfo, roleLabel } from '../logic/state.js';
import { formatSha } from '../logic/config-model.js';

export function AssistantPanel({ remote, sessionId }) {
  const contextQ = useBridgeQuery(remote, sessionId, { op: 'context' }, { enabled: Boolean(sessionId) });
  const overviewQ = useBridgeQuery(remote, sessionId, { op: 'overview' }, { enabled: Boolean(sessionId) });
  const ctx = contextQ.data;
  const ov = overviewQ.data;
  const structureQ = useBridgeQuery(remote, sessionId, { op: 'structure' }, { enabled: Boolean(sessionId && ctx && ctx.storyOk) });
  const [chapterInput, setChapterInput] = useState('');
  const [chapterTouched, setChapterTouched] = useState(false);
  const [msg, setMsg] = useState(null);

  useEffect(() => {
    if (!chapterTouched && !chapterInput && ov) setChapterInput(String(nextChapterNumber(ov.chapters)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ov, chapterTouched]);

  const report = structureQ.data && structureQ.data.report;
  const chapterNum = parseChapter(chapterInput) || (ov ? nextChapterNumber(ov.chapters) : null);
  const existingChapter = Boolean(ov && chapterNum && ov.chapters.some((c) => Number(c.fileNumber ?? c.number) === chapterNum));

  const reloadAll = () => { contextQ.reload(); overviewQ.reload(); structureQ.reload(); };

  const insert = async (prompt, okMessage) => {
    setMsg(null);
    const res = await appActions.insertPrompt(sessionId, prompt);
    const ok = Boolean(res && res.ok);
    setMsg({ ok, message: ok ? okMessage : ((res && res.message) || '无法填入输入框，请检查会话状态。') });
  };

  const openInit = () => insert('/inkwell-init --title "我的小说"', '已填入初始化指令，确认后发送。');

  const subtitle = ctx
    ? (ctx.storyOk
      ? `《${(ov && ov.title) || '墨井项目'}》${ov && ov.chapters ? ` · ${ov.chapters.length} 章` : ''}${ctx.roleId ? ` · ${roleLabel(ctx.roleId)}` : ' · 角色未识别'}`
      : '项目尚未初始化')
    : '读取会话上下文…';

  return (
    <div className="ik-app ik-app--assistant" data-ik-assistant>
      <div className="ik-assistant__head">
        <span className="ik-assistant__mark" aria-hidden="true"><InkIcon size={16} /></span>
        <div style={{ flex: '1 1 auto', minWidth: 0 }}>
          <div className="ik-assistant__title">墨井创作助手</div>
          <div className="ik-assistant__sub">{subtitle}</div>
        </div>
        <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={reloadAll} disabled={!sessionId || contextQ.loading}>刷新</button>
      </div>

      {contextQ.error ? <ErrorBanner error={contextQ.error} title="无法读取墨井上下文" onRetry={contextQ.reload} /> : null}
      {!ctx && contextQ.loading ? <Loading label="正在读取墨井上下文…" /> : null}

      {ctx ? (
        <>
          {!ctx.storyOk ? (
            <Banner
              tone="warning"
              title="当前会话还不是墨井故事项目"
              actions={<button type="button" className="ik-btn ik-btn--sm" onClick={openInit}>填入初始化指令</button>}
            >
              初始化后会创建 story.md 与 墨井/ 配置。
            </Banner>
          ) : null}
          {ctx.ledger && ctx.ledger.corrupt ? <Banner tone="danger" title="账本损坏">版本不可信，放行与提交已停用。</Banner> : null}
          {ctx.acksCorrupt ? <Banner tone="warning" title="放行凭据库损坏">作者放行已停用。</Banner> : null}
          {!ctx.config ? <Banner tone="danger" title="墨井配置无法加载">{ctx.configError || '请检查 墨井/config.json'}</Banner> : null}

          <div className="ik-assistant__status">
            <div><span>账本版本</span><strong>{ctx.ledger && !ctx.ledger.corrupt ? (ctx.ledger.revision ?? '—') : '—'}</strong></div>
            <div><span>结构</span><strong>{report ? (report.ready ? '就绪' : '未就绪') : '—'}</strong></div>
            <div><span>待放行</span><strong>{ov ? ov.candidates.length : '—'}</strong></div>
            <div><span>待裁决</span><strong>{ctx.pendingProposals ?? '—'}</strong></div>
          </div>

          <Card title="快捷入口">
            <div className="ik-quick">
              <button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openPanel('overview')}>总览</button>
              <button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openPanel('pipeline')}>章节流水线</button>
              <button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openPanel('structure')}>结构与设定</button>
              <button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openPanel('ledger')}>账本与记忆</button>
              <button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openPanel('roles')}>角色与委派</button>
              <button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openPanel('conversation')}>方案对话</button>
              <button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openSettings()}>设置</button>
            </div>
          </Card>

          {ctx.storyOk ? (
            <Card title="下一章">
              <div className="ik-assistant__chapter">
                <label htmlFor="ik-assistant-chapter" className="ik-field__label">章号</label>
                <input
                  id="ik-assistant-chapter"
                  className="ik-input ik-input--num ik-input--sm"
                  type="number" min="1" step="1" inputMode="numeric"
                  value={chapterInput}
                  onChange={(e) => { setChapterTouched(true); setChapterInput(e.target.value); }}
                  title={chapterNum && ov ? (existingChapter ? '已有生效稿，将按修订处理' : '新章，将按续写处理') : '章号'}
                  placeholder={ov ? String(nextChapterNumber(ov.chapters)) : '章号'}
                />
                <span className="ik-small ik-muted">{chapterNum ? (existingChapter ? '已有生效稿，按修订推进' : '新章，按续写推进') : '请输入不小于 1 的整数'}</span>
              </div>
              <div className="ik-col">
                <button
                  type="button"
                  className="ik-btn ik-btn--sm ik-btn--block"
                  disabled={!chapterNum}
                  onClick={() => insert(`/inkwell-write ${chapterNum}`, `已填入 /inkwell-write ${chapterNum}，该命令只装配任务包、不派模型；确认后发送。`)}
                  title="只装配任务包并填入输入框，不会自动发送或派模型"
                >
                  填入任务包指令
                </button>
                <button
                  type="button"
                  className="ik-btn ik-btn--sm ik-btn--block"
                  disabled={!chapterNum}
                  onClick={() => insert(`请按墨井流水线推进第 ${chapterNum} 章：先以架构师角色确认/补齐第 ${chapterNum} 章细纲与英雄之旅阶段卡，再由写手角色装配任务包并起草正文，用 inkwell_submit_chapter 提交候选；门禁阻断项先修正，作者放行与受控章节提交由我本人决定。`, '已填入完整流水线指令，确认后发送。')}
                  title="填入从细纲、起草到提交候选的完整指令，不会自动发送"
                >
                  填入完整流水线指令
                </button>
                <div className="ik-row" style={{ marginTop: 2 }}>
                  <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" disabled={!chapterNum} onClick={() => { nav.setTab('ledger', { ledger: 'clues', chapter: chapterNum }); appActions.openPanel('ledger', { ledger: 'clues', chapter: chapterNum }); }}>查看第 {chapterNum || 'N'} 章伏笔</button>
                  <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" disabled={!chapterNum} onClick={() => appActions.openPanel('pipeline', { chapter: chapterNum || undefined })}>在流水线中查看</button>
                </div>
              </div>
              {msg ? (
                <div style={{ marginTop: 10 }}>
                  <Banner
                    tone={msg.ok ? 'success' : 'warning'}
                    actions={msg.ok ? <button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openConversation()}>切回对话</button> : null}
                  >
                    {msg.message}
                  </Banner>
                </div>
              ) : null}
            </Card>
          ) : null}

          {ov && ov.candidates.length > 0 ? (
            <Card title={<>待放行候选 <span className="ik-count">{ov.candidates.length}</span></>}>
              <div className="ik-list">
                {ov.candidates.slice(0, 4).map((c) => (
                  <div className="ik-item" key={c.candidateId} title={[c.candidateId, c.candidateSha256 ? `校验值 ${formatSha(c.candidateSha256)}` : null, `发现 ${c.findings} 条`].filter(Boolean).join(' · ')}>
                    <div className="ik-item__head">
                      <span className="ik-item__title">第 {c.chapter} 章</span>
                      <Pill tone={verdictInfo(c.verdict).tone}>{verdictInfo(c.verdict).label}</Pill>
                      <span className="ik-spacer" />
                      <button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openPanel('pipeline', { chapter: c.chapter, candidateId: c.candidateId })}>去处理</button>
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export default AssistantPanel;
