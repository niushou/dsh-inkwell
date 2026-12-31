/**
 * CJK 感知的 token 估算。
 *
 * 通用「4 字符 = 1 token」的英文经验值用在中文上会高估约一倍，
 * 任务包预算会被悄悄撑爆。这里按中英文分别折算。
 */
const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

/** 统计中文表意文字与全角标点的字符数。 */
export function countCjk(text) {
  if (!text) return 0;
  const m = String(text).match(CJK);
  return m ? m.length : 0;
}

/** 估算 token 数：中文约 1.5 字/token，其余约 4 字符/token。 */
export function estimateTokens(text) {
  if (!text) return 0;
  const s = String(text);
  const cjk = countCjk(s);
  const rest = s.length - cjk;
  return Math.ceil(cjk / 1.5 + rest / 4);
}

/**
 * 中文正文的「字数」按表意字计数，英文按词计数。
 * 用于字数区间门禁——门禁判的是读者感受到的篇幅，不是字节数。
 */
export function countWords(text) {
  if (!text) return 0;
  const s = String(text);
  const cjk = countCjk(s);
  const latin = s.replace(CJK, ' ').match(/[A-Za-z0-9][A-Za-z0-9'’-]*/g);
  return cjk + (latin ? latin.length : 0);
}

/**
 * 按 token 预算截断文本。
 *
 * 中文与英文的字符/token 比率不同，所以按「整体 token 比例」裁剪字符数，
 * 而不是把两种额度混在一个公式里（那会让中文被高估约一倍）。
 */
export function truncateToTokens(text, budgetTokens) {
  if (!text) return '';
  const s = String(text);
  const total = estimateTokens(s);
  if (total <= budgetTokens) return s;
  const ratio = Math.max(0, (budgetTokens / total) * 0.95);
  return s.slice(0, Math.max(1, Math.floor(s.length * ratio)));
}