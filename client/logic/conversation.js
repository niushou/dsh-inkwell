/**
 * 会话记录解析：把宿主 session/events 返回的 wire 记录归一化为可渲染的对话消息。
 * 纯函数、零依赖，Node 测试与浏览器共用。
 */

export function textOfContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(textOfContent).filter(Boolean).join('\n');
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
    if (Array.isArray(content.content)) return textOfContent(content.content);
    if (typeof content.value === 'string') return content.value;
    if (typeof content.message === 'string') return content.message;
  }
  return '';
}

/** 解包一帧记录：兼容 `{type:'event', event}` 封套、裸事件对象与 JSON 行字符串。 */
export function unwrapRecord(raw) {
  let rec = raw;
  if (typeof rec === 'string') {
    try { rec = JSON.parse(rec); } catch { return null; }
  }
  if (!rec || typeof rec !== 'object') return null;
  if (rec.type === 'event' && rec.event && typeof rec.event === 'object') return rec.event;
  if (rec.event && typeof rec.event === 'object' && (rec.event.type || rec.event.seq)) return rec.event;
  return rec;
}

/**
 * 解析单条记录为 `{ role, text, seq, time }`；非对话消息（权限/工具/系统事件等）返回 null。
 * 宿主事件格式：user/message（data.content）、assistant/message（data.message）；
 * 兼容旧会话日志：{ role: 'user'|'assistant', content }。
 */
export function parseSessionRecord(raw) {
  const ev = unwrapRecord(raw);
  if (!ev || typeof ev !== 'object') return null;
  const type = String(ev.type || '');
  const seq = Number.isFinite(Number(ev.seq)) && ev.seq !== null && ev.seq !== undefined ? Number(ev.seq) : null;
  const time = Number.isFinite(Number(ev.time)) && ev.time !== null && ev.time !== undefined ? Number(ev.time) : null;
  const data = ev.data && typeof ev.data === 'object' && !Array.isArray(ev.data) ? ev.data : ev;

  if (type === 'user/message' || (type === 'message' && data.role === 'user') || type === 'user') {
    const src = data.source ?? ev.source;
    if (src) {
      const label = typeof src === 'string' ? src : (src.kind || src.type || src.name || src.origin || '');
      if (/inject|system|context|middleware|hook/i.test(String(label))) return null;
    }
    const text = textOfContent(data.content ?? data.text ?? data.message ?? ev.content ?? ev.text);
    const trimmed = text.trim();
    if (!trimmed) return null;
    // 宿主会把工作区/权限等系统上下文作为 <system-reminder> 用户消息注入；它不是作者发言，不渲染为对话气泡。
    if (/^<system-reminder>[\s\S]*<\/system-reminder>$/i.test(trimmed) || trimmed.toLowerCase().startsWith('<system-reminder>')) return null;
    return { role: 'user', text, seq, time };
  }
  if (type === 'assistant/message' || (type === 'message' && data.role === 'assistant') || type === 'assistant') {
    const text = textOfContent(data.message ?? data.content ?? data.text ?? ev.content ?? ev.text);
    return text.trim() ? { role: 'assistant', text, seq, time } : null;
  }
  if (typeof ev.role === 'string' && /^(user|assistant)$/i.test(ev.role)) {
    const role = ev.role.toLowerCase();
    const text = textOfContent(ev.content ?? ev.text ?? ev.message);
    return text.trim() ? { role, text, seq, time } : null;
  }
  return null;
}

/** 从 wire 记录数组提取最后 maxMessages 条可渲染对话。 */
export function extractConversation(records, options = {}) {
  const maxMessages = Number.isInteger(options.maxMessages) && options.maxMessages > 0 ? options.maxMessages : 60;
  const list = Array.isArray(records) ? records : [];
  const out = [];
  for (const raw of list) {
    const parsed = parseSessionRecord(raw);
    if (parsed) out.push(parsed);
  }
  return out.length > maxMessages ? out.slice(out.length - maxMessages) : out;
}

/** 从宿主 SessionEventsPage / 旧结构里取记录数组。 */
export function recordsOfPage(value) {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value.records)) return value.records;
  if (Array.isArray(value.events)) return value.events;
  return [];
}

/** 对话页轮询间隔与请求最大消息数（纯常量，供组件与测试共用）。 */
export const CONVERSATION_POLL_MS = 5000;
export const CONVERSATION_MAX_MESSAGES = 60;

/** 文档隐藏时暂停轮询，重新可见时立即补拉一次。 */
export function shouldPoll(docLike) {
  return !(docLike && docLike.hidden === true);
}

/** 构造 remote.session.events 的请求参数（统一 maxMessages 上限）。 */
export function conversationEventsRequest(maxMessages = CONVERSATION_MAX_MESSAGES) {
  const cap = Number.isInteger(maxMessages) && maxMessages > 0 ? maxMessages : CONVERSATION_MAX_MESSAGES;
  return { maxMessages: Math.min(cap, CONVERSATION_MAX_MESSAGES) };
}
