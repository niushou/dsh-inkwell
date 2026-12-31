/**
 * 偏好 Vault 检索：硬过滤（status/scope/projectId）→ 中文 bigram + 英文词 BM25
 * → 标签/作用域/显式用户加权 + 近因频次 → 带「为什么命中」的可审计结果。
 */
import path from 'node:path';
import { listVaultNotes } from './vault.js';

const STOP = new Set(['的', '了', '是', '在', '和', '与', '不', '要', '请', 'the', 'and', 'for']);

export function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const bigrams = [];
  for (const run of s.match(/[\u4e00-\u9fff]+/g) || []) {
    if (run.length === 1) { if (!STOP.has(run)) bigrams.push(run); continue; }
    for (let i = 0; i < run.length - 1; i += 1) {
      const g = run.slice(i, i + 2);
      if (!STOP.has(g)) bigrams.push(g);
    }
  }
  const words = s.match(/[a-z0-9][a-z0-9_-]*/g) || [];
  return [...bigrams, ...words.filter((w) => !STOP.has(w) && w.length > 1)];
}

function hardAllowed(note, { projectId, roleId } = {}) {
  if (note.status !== 'active') return false;
  if (note.scope === 'book' && (!projectId || (note.projectId !== projectId && note.projectId !== path.basename(String(projectId))))) return false;
  if (note.scope === 'user' && projectId && note.frontMatter && note.frontMatter.onlyProject) return false;
  void roleId;
  return true;
}

export function searchVault(dir, query, options = {}) {
  const notes = listVaultNotes(dir).filter((n) => hardAllowed(n, options));
  const qTokens = tokenize(query);
  const docs = notes.map((n) => {
    const text = `${n.title} ${n.tags.join(' ')} ${n.body}`;
    const terms = tokenize(text);
    return { note: n, terms, tf: new Map(terms.map((t) => [t, (terms.filter((x) => x === t)).length])) };
  });
  const df = new Map();
  for (const d of docs) for (const t of new Set(d.terms)) df.set(t, (df.get(t) || 0) + 1);
  const N = Math.max(1, docs.length);
  const avgLen = Math.max(1, docs.reduce((s, d) => s + d.terms.length, 0) / N);
  const k1 = 1.5;
  const b = 0.75;

  const out = [];
  for (const d of docs) {
    let score = 0;
    const matched = [];
    for (const q of new Set(qTokens)) {
      const tf = d.tf.get(q) || 0;
      if (tf === 0) continue;
      const idf = Math.log(1 + (N - (df.get(q) || 0) + 0.5) / ((df.get(q) || 0) + 0.5));
      score += idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (d.terms.length / avgLen)));
      matched.push(q);
    }
    if (qTokens.length > 0 && matched.length === 0) continue;
    const tagBoost = d.note.tags.some((t) => String(query).toLowerCase().includes(t.toLowerCase())) ? 0.8 : 0;
    const explicitBoost = /请|必须|不要|偏好|喜欢|习惯/i.test(d.note.body) ? 0.5 : 0;
    const scopeBoost = d.note.scope === 'book' ? 0.35 : 0;
    const recency = d.note.updated ? Math.max(0, 1 - (Date.now() - Date.parse(d.note.updated)) / (365 * 86400000)) : 0;
    const total = score + tagBoost + explicitBoost + scopeBoost + recency * 0.2;
    out.push({ note: d.note, score: Number(total.toFixed(4)), why: { matched, tagBoost, explicitBoost, scopeBoost, recency: Number(recency.toFixed(3)) } });
  }
  return out.sort((a, b) => b.score - a.score || a.note.id.localeCompare(b.note.id)).slice(0, options.topK || 8);
}

/** 角色索引常驻块（只列索引，不展开全文，保护 KV cache）。 */
export function buildVaultIndexBlock(dir, options = {}) {
  const notes = listVaultNotes(dir).filter((n) => hardAllowed(n, options));
  const lines = ['【墨井 · 用户偏好索引】'];
  if (notes.length === 0) lines.push('（暂无生效偏好）');
  else for (const n of notes) lines.push(`- [[${n.id}]] ${n.title}${n.tags.length ? ` #${n.tags.join(' #')}` : ''}`);
  return { text: lines.join('\n'), count: notes.length };
}
