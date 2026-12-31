/**
 * 浏览器侧数据通道：只经官方 human command 通道调用 /inkwell --ui <json>。
 * 不直接访问 Node；不拼 shell；不读取未注入的 ctx 属性。
 */

export const BRIDGE_COMMAND = 'inkwell';

export class BridgeError extends Error {
  constructor(code, message, details) {
    super(message || String(code || 'BRIDGE_FAILED'));
    this.name = 'BridgeError';
    this.code = code || 'BRIDGE_FAILED';
    if (details !== undefined) this.details = details;
  }
}

/** 构造发送给官方 commands.execute 的命令行。ASCII 安全（JSON.stringify 会转义控制字符）。 */
export function buildBridgeLine(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new BridgeError('UI_REQUEST_INVALID', '桥接请求必须是对象');
  }
  return `/${BRIDGE_COMMAND} --ui ${JSON.stringify(request)}`;
}

/** 解析宿主返回的外层统一信封 {ok:true,data} | {ok:false,error}。 */
export function parseBridgeEnvelope(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new BridgeError('BRIDGE_EMPTY', '墨井后端没有返回内容');
  }
  let env;
  try {
    env = JSON.parse(text);
  } catch {
    throw new BridgeError('BRIDGE_BAD_RESPONSE', `墨井后端返回了无法解析的内容：${text.slice(0, 160)}`);
  }
  if (!env || typeof env !== 'object' || Array.isArray(env) || typeof env.ok !== 'boolean') {
    throw new BridgeError('BRIDGE_BAD_RESPONSE', '墨井后端返回的格式不正确');
  }
  if (env.ok === true) return env.data;
  const err = (env.error && typeof env.error === 'object') ? env.error : {};
  throw new BridgeError(err.code || 'UNKNOWN', err.message || '墨井后端操作失败', err.details);
}

/**
 * 调用桥接操作。成功返回 data；任何失败（传输/命令/业务）统一抛 BridgeError。
 * @param {{commands?:{execute?:Function}}} remote 宿主注入的 remote 服务
 */
export async function callBridge(remote, sessionId, request) {
  const commands = remote && remote.commands;
  if (!commands || typeof commands.execute !== 'function') {
    throw new BridgeError('BRIDGE_UNAVAILABLE', '当前宿主未提供 commands 服务，墨井工作台无法读取数据');
  }
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new BridgeError('NO_SESSION', '请先打开一个会话，再使用墨井工作台');
  }
  let result;
  try {
    result = await commands.execute(sessionId, buildBridgeLine(request), []);
  } catch (err) {
    throw new BridgeError('BRIDGE_TRANSPORT', err && err.message ? err.message : String(err));
  }
  if (!result || result.ok !== true) {
    const e = result && result.error;
    throw new BridgeError((e && e.code) || 'BRIDGE_FAILED', (e && e.message) || '墨井数据通道调用失败');
  }
  const exec = result.value;
  if (!exec || typeof exec !== 'object' || !exec.result) {
    throw new BridgeError('BRIDGE_EMPTY', '墨井后端没有返回执行结果');
  }
  const outcome = exec.result;
  if (outcome.kind !== 'success') {
    const text = typeof outcome.text === 'string' ? outcome.text : '';
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* 非 JSON 错误文本按原样展示 */ }
    if (parsed && parsed.ok === false && parsed.error) {
      throw new BridgeError(parsed.error.code || 'COMMAND_FAILED', parsed.error.message || '墨井后端命令失败', parsed.error.details);
    }
    throw new BridgeError('COMMAND_FAILED', text || '墨井后端命令失败');
  }
  return parseBridgeEnvelope(typeof outcome.text === 'string' ? outcome.text : '');
}

/** 作者放行：后端失败路径以 data.ok=false 返回，这里统一转为异常，避免界面误判成功。 */
export async function callAuthorAck(remote, sessionId, payload) {
  const data = await callBridge(remote, sessionId, { op: 'ack', ...payload });
  if (!data || data.ok === false) {
    const e = (data && data.error) || {};
    throw new BridgeError(e.code || 'ACK_FAILED', e.message || '作者放行失败');
  }
  return data;
}

/** 错误展示文案：带错误码，便于用户对照文档。 */
export function bridgeErrorText(error) {
  if (!error) return '';
  if (error instanceof BridgeError || (typeof error === 'object' && error.code && error.message)) {
    return `${error.code}：${error.message}`;
  }
  return String(error && error.message ? error.message : error);
}

/** 仅用于把未知错误对象规范成 BridgeError。 */
export function toBridgeError(error) {
  if (error instanceof BridgeError) return error;
  if (error && typeof error === 'object' && error.code && error.message) return new BridgeError(error.code, error.message, error.details);
  return new BridgeError('UNEXPECTED', error && error.message ? error.message : String(error));
}
