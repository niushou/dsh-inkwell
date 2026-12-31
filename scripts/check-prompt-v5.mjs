#!/usr/bin/env node
/**
 * v5 提示词自洽性检查器（开发脚本，不进 package.json.files）。
 *
 * 导出纯函数 checkPromptText(text, { exists, pluginRoot })（exists(relPath, scope, absPath) 注入式文件存在判断），
 * 以及 CLI：node scripts/check-prompt-v5.mjs [--prompt "<路径>"]。
 * 检查规则：1) 引用路径存在性（带白名单与占位/通配豁免）；2) 禁用错误模式（防误伤否定/纠错句）；3) 必备锚点。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PLUGIN_ROOT = path.resolve(SCRIPT_DIR, '..');
export const DEFAULT_PROMPT_PATH = path.resolve(
  DEFAULT_PLUGIN_ROOT,
  '..',
  'DSH写作插件_审阅优化提示词_麦基+英雄之旅_v5.md',
);

const PATH_WHITELIST = new Set([
  'docs/REVIEW-REPORT_v5.md',
  'DSH写作插件_审阅优化提示词_麦基+英雄之旅_v5.md',
]);

const PATH_PREFIXES = Object.freeze([
  'docs/', 'lib/', 'test/', 'cli/', 'contracts/', 'references/', 'scripts/', 'roles/', 'presets/',
]);
const BARE_PLUGIN_FILES = new Set(['cordis.patch.yml', 'package.json', 'index.js']);

// [code, 说明, 任一匹配子串数组（全部不区分大小写时统一 lower）]
const REQUIRED_ANCHORS = Object.freeze([
  { label: 'tag源码', any: ['tag源码'] },
  { label: '本机asar实测', any: ['本机asar实测'] },
  { label: 'npm隔离实测', any: ['npm隔离实测'] },
  { label: '待真宿主实测', any: ['待真宿主实测'] },
  { label: '分章源稿', any: ['分章源稿'] },
  { label: '写作过程记录', any: ['写作过程记录'] },
  { label: '.dsh', any: ['.dsh'] },
  { label: 'pass-to-pass', any: ['pass-to-pass'] },
  { label: 'fullName', any: ['fullName'] },
  { label: 'bodyHash（或测试体哈希）', any: ['bodyHash', '测试体哈希'] },
  { label: 'fail-to-pass', any: ['fail-to-pass'] },
  { label: 'DUPLICATE_AGENT_NAME', any: ['DUPLICATE_AGENT_NAME'] },
  { label: 'stopReason', any: ['stopReason'] },
  { label: 'word-count', any: ['word-count'] },
  { label: 'candidateSha256', any: ['candidateSha256'] },
  { label: 'expiresAt（或过期时间）', any: ['expiresAt', '过期时间'] },
  { label: 'apply(ctx, config)', any: ['apply(ctx, config)'] },
  { label: 'references', any: ['references'] },
  { label: 'BLOCKED', any: ['BLOCKED'] },
  { label: 'UNVERIFIED', any: ['UNVERIFIED'] },
  { label: 'SHA256', any: ['SHA256'] },
  { label: 'MITNC', any: ['MITNC'] },
  { label: '特鲁比（或 Truby）', any: ['特鲁比', 'Truby'] },
  { label: '《故事》', any: ['《故事》'] },
  { label: '《对白》', any: ['《对白》'] },
  { label: '《人物》', any: ['《人物》'] },
  { label: '《千面英雄》', any: ['《千面英雄》'] },
  { label: '作家之旅', any: ['作家之旅'] },
  { label: 'review_failed', any: ['review_failed'] },
  { label: 'buildGateInput', any: ['buildGateInput'] },
  { label: 'INK-GATE-COVERAGE', any: ['INK-GATE-COVERAGE'] },
  { label: 'role-policy', any: ['role-policy'] },
  { label: 'test-migrations.json', any: ['test-migrations.json'] },
]);

function lineOf(text, index) {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') n += 1;
  return n;
}

function lineAt(text, index) {
  const start = text.lastIndexOf('\n', Math.max(0, index - 1)) + 1;
  let end = text.indexOf('\n', index);
  if (end === -1) end = text.length;
  return text.slice(start, end);
}

function cleanCandidatePath(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('<') && s.endsWith('>')) return null;
  if (/^(https?:|mailto:|data:|#)/i.test(s)) return null;
  s = s.split('#')[0].trim();
  s = s.replace(/^\.\//, '');
  s = s.replace(/:\d+(?:-\d+)?$/, '');
  s = s.replace(/[。，、；,;）)】\]]+$/, '');
  if (!s) return null;
  if (/[<>*?…]/.test(s) || s.includes('...') || /\s/.test(s) || /[一-鿿]/.test(s)) return null;
  return s;
}

function classifyCandidate(cleaned) {
  if (cleaned.startsWith('dsh-inkwell/')) {
    const rel = cleaned.slice('dsh-inkwell/'.length);
    return rel ? { relPath: rel, scope: 'plugin' } : null;
  }
  if (PATH_PREFIXES.some((p) => cleaned.startsWith(p))) {
    if (cleaned.endsWith('/')) return null;
    return { relPath: cleaned, scope: 'plugin' };
  }
  if (BARE_PLUGIN_FILES.has(cleaned)) return { relPath: cleaned, scope: 'plugin' };
  return null;
}

/**
 * 纯函数检查 v5 文本。
 * @param {string} text
 * @param {{exists?: (relPath:string, scope:string, absPath:string)=>boolean, pluginRoot?:string}} [options]
 * @returns {{ok:boolean, errors:Array<{code:string,line:number,message:string}>, checkedPaths:number, checkedAnchors:number}}
 */
