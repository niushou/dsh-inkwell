/**
 * 墨井统一错误码。
 *
 * 全部错误都带 code，调用方（工具层 / CLI / 编排器）据此决定降级还是中止。
 * 不把「宿主不支持某 API」和「作者数据不合法」混成同一类。
 */
export const ErrorCodes = {
  // story CLI（story-skills 项目的 CLI）
  STORY_CLI_NOT_FOUND: 'STORY_CLI_NOT_FOUND',
  STORY_CLI_CAP_MISSING: 'STORY_CLI_CAP_MISSING',
  STORY_CLI_FAILED: 'STORY_CLI_FAILED',

  // 路径与写权限
  PATH_ESCAPE: 'PATH_ESCAPE',
  PATH_DENIED: 'PATH_DENIED',

  // 判定链
  GATE_BLOCKED: 'GATE_BLOCKED',
  GATE_REVIEW: 'GATE_REVIEW',
  GATE_UNAVAILABLE: 'GATE_UNAVAILABLE',
  ACK_INVALID: 'ACK_INVALID',

  // 记忆层
  MEMORY_SCHEMA_INVALID: 'MEMORY_SCHEMA_INVALID',
  MEMORY_SOURCE_REQUIRED: 'MEMORY_SOURCE_REQUIRED',
  MEMORY_DUPLICATE: 'MEMORY_DUPLICATE',
  MEMORY_PROPOSAL_NOT_FOUND: 'MEMORY_PROPOSAL_NOT_FOUND',
  MEMORY_PROPOSAL_DECIDED: 'MEMORY_PROPOSAL_DECIDED',

  // 账本
  LEDGER_PROJECT_INVALID: 'LEDGER_PROJECT_INVALID',
  LEDGER_REVISION_CONFLICT: 'LEDGER_REVISION_CONFLICT',
  LEDGER_DUPLICATE: 'LEDGER_DUPLICATE',

  // 契约
  CONTRACT_INVALID: 'CONTRACT_INVALID',

  // 配置
  CONFIG_INVALID: 'CONFIG_INVALID',
  CONFIG_CONFLICT: 'CONFIG_CONFLICT',

  // 安全与并发
  ACK_STORE_CORRUPT: 'ACK_STORE_CORRUPT',
  LEDGER_STATE_CORRUPT: 'LEDGER_STATE_CORRUPT',
  TOOL_ACCESS_DENIED: 'TOOL_ACCESS_DENIED',
  UI_REQUEST_INVALID: 'UI_REQUEST_INVALID',
  LOCK_TIMEOUT: 'LOCK_TIMEOUT',
  PROJECT_ROOT_MISMATCH: 'PROJECT_ROOT_MISMATCH',

  // 编排
  SUBAGENT_FAILED: 'SUBAGENT_FAILED',
  SUBAGENT_TIMEOUT: 'SUBAGENT_TIMEOUT',
  SUBAGENT_INCOMPLETE: 'SUBAGENT_INCOMPLETE',
  SUBAGENT_SCHEMA_MISMATCH: 'SUBAGENT_SCHEMA_MISMATCH',
  SUBAGENT_DEPTH: 'SUBAGENT_DEPTH',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  CHAPTER_SERIALIZED: 'CHAPTER_SERIALIZED',
};

export class InkwellError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'InkwellError';
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export function fail(code, message, details) {
  throw new InkwellError(code, message, details);
}

export function isInkwellError(err) {
  return err instanceof InkwellError
    || (typeof err === 'object' && err !== null && typeof err.code === 'string' && err.name === 'InkwellError');
}

export function toErrorPayload(err) {
  if (isInkwellError(err)) return err.toJSON();
  return {
    code: 'UNEXPECTED',
    message: err && err.message ? err.message : String(err),
    details: {},
  };
}
