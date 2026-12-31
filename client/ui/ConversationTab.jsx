import { useCallback, useEffect, useRef, useState } from 'react';
import { Card, Banner, ErrorBanner, Empty, Loading, Spinner, Pill } from './Common.jsx';
import { appActions } from '../logic/nav.js';
import { extractConversation, recordsOfPage, shouldPoll, CONVERSATION_POLL_MS as POLL_MS, CONVERSATION_MAX_MESSAGES as MAX_MESSAGES } from '../logic/conversation.js';
import { formatTime } from '../logic/paths.js';

/** 经宿主动作读取真实会话历史（remote:session 官方只读 RPC，解包 wire 封装后的 user/assistant 消息）。 */
export function ConversationTab({ sessionId, shell }) {
  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [prompt, setPrompt] = useState('');
  const requestSeq = useRef(0);
  const msgKey = `inkwell:chat-msg:${sessionId || ''}`;
  const [msg, setMsgState] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem(msgKey) || 'null'); } catch { return null; }
  });
  const setMsg = (next) => {
    setMsgState(next);
    try { if (next) sessionStorage.setItem(msgKey, JSON.stringify(next)); else sessionStorage.removeItem(msgKey); } catch { /* ignore */ }
  };

  const load = useCallback(async () => {
    if (!sessionId) return;
    const seq = ++requestSeq.current;
    try {
      const res = await appActions.loadSessionEvents(sessionId, { maxMessages: MAX_MESSAGES });
      if (seq !== requestSeq.current) return;
      if (!res || !res.ok) throw new Error((res && res.error) || '读取会话事件失败');
      const records = recordsOfPage(res.value || {});
      setMessages(extractConversation(records, { maxMessages: MAX_MESSAGES }));
      setError(null);
    } catch (e) {
      if (seq !== requestSeq.current) return;
      setError(e && e.message ? e.message : String(e));
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) {
      setMessages([]);
      setLoading(false);
      setError(null);
      return undefined;
    }
    setLoading(true);
    setMessages([]);
    setError(null);
    load();
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && !shouldPoll(document)) return;
      load();
    }, POLL_MS);
    const onVisible = () => {
      if (typeof document === 'undefined' || shouldPoll(document)) load();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
      requestSeq.current += 1;
    };
  }, [sessionId, load]);

  const submit = async () => {
    if (!prompt.trim()) return;
    setMsg({ ok: true, message: '正在填入宿主会话输入框…' });
    let res;
    try { res = await appActions.insertPrompt(sessionId, prompt.trim()); }
    catch (e) { res = { ok: false, message: e && e.message ? e.message : String(e) }; }
    const ok = Boolean(res && res.ok);
    setMsg({ ok, message: ok ? '已填入宿主会话输入框，确认后发送（不绕过输入框状态）。' : ((res && res.message) || '无法填入输入框') });
    if (ok) { setPrompt(''); appActions.openPanel('conversation'); }
  };

  return (
    <Card
      title={<>方案对话 <span className="ik-title-note">真实会话记录</span></>}
      actions={<button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => load()} disabled={loading}>刷新</button>}
    >
      {error ? <ErrorBanner error={new Error(error)} onRetry={() => load()} /> : null}
      {loading && messages.length === 0 ? <Loading label="正在读取宿主会话记录…" /> : null}
      {!error && !loading && messages.length === 0 ? (
        <Empty title="该会话还没有对话记录">在下方填入指令并发送，或从宿主对话面板继续。</Empty>
      ) : null}
      {messages.length > 0 ? (
        <div className="ik-list">
          {messages.map((m, i) => (
            <div className="ik-item" key={`${m.seq ?? i}-${i}`}>
              <div className="ik-item__head">
                <Pill tone={m.role === 'user' ? 'info' : 'success'}>{m.role === 'user' ? '用户' : '助手'}</Pill>
                <span className="ik-small ik-muted">{m.time ? formatTime(m.time) : `#${m.seq ?? i}`}</span>
              </div>
              <div className="ik-item__body ik-break" style={{ whiteSpace: 'pre-wrap' }}>{m.text.slice(0, 2000)}</div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="ik-col" style={{ marginTop: 12 }}>
        <label htmlFor="ik-chat-prompt" className="ik-field__label">向当前会话填入方案指令</label>
        <textarea
          id="ik-chat-prompt"
          className="ik-textarea"
          rows={3}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="例如：按第 3 章细纲补一段码头冲突，提交细纲提案后由我审阅。"
          maxLength={8000}
        />
        <div className="ik-row">
          <button type="button" className="ik-btn ik-btn--primary" disabled={!prompt.trim() || !sessionId} onClick={submit}>填入并切回对话</button>
          <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={() => appActions.openConversation()}>打开宿主对话（停止/继续）</button>
          {shell && shell.switching ? <Spinner label="正在切换项目…" /> : null}
        </div>
        {msg ? (
          <Banner
            tone={msg.ok ? 'success' : 'warning'}
            actions={msg.ok ? <button type="button" className="ik-btn ik-btn--sm" onClick={() => appActions.openConversation()}>切回对话</button> : null}
          >
            {msg.message}
          </Banner>
        ) : null}
      </div>
    </Card>
  );
}

export default ConversationTab;