export function checkPromptText(text, options = {}) {
  const src = String(text || '');
  const pluginRoot = options.pluginRoot || DEFAULT_PLUGIN_ROOT;
  const existsFn = typeof options.exists === 'function'
    ? options.exists
    : (relPath, scope, absPath) => fs.existsSync(absPath);

  const errors = [];
  const push = (code, index, message) => errors.push({ code, line: lineOf(src, Math.max(0, index)), message });

  // 1. 引用路径存在性
  const candidates = [];
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
  let lm;
  while ((lm = linkRe.exec(src)) !== null) {
    const rawTarget = lm[1].trim().split(/\s+/)[0];
    candidates.push({ raw: rawTarget, index: lm.index });
  }
  const codeRe = /`([^`\n]+)`/g;
  let cm;
  while ((cm = codeRe.exec(src)) !== null) {
    candidates.push({ raw: cm[1], index: cm.index });
  }

  let checkedPaths = 0;
  const seenPathLine = new Set();
  for (const c of candidates) {
    const cleaned = cleanCandidatePath(c.raw);
    if (!cleaned) continue;
    const info = classifyCandidate(cleaned);
    if (!info) continue;
    checkedPaths += 1;
    const relPath = info.relPath.replace(/\\/g, '/');
    if (PATH_WHITELIST.has(relPath) || PATH_WHITELIST.has(String(c.raw).trim())) continue;
    const absPath = path.resolve(pluginRoot, relPath);
    const ok = Boolean(existsFn(relPath, info.scope, absPath));
    const key = `${lineOf(src, c.index)}:${relPath}`;
    if (!ok && !seenPathLine.has(key)) {
      seenPathLine.add(key);
      push('E_PATH_MISSING', c.index, `引用的插件内文件不存在（scope=${info.scope}，relPath=${relPath}）：${c.raw}`);
    }
  }

  // 2. 禁用错误模式（带否定/纠错/禁令豁免）
  // 2a. rc.4 移除 outputSchema 断言
  const rcRe = /outputSchema/g;
  let rm;
  while ((rm = rcRe.exec(src)) !== null) {
    const from = Math.max(0, rm.index - 40);
    const to = Math.min(src.length, rm.index + 40);
    const win = src.slice(from, to);
    if (!/rc\.4/.test(win)) continue;
    if (!/移除|删除|已去掉/.test(win)) continue;
    if (/未移除|仍在|错误|不得|纠正|证伪|并未移除|并没有移除/.test(win)) continue;
    push('E_RC4_OUTPUTSCHEMA', rm.index, '错误版本断言：outputSchema 在 0.3.0-rc.4 并未移除（rc.4/rc.5 仍在，0.4.0-rc.1/rc.2 才移除）');
  }

  // 2b. `wordcount` 当步骤 id
  const wcRe = /`wordcount`/g;
  let wm;
  while ((wm = wcRe.exec(src)) !== null) {
    const ctx = src.slice(Math.max(0, wm.index - 24), Math.min(src.length, wm.index + 24));
    if (/子命令|命令行|禁止|误写|错误|不是步骤/.test(ctx)) continue;
    push('E_WORDCOUNT_ID', wm.index, '步骤 id 错误：判定链步骤 id 应为 `word-count`（`wordcount_core.js` 是 vendor 文件名）');
  }

  // 2c. ≥140 硬编码门槛或允许跳过缺失用例
  const minRe = /≥\s*140|>=\s*140|至少\s*140\s*个|跳过(?:缺失|未找到)(?:的)?用例[^。\n]{0,16}(?:仍可|允许|视为)(?:通过|成功)/g;
  let mm;
  while ((mm = minRe.exec(src)) !== null) {
    const ln = lineAt(src, mm.index);
    if (/禁止|不得|严禁|不允许/.test(ln)) continue;
    push('E_MIN140', mm.index, '硬编码测试数门槛（≥140 等）或允许跳过缺失用例：必须按 baseline fullName + bodyHash 精确核对');
  }

  // 2d. H1–H8 锁死措辞
  const lockRe = /已定案\s*H1[–—-]H8|H1[–—-]H8[^。\n]{0,12}不要重开|不要重开[^。\n]{0,8}H1[–—-]H8/g;
  let km;
  while ((km = lockRe.exec(src)) !== null) {
    const ln = lineAt(src, km.index);
    if (/废除|禁止|不再|不得/.test(ln)) continue;
    push('E_LOCK_H1H8', km.index, '锁死实现细节的措辞（已定案 H1–H8 不要重开）：铁律锁原则不锁错误实现');
  }

  // 2e. scope 默认 project 永久放行指导句
  const scopeRe = /(?:默认\s*`?scope`?\s*(?:为|是|=|：|:)\s*`?project`?\s*(?:即|可|永久)?\s*(?:放行|永久放行)|`?scope`?\s*默认\s*(?:为|=|：)?\s*`?project`?[^\n。]{0,10}放行|scope=project[^\n。]{0,12}永久放行)/gi;
  let sm;
  while ((sm = scopeRe.exec(src)) !== null) {
    const ln = lineAt(src, sm.index);
    if (/禁止|不得|严禁|废除/.test(ln)) continue;
    push('E_SCOPE_PROJECT_DEFAULT', sm.index, '禁止指导 scope 默认 project 永久放行：ack scope 仅允许 finding/chapter');
  }

  // 2f. 麦基与《故事写作大师班》40 字内共现且无特鲁比澄清
  const trRe = /《故事写作大师班》/g;
  let tm;
  while ((tm = trRe.exec(src)) !== null) {
    const win = src.slice(Math.max(0, tm.index - 40), Math.min(src.length, tm.index + tm[0].length + 40));
    if (!win.includes('麦基')) continue;
    if (/特鲁比|Truby|非麦基|不是麦基/.test(win)) continue;
    push('E_TRUBY_ATTRIBUTION', tm.index, '文学归属错误：《故事写作大师班》（The Anatomy of Story）作者是约翰·特鲁比（John Truby），非麦基著作');
  }

  // 3. 必备锚点（不区分大小写）
  const lower = src.toLowerCase();
  for (const anchor of REQUIRED_ANCHORS) {
    const hit = anchor.any.some((needle) => lower.includes(needle.toLowerCase()));
    if (!hit) push('E_ANCHOR_MISSING', 0, `缺少必备锚点：${anchor.label}（候选任一：${anchor.any.join(' / ')}）`);
  }

  return {
    ok: errors.length === 0,
    errors,
    checkedPaths,
    checkedAnchors: REQUIRED_ANCHORS.length,
  };
}

export function runCli(argv = process.argv.slice(2)) {
  let promptPath = DEFAULT_PROMPT_PATH;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--prompt' && argv[i + 1]) {
      promptPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (a.startsWith('--prompt=')) {
      promptPath = path.resolve(a.slice('--prompt='.length));
    }
  }
  if (!fs.existsSync(promptPath)) {
    process.stdout.write(`check-prompt-v5 失败：提示词文件不存在 ${promptPath}\n`);
    process.exitCode = 1;
    return 1;
  }
  const text = fs.readFileSync(promptPath, 'utf8');
  const res = checkPromptText(text, { pluginRoot: DEFAULT_PLUGIN_ROOT });
  if (!res.ok) {
    process.stdout.write(`check-prompt-v5 失败：${promptPath} 共 ${res.errors.length} 处问题（检查路径引用 ${res.checkedPaths} 处、锚点 ${res.checkedAnchors} 项）：\n`);
    for (const e of res.errors) process.stdout.write(`  [${e.code}] 第 ${e.line} 行：${e.message}\n`);
    process.exitCode = 1;
    return 1;
  }
  process.stdout.write(`check-prompt-v5 通过：${promptPath}（引用路径 ${res.checkedPaths} 处存在性通过，必备锚点 ${res.checkedAnchors} 项齐全，禁用模式 0 命中）\n`);
  process.exitCode = 0;
  return 0;
}

const isDirectRun = Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) runCli();
