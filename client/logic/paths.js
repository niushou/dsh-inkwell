/** 浏览器侧纯字符串路径/格式工具（绝不拼接操作系统命令，不访问 Node）。 */

/** 是否为安全的项目相对路径（POSIX 或反斜杠都接受，拒绝绝对路径、盘符与 ..）。 */
export function isSafeRelativePath(rel) {
  if (typeof rel !== 'string') return false;
  const s = rel.trim().replace(/\\/g, '/');
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.includes('\0')) return false;
  return !s.split('/').some((seg) => seg === '..');
}

export function normalizeRoot(root) {
  return String(root == null ? '' : root).replace(/\\/g, '/').replace(/\/+$/, '');
}

/** 把项目内相对路径拼成宿主绝对路径；不安全则抛错（由界面兜底提示）。 */
export function joinProjectPath(root, rel) {
  if (!isSafeRelativePath(rel)) throw new Error('不安全的项目相对路径');
  const clean = rel.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  return `${normalizeRoot(root)}/${clean}`;
}

export function basename(p) {
  const s = String(p == null ? '' : p).replace(/\\/g, '/').replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

/** 目录内相对路径：dir='大纲'、rel='大纲/卷1/a.md' → '卷1/a.md'；不在其内返回 null。 */
export function relativeWithin(dir, rel) {
  const d = String(dir || '').replace(/\\/g, '/').replace(/\/+$/, '').replace(/^\.\//, '');
  const r = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!d) return r;
  if (r === d) return '';
  return r.startsWith(`${d}/`) ? r.slice(d.length + 1) : null;
}

export function parentDir(dir) {
  const s = String(dir || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i > 0 ? s.slice(0, i) : '';
}

/** 项目根下的目录归属（用于“让 AI 修订”选择正确的受控提交工具）。 */
export function outlineKindOf(relPath) {
  const s = String(relPath || '').replace(/\\/g, '/');
  if (s.startsWith('大纲/')) return 'outline';
  if (s.startsWith('设定/') || s.startsWith('characters/')) return 'setting';
  return 'other';
}

export function formatBytes(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num < 0) return '—';
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(1)} MB`;
}

function pad2(n) { return String(n).padStart(2, '0'); }

/** 接受 ISO 字符串或毫秒时间戳；无法解析返回 '—'。 */
export function formatTime(value) {
  if (value === null || value === undefined || value === '') return '—';
  const d = (typeof value === 'number' || /^\d+$/.test(String(value))) ? new Date(Number(value)) : new Date(String(value));
  if (Number.isNaN(d.getTime())) return String(value);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 进入提示词前清理控制字符并限长。 */
export function safePromptText(text, max = 400) {
  const s = String(text == null ? '' : text).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const limit = Number.isFinite(max) && max > 0 ? max : 400;
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}
