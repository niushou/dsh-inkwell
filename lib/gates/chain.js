/**
 * ★ 唯一判定链（铁律 2：所有写入口共用这一条链，没有旁路）。
 * 三个入口都调用 evaluate()：inkwell_gate_check 工具（预检）、tools/pre-execute 钩子（拦截原始写）、
 * inkwell_submit_chapter 工具（落盘前完整判定）。
 * 每步独立 try/catch：本地核心步骤异常 fail-closed（verdict='unavailable'，禁止晋升/提交）；
 * 外部 story CLI 不可用记 unavailable 步骤并触发默认 review_required 的 INK-GATE-COVERAGE（须作者放行）。
 * story CLI 输出契约（实测）：{ apiVersion, command, ok, data, diagnostics, writes }，
 * diagnostics 项：{ severity:'error'|'warning', file, chapter, message, code, check }。
 */
import fs from 'node:fs';
import path from 'node:path';
import { gatesLogger } from '../core/logger.js';
import { inkwellPaths } from '../core/paths.js';
import { parseYaml, splitFrontMatter } from '../core/yaml-lite.js';
import { findValidAck, loadAcksStrict, saveAckAtomic, sha256Hex } from '../core/ack-store.js';
import { OH_SCRIPTS, runOhScript } from './oh-runner.js';
import { checkDependencyClosure, checkHiddenEntities, checkWordCount } from './inkwell-rules.js';
import { evaluateOutlineContract } from './outline-contract.js';
import { checkStructureGate } from './structure-gate.js';
import { listChapters } from '../ledger/story-project.js';

const GATE_TO_SEVERITY = { blocking: 'S1', review_required: 'S2', advisory: 'S3' };
const REPEAT_CATEGORIES = new Set(['repeat', 'duplicate']);
const OH_TYPE_RULE = {
  'verbatim-repeat': 'INK-DIR-001', repeat: 'INK-DIR-001', truncation: 'INK-DIR-002',
  'mid-sentence-truncation': 'INK-DIR-002', placeholder: 'INK-DIR-003', refusal: 'INK-DIR-003',
  'meta-leak': 'INK-DIR-004', 'engineer-word': 'INK-DIR-005',
};
const REPEAT_TYPES = new Set(['verbatim-repeat', 'repeat', 'near-repeat', 'duplicate', 'duplication', 'echo']);
const LOCAL_CORE_STEP_IDS = new Set(['structure', 'word-count', 'dependency', 'mentions']);
const DESLOP_SKIP_PATTERN = /<!--[ \t]*去味[ \t]*(：|:)[ \t]*跳过[ \t]*-->/;

export const GATE_STEPS = Object.freeze([
  { id: 'outline', title: '细纲契约', gate: 'review_required', source: 'oh-story check-outline-contract' },
  { id: 'structure', title: '结构层（英雄之旅）', gate: 'review_required', source: '墨井规则 · lib/story/hero-journey' },
  { id: 'degeneration', title: '硬退化检查', gate: 'blocking', source: 'oh-story check-degeneration' },
  { id: 'ai-patterns', title: 'AI 腔高危句式', gate: 'review_required', source: 'oh-story check-ai-patterns' },
  { id: 'prose', title: '文风 lint', gate: 'review_required', source: 'story CLI prose' },
  { id: 'voices', title: '角色口吻雷同', gate: 'review_required', source: 'story CLI voices' },
  { id: 'mentions', title: '隐藏实体', gate: 'blocking', source: '本地规则 + story CLI mentions' },
  { id: 'names', title: '命名冲突', gate: 'blocking', source: 'story CLI names' },
  { id: 'word-count', title: '字数区间', gate: 'blocking', source: '墨井规则' },
  { id: 'dependency', title: '依赖闭合', gate: 'blocking', source: '墨井规则' },
  { id: 'continuity', title: '连续性合同', gate: 'blocking', source: 'story CLI continuity', commitOnly: true },
  { id: 'clues', title: '伏笔公平性', gate: 'review_required', source: 'story CLI clues', commitOnly: true },
]);

/** 读取放行凭据（严格模式：存储损坏抛 ACK_STORE_CORRUPT，绝不静默清空）。 */
export function loadAcks(projectRoot) {
  return loadAcksStrict(projectRoot);
}

/** 写放行凭据（同步校验参数并原子落盘；非法参数同步抛 ACK_INVALID）。 */
export function saveAck(projectRoot, ack, options = {}) {
  return saveAckAtomic(projectRoot, ack, options);
}

/** 统一 finding 结构（对齐 findings.schema.yaml）。 */
export function makeFinding({ ruleId, gate, category, location, evidence = '', issue, fix, source_scope }) {
  return {
    severity: GATE_TO_SEVERITY[gate] || 'S3', category, location: location || '', evidence, issue, fix,
    ...(source_scope ? { source_scope } : {}), gate, ruleId,
  };
}

function isInternalFailureFinding(f) {
  return f.ruleId === 'INK-GATE-INTERNAL' || f.internalFailure === true;
}

function internalFailureFinding(step, err) {
  return makeFinding({
    ruleId: 'INK-GATE-INTERNAL', gate: 'blocking', category: 'platform', location: step.source, evidence: '',
    issue: `门禁内部或本地确定性步骤「${step.title}」执行失败（fail-closed，禁止晋升）：${err && err.message ? err.message : String(err)}`,
    fix: '排查墨井配置/门禁输入/本地脚本异常并修复后重跑；不能凭外部不可用跳过本地核心判定。',
  });
}

/** 候选稿本地连续性预检：已故角色不得进入本章现实出场 cast（不依赖候选稿先落盘到 chapters/）。 */
function checkDeceasedInCandidateCast(projectRoot, castNames, location) {
  const out = [];
  try {
    const charDir = inkwellPaths(projectRoot).story.characters;
    if (!charDir || !fs.existsSync(charDir)) return out;
    const deceasedMap = new Map();
    for (const name of fs.readdirSync(charDir)) {
      if (!name.endsWith('.md')) continue;
      try {
        const full = path.join(charDir, name);
        if (!fs.statSync(full).isFile()) continue;
        const { frontMatter } = splitFrontMatter(fs.readFileSync(full, 'utf8'));
        if (!frontMatter) continue;
        const fm = parseYaml(frontMatter);
        if (!fm || typeof fm !== 'object') continue;
        const statusVal = fm.status ?? fm.life_status ?? fm['生命状态'];
        if (!statusVal || !/deceased|dead|已故|死亡/i.test(String(statusVal))) continue;
        const label = fm.name ? String(fm.name) : name.replace(/\.md$/, '');
        const names = [label, name.replace(/\.md$/, ''), ...[].concat(fm.aliases || [])].map((s) => String(s).trim()).filter(Boolean);
        for (const n of names) if (!deceasedMap.has(n)) deceasedMap.set(n, label);
      } catch { /* 单张角色卡不可读不阻断其它检查 */ }
    }
    const seenHit = new Set();
    for (const rawName of castNames || []) {
      const n = String(rawName || '').trim();
      if (!n || !deceasedMap.has(n) || seenHit.has(deceasedMap.get(n))) continue;
      seenHit.add(deceasedMap.get(n));
      out.push(makeFinding({
        ruleId: 'INK-CONT-DECEASED-CAST', gate: 'blocking', category: 'consistency', location,
        evidence: `${n}（角色卡标注状态：已故/deceased）`,
        issue: `连续性预检（候选稿）：已故角色「${deceasedMap.get(n)}」进入本章出场名单（cast 含「${n}」），疑似死人复活未交代`,
        fix: '核对角色存活状态设定；若属回忆/闪回，不要把已故角色列入本章现实 cast（细纲/候选稿 characters 与 candidateNames）；若确有复活情节须作者放行并补因果交代',
      }));
    }
  } catch { /* 本地预检自身异常不抛出门禁链 */ }
  return out;
}

function unavailableStepIdFromFinding(f) {
  if (!f || typeof f.ruleId !== 'string' || !f.ruleId.startsWith('INK-UNAVAILABLE-')) return null;
  return f.ruleId.slice('INK-UNAVAILABLE-'.length).toLowerCase() || null;
}

function fromOhFinding(raw, file, fallbackGate, fallbackCategory) {
  const severity = String(raw.severity || '');
  const gate = severity === 'blocking' ? 'blocking' : severity === 'review_required' ? 'review_required' : 'advisory';
  const type = String(raw.type || '');
  return makeFinding({
    ruleId: OH_TYPE_RULE[type] || `INK-OH-${type || 'UNKNOWN'}`,
    gate: gate === 'advisory' ? fallbackGate : gate,
    category: REPEAT_TYPES.has(type) ? 'repeat' : fallbackCategory,
    location: `${file}${raw.line ? `:${raw.line}` : ''}`,
    evidence: String(raw.excerpt || raw.evidence || ''),
    issue: String(raw.message || raw.issue || ''),
    fix: raw.fix || '按该条提示改写或由作者裁决',
  });
}

/** unavailable 提示（不是错误，是「这一步没跑成」）。 */
function unavailable(id, title, source, err) {
  return makeFinding({
    ruleId: `INK-UNAVAILABLE-${String(id).toUpperCase()}`, gate: 'advisory', category: 'platform',
    location: source, evidence: '',
    issue: `门禁步骤「${title}」本次未执行：${err && err.message ? err.message : String(err)}`,
    fix: '检查 story CLI 是否可用；不可用时改用手工 checklist 模式。',
  });
}

const unavailableFinding = (step, err) => unavailable(step.id, step.title, step.source, err);

/** 放行判定：命中 ack 且未过期 → 降级为 advisory；mode=revision 的重复类规则自动降级。 */
export function applyAck(finding, acks, ctx = {}) {
  const ack = findValidAck(finding, acks, ctx);
  if (ack) {
    Object.assign(finding, {
      gate: 'advisory', severity: GATE_TO_SEVERITY.advisory, acked: true, ackReason: ack.reason,
      ackBy: ack.by, ackAt: ack.at || ack.createdAt, ackId: ack.ackId || null, ackScope: ack.scope,
    });
    return finding;
  }
  if (ctx.mode === 'revision' && REPEAT_CATEGORIES.has(finding.category) && finding.gate === 'blocking') {
    Object.assign(finding, {
      gate: 'advisory', severity: GATE_TO_SEVERITY.advisory, autoDowngraded: 'revision-repeat',
    });
    finding.issue += '（修订模式：重复类提示已自动降为参考，无需作者放行即可通过该条）';
  }
  return finding;
}

/** 决定最终裁决。 */
export function decideVerdict(findings, strict) {
  const blocking = findings.filter((f) => f.gate === 'blocking');
  if (strict && blocking.length > 0) return 'block';
  if (findings.some((f) => f.gate === 'review_required')) return 'review';
  return 'pass';
}

/* ── story CLI 输出映射 ─────────────────────────────────────── */

/** 需要升级为 blocking 的连续性代码（死人复活 / 伏笔倒挂 / 章号缺口 = 必须阻断）。 */
export const BLOCKING_CONTINUITY_PATTERNS = Object.freeze([
  'deceased-in-cast', 'revive', 'planted-after', 'reveal-before', 'numbering-gap',
]);

/** diagnostics → finding。 */
export function fromDiagnostics(payload, location, fallbackGate, fallbackCategory, ruleId, escalate) {
  const diagnostics = payload && Array.isArray(payload.diagnostics) ? payload.diagnostics : [];
  return diagnostics.map((d) => {
    const severity = String(d.severity || '');
    let gate = severity === 'error' ? 'blocking' : severity === 'warning' ? 'review_required' : fallbackGate;
    const code = String(d.code || '');
    // current-chapter 是程序状态指针，由账本提交事务维护，不作为作者的机械裁决项。
    if (code === 'current-chapter-behind' || code === 'current-chapter-ahead') gate = 'advisory';
    else if (escalate && escalate.some((p) => code.includes(p))) gate = 'blocking';
    return makeFinding({
      ruleId: code ? `STORY-${code.toUpperCase()}` : ruleId, gate, category: fallbackCategory,
      location: d.file ? String(d.file) : location, evidence: '',
      issue: String(d.message || ''), fix: '按该条提示修正，或交作者裁决',
    });
  });
}

const PROSE_BUCKETS = [
  ['filterWords', 'IN-PROSE-FILTER'], ['adverbs', 'IN-PROSE-ADVERB'], ['plainTags', 'IN-PROSE-TAG'],
  ['bookisms', 'IN-PROSE-BOOKISM'], ['echoes', 'IN-PROSE-ECHO'], ['watch', 'IN-PROSE-WATCH'],
  ['variants', 'IN-PROSE-VARIANT'],
];

/** prose 的 analysis 数组 → finding。 */
export function fromProse(data, location) {
  if (!data) return [];
  const out = [];
  const pushItem = (ruleId, loc, word, issue, fix) => out.push(makeFinding({
    ruleId, gate: 'review_required', category: 'prose', location: loc, evidence: String(word), issue, fix,
  }));
  for (const chapter of Array.isArray(data.chapters) ? data.chapters : []) {
    const analysis = chapter.analysis || {};
    const file = chapter.file || location;
    for (const [key, prefix] of PROSE_BUCKETS) {
      for (const item of Array.isArray(analysis[key]) ? analysis[key] : []) {
        const word = typeof item === 'string' ? item : (item.word || item.text || item.value || '');
        const line = typeof item === 'object' && item.line ? `:${item.line}` : '';
        pushItem(`STORY-${prefix}`, `${file}${line}`, word, `文风检查：${key} 命中「${word}」`, '按该条提示改写，或交作者裁决');
      }
    }
  }
  for (const item of Array.isArray(data.phrases) ? data.phrases : []) {
    const phrase = typeof item === 'string' ? item : (item.phrase || item.text || '');
    pushItem('STORY-PROSE-PHRASE', location, phrase, `重复短语：「${phrase}」`, '确认是否为有意复沓，否则改写');
  }
  for (const item of Array.isArray(data.similarNames) ? data.similarNames : []) {
    const name = typeof item === 'string' ? item : (item.name || item.text || '');
    pushItem('STORY-PROSE-SIMILARNAME', location, name, `相似姓名：「${name}」`, '确认读者是否能区分，必要时改名');
  }
  return out;
}

/** voices 的 profiles → finding。 */
export function fromVoices(data, location) {
  if (!data) return [];
  const out = [];
  for (const profile of Array.isArray(data.profiles) ? data.profiles : []) {
    const name = profile.character || profile.name || profile.id || '未署名台词';
    const issues = [];
    for (const [key, label] of [['avoid', '口吻回避词'], ['unused', '未使用的口吻词'], ['alike', '与其他角色过于相似']]) {
      const list = Array.isArray(profile[key]) ? profile[key] : [];
      if (list.length > 0) issues.push(`${label}：${list.join('、')}`);
    }
    if (profile.avoidWords) issues.push(`口吻回避词：${[].concat(profile.avoidWords).join('、')}`);
    if (issues.length > 0) {
      out.push(makeFinding({
        ruleId: 'STORY-VOICE-MISMATCH', gate: 'review_required', category: 'character', location,
        evidence: String(name), issue: `角色口吻检查：${name} — ${issues.join('；')}`,
        fix: '按角色卡调整台词节奏，或交作者裁决',
      }));
    }
  }
  if (data.unattributed > 0) {
    out.push(makeFinding({
      ruleId: 'STORY-VOICE-UNATTRIBUTED', gate: 'review_required', category: 'character', location,
      evidence: '', issue: `有 ${data.unattributed} 句台词无法归属到角色`,
      fix: '给这些台词标注说话人，或确认它们是环境音',
    }));
  }
  return out;
}

/** names 的 clashes / lookalikes → finding。 */
export function fromNames(data, location) {
  if (!data) return [];
  const out = [];
  for (const item of Array.isArray(data.names) ? data.names : []) {
    const name = item.name || '';
    const clashes = Array.isArray(item.clashes) ? item.clashes : [];
    const lookalikes = Array.isArray(item.lookalikes) ? item.lookalikes : [];
    if (clashes.length > 0) {
      out.push(makeFinding({
        ruleId: 'STORY-NAME-CLASH', gate: 'blocking', category: 'consistency', location, evidence: name,
        issue: `命名冲突：「${name}」与既有实体 ${clashes.join('、')} 重名`, fix: '改名或调整既有实体，二选一',
      }));
    } else if (lookalikes.length > 0) {
      out.push(makeFinding({
        ruleId: 'STORY-NAME-LOOKALIKE', gate: 'review_required', category: 'consistency', location, evidence: name,
        issue: `相似姓名：「${name}」与 ${lookalikes.join('、')} 形近`, fix: '确认读者能否区分，必要时改名',
      }));
    }
  }
  return out;
}

/** clues 的 rows → finding（伏笔公平性）。 */
export function fromClues(data, location) {
  if (!data) return [];
  const out = [];
  for (const row of Array.isArray(data.rows) ? data.rows : []) {
    const problems = [];
    if (row.latePlant) problems.push('埋设过晚');
    if (row.unplantedReveal) problems.push('揭示未被埋设');
    if (row.undDebunkedRedHerring) problems.push('红鲱鱼未被揭穿');
    if (row.issues && Array.isArray(row.issues)) problems.push(...row.issues);
    if (problems.length > 0) {
      out.push(makeFinding({
        ruleId: 'STORY-CLUE-FAIRNESS', gate: 'review_required', category: 'structure', location,
        evidence: String(row.id || row.title || ''),
        issue: `伏笔公平性：${row.id || row.title || ''} — ${problems.join('；')}`,
        fix: '调整埋设或揭示章号，或交作者裁决',
      }));
    }
  }
  return out;
}

/* ── 判定链主体 ─────────────────────────────────────────────── */

/** 正文前 6 行含跳过标记 → 下游 oh 脚本降级为 advisory（正则与 vendor 脚本一致）。 */
export function hasSkipMarker(text) {
  const head = String(text || '').replace(/^\ufeff/, '').split(/\r?\n/).slice(0, 6).join('\n');
  return DESLOP_SKIP_PATTERN.test(head);
}

/**
 * 跑完整判定链（见文件头契约）。
 * @param {object} ctx 见 docs/ARCHITECTURE.md 的 GateContext；常用字段：projectRoot, chapterPath, chapter, mode,
 *   strict, config, storyCli, targetWords, requiredScenes, listedNames, allNames, candidateNames, forCommit, stepOverrides。
 */
export async function evaluate(ctx) {
  const projectRoot = path.resolve(ctx.projectRoot);
  const strict = ctx.strict !== false;
  const mode = ctx.mode === 'revision' ? 'revision' : 'append';
  const file = ctx.chapterPath ? path.resolve(ctx.chapterPath) : '';
  const cfg = ctx.config || {};
  const overrides = ctx.stepOverrides && typeof ctx.stepOverrides === 'object' ? ctx.stepOverrides : {};
  const preFailureReasons = [];
  const internalFindings = [];
  const pushInternal = (finding) => { finding.internalFailure = true; internalFindings.push(finding); };

  let text = '';
  try {
    if (!file) throw new Error('未提供 chapterPath');
    if (!fs.existsSync(file)) throw new Error(`章节文件不存在：${file}`);
    if (!fs.statSync(file).isFile()) throw new Error(`章节路径不是普通文件：${file}`);
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    preFailureReasons.push(`章节正文读取失败：${msg}`);
    pushInternal(makeFinding({
      ruleId: 'INK-GATE-INTERNAL', gate: 'blocking', category: 'platform', location: file || '(empty)', evidence: '',
      issue: `门禁输入正文不可读（fail-closed）：${msg}`, fix: '确认候选稿路径存在且可读后再提交门禁。',
    }));
  }
  if (cfg._fileError) {
    preFailureReasons.push(`配置文件损坏：${cfg._fileError}`);
    pushInternal(makeFinding({
      ruleId: 'INK-GATE-INTERNAL', gate: 'blocking', category: 'platform', location: '墨井/config.json',
      evidence: String(cfg._fileError), issue: `墨井配置文件损坏，禁止按默认值放行（fail-closed）：${cfg._fileError}`,
      fix: '修复或备份重建 墨井/config.json 后重新执行门禁。',
    }));
  }

  let acks = [];
  try { acks = loadAcks(projectRoot); } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    preFailureReasons.push(`放行凭据读取失败：${msg}`);
    pushInternal(makeFinding({
      ruleId: 'INK-GATE-INTERNAL', gate: 'blocking', category: 'platform', location: '墨井/audit/acks.json',
      evidence: String(err && err.code || ''),
      issue: `放行凭据存储不可信，禁止凭缓存或空列表放行（fail-closed）：${msg}`,
      fix: '从备份恢复或人工核对 墨井/audit/acks.json，由作者重新签发凭据。',
    }));
  }

  const contentSha256 = sha256Hex(text);
  const cli = ctx.storyCli || null;
  const steps = GATE_STEPS.filter((s) => !s.commitOnly || ctx.forCommit);
  const findings = [];
  const usage = {};
  const contractStrict = ctx.outlineContractStrict ?? cfg.outlineContractStrict ?? false;
  const heroRequired = ctx.heroJourneyRequired ?? cfg.heroJourneyRequired ?? false;
  const maxStageJump = ctx.maxStageJump ?? cfg.heroMaxStageJump;
  const positiveTargets = Array.isArray(ctx.targetWords) ? ctx.targetWords.filter((n) => Number(n) > 0) : [];
  const castOf = () => (Array.isArray(ctx.candidateNames) && ctx.candidateNames.length > 0 ? ctx.candidateNames : (ctx.listedNames || []));
  const hasCli = (name) => Boolean(cli && cli.available && cli.has(name));
  // 同一次评估内 6 个外部命令共享一份项目内容指纹：只遍历/哈希项目一次，避免重复 IO
  let sharedFp;
  const fpOf = () => {
    if (sharedFp === undefined) {
      sharedFp = cli && typeof cli.fingerprint === 'function' ? cli.fingerprint(projectRoot) : null;
    }
    return sharedFp;
  };

  const stepImpls = {
    outline: async () => {
      const r = await evaluateOutlineContract({ projectRoot, chapter: ctx.chapter, outlinePath: ctx.outlinePath, strict: contractStrict });
      if (!r.ran) {
        if (r.status === 'skipped') return { skipped: true, findings: [] };
        throw new Error(r.error || 'check-outline-contract 执行失败');
      }
      // 宽松口径：vendor blocking 先降为 review_required；只有 outlineContractStrict 才保持阻断
      return r.findings.map((f) => makeFinding({
        ...f, gate: f.gate === 'blocking' && !contractStrict ? 'review_required' : f.gate, category: f.category || 'outline',
      }));
    },
    structure: async () => {
      const r = checkStructureGate({ projectRoot, chapter: ctx.chapter, outlinePath: ctx.outlinePath, required: heroRequired, maxStageJump });
      const out = (r.findings || []).map((f) => makeFinding(f));
      // 章号—frontmatter.number 一致性（防止改名/复制章节造成账本串号）
      try {
        for (const c of listChapters(projectRoot)) {
          const fmNum = c.frontMatter && Number(c.frontMatter.number);
          if (Number.isInteger(fmNum) && fmNum !== Number(c.number)) {
            out.push(makeFinding({
              ruleId: 'INK-CHAPTER-NUMBER-MISMATCH', gate: 'review_required', category: 'consistency',
              location: c.file, evidence: `number: ${fmNum}`,
              issue: `章节文件 ${c.id} 的 frontmatter number（${fmNum}）与文件名章号（${c.number}）不一致`,
              fix: '把 frontmatter 的 number 改为与文件名一致，或由作者裁决接受',
            }));
          }
        }
      } catch { /* 章节目录异常由其余步骤 fail-closed 处理 */ }
      return out;
    },
    degeneration: async () => {
      const r = await runOhScript(OH_SCRIPTS.degeneration, ['--check', '--json', file], { cacheRoot: projectRoot });
      if (!r.ok) throw new Error(r.error || 'check-degeneration 执行失败');
      return r.findings.map((f) => fromOhFinding(f, file, 'blocking', 'prose'));
    },
    'ai-patterns': async () => {
      const args = ['--check', '--json', file];
      if (hasSkipMarker(text)) args.push('--respect-skip');
      const r = await runOhScript(OH_SCRIPTS.aiPatterns, args, { cacheRoot: projectRoot });
      if (!r.ok) throw new Error(r.error || 'check-ai-patterns 执行失败');
      return r.findings.map((f) => fromOhFinding(f, file, 'review_required', 'prose'));
    },
    prose: async () => {
      if (!hasCli('prose')) throw new Error('story CLI prose 不可用');
      return fromProse(await cli.prose(text, projectRoot, fpOf()), file);
    },
    voices: async () => {
      if (!hasCli('voices')) throw new Error('story CLI voices 不可用');
      return fromVoices(await cli.voices(text, projectRoot, fpOf()), file);
    },
    mentions: async () => {
      const out = [];
      const local = checkHiddenEntities({ text, listedNames: ctx.listedNames || [], allNames: ctx.allNames || [], location: file });
      if (!local.ok && local.finding) out.push(local.finding);
      if (hasCli('mentions')) {
        try { out.push(...fromDiagnostics(await cli.mentions(projectRoot, [], fpOf()), file, 'blocking', 'knowledge', 'INK-MENT-002')); } catch (err) {
          out.push(unavailable('mentions', '隐藏实体', 'story CLI mentions', err));
        }
      } else out.push(unavailable('mentions', '隐藏实体', 'story CLI mentions', new Error('story CLI mentions 不可用')));
      return out;
    },
    names: async () => {
      if (!hasCli('names')) throw new Error('story CLI names 不可用');
      const candidates = castOf();
      if (candidates.length === 0) return [];
      return fromNames(await cli.names(projectRoot, candidates, fpOf()), file);
    },
    'word-count': async () => {
      if (positiveTargets.length === 0) return { skipped: true, findings: [] };
      const r = checkWordCount({
        text, targetWords: positiveTargets[0],
        tolerance: ctx.wordCountTolerance ?? cfg.wordCountTolerance ?? 0.15, location: file,
      });
      return r.finding ? [r.finding] : [];
    },
    dependency: async () => {
      const r = checkDependencyClosure({ text, requiredScenes: ctx.requiredScenes || [], location: ctx.outlinePath || file });
      return r.findings || (r.finding ? [r.finding] : []);
    },
    continuity: async () => {
      const out = checkDeceasedInCandidateCast(projectRoot, castOf(), file);
      if (hasCli('continuity')) {
        try {
          out.push(...fromDiagnostics(await cli.continuity(projectRoot, fpOf()), projectRoot, 'blocking', 'consistency', 'INK-CONT-001', BLOCKING_CONTINUITY_PATTERNS));
        } catch (err) { out.push(unavailable('continuity', '连续性合同', 'story CLI continuity', err)); }
      } else out.push(unavailable('continuity', '连续性合同', 'story CLI continuity', new Error('story CLI continuity 不可用')));
      return out;
    },
    clues: async () => {
      if (!hasCli('clues')) throw new Error('story CLI clues 不可用');
      const payload = await cli.clues(projectRoot, fpOf());
      return [...fromDiagnostics(payload, projectRoot, 'review_required', 'structure', 'INK-CLUE-001'), ...fromClues(payload && payload.data, projectRoot)];
    },
  };

  let localFailure = preFailureReasons.length > 0;
  const unavailableStepSet = new Set();

  // 各步骤互不依赖（只读正文/细纲/角色卡，或调用外部 CLI），并发执行压缩墙钟时间；
  // 结果仍按 GATE_STEPS 原顺序汇总，findings 顺序、ack 应用、usage 与串行时一致。
  const runStep = async (step) => {
    const started = Date.now();
    if (step.id === 'word-count' && positiveTargets.length === 0 && !overrides['word-count']) {
      return { step, earlySkipped: true, ms: 0 };
    }
    let stepFindings = [];
    let wasSkipped = false;
    let status = 'pass';
    let internalErr = null;
    let outerFailed = false;
    try {
      const impl = overrides[step.id] || stepImpls[step.id];
      if (typeof impl !== 'function') throw new Error(`未实现的门禁步骤：${step.id}`);
      const rawOut = await impl();
      if (rawOut && !Array.isArray(rawOut) && typeof rawOut === 'object' && Array.isArray(rawOut.findings)) {
        wasSkipped = rawOut.skipped === true;
        stepFindings = rawOut.findings.slice();
      } else {
        stepFindings = Array.isArray(rawOut) ? rawOut.slice() : [];
      }
    } catch (err) {
      outerFailed = true;
      if (LOCAL_CORE_STEP_IDS.has(step.id) || (step.id === 'outline' && contractStrict) || overrides[step.id]) {
        internalErr = err;
        status = 'block';
      } else {
        stepFindings = [unavailableFinding(step, err)];
        status = 'unavailable';
      }
    }
    return { step, ms: Date.now() - started, stepFindings, wasSkipped, status, internalErr, outerFailed };
  };

  for (const result of await Promise.all(steps.map((step) => runStep(step)))) {
    const { step } = result;
    if (result.earlySkipped) {
      usage[step.id] = { ms: 0, status: 'skipped', count: 0 };
      continue;
    }
    const { stepFindings, wasSkipped, internalErr, outerFailed } = result;
    let { status } = result;
    if (internalErr) {
      localFailure = true;
      const f = internalFailureFinding(step, internalErr);
      f.internalFailure = true;
      internalFindings.push(f);
    }
    const effectiveList = [];
    for (const f of stepFindings) {
      const effective = applyAck(f, acks, { mode, chapter: ctx.chapter, contentSha256 });
      if (!strict && effective.gate === 'blocking' && !isInternalFailureFinding(effective)) {
        effective.ruleGate = 'blocking';
        effective.gate = 'review_required';
        effective.severity = GATE_TO_SEVERITY.review_required;
        effective.lenient = true;
      }
      effectiveList.push(effective);
      findings.push(effective);
    }
    const stepUnavailableIds = new Set(stepFindings.map(unavailableStepIdFromFinding).filter(Boolean));
    for (const id of stepUnavailableIds) unavailableStepSet.add(id);
    if (status === 'unavailable') unavailableStepSet.add(step.id);

    if (internalErr) {
      status = 'block';
    } else if (wasSkipped && !outerFailed) {
      status = 'skipped';
    } else if (status !== 'unavailable') {
      status = effectiveList.some((f) => f.gate === 'blocking') ? 'block'
        : effectiveList.some((f) => f.gate === 'review_required') ? 'review' : 'pass';
      if (status !== 'block' && stepUnavailableIds.has(step.id) && !LOCAL_CORE_STEP_IDS.has(step.id)) status = 'unavailable';
    }
    usage[step.id] = { ms: result.ms, status, count: effectiveList.length };
  }

  for (const f of internalFindings) {
    if (!strict) f.ruleGate = 'blocking'; // 内部失败永不因 strict=false 降级放行
    findings.push(f);
  }

  const outlineCandidates = Array.isArray(ctx.outlineCandidates) ? ctx.outlineCandidates : [];
  const ambiguousOutline = ctx.ambiguousOutline === true || outlineCandidates.length > 1;
  if (ambiguousOutline) {
    findings.push(makeFinding({
      ruleId: 'INK-OUTLINE-AMBIGUOUS', gate: 'advisory', category: 'structure', location: ctx.outlinePath || '',
      evidence: outlineCandidates.map((p) => path.basename(String(p))).join(', ') || 'multiple outline candidates',
      issue: `本章匹配到 ${outlineCandidates.length || '多'} 份候选细纲（ambiguousOutline=true），已按确定性优先级选用 ${ctx.outlinePath ? path.basename(String(ctx.outlinePath)) : '（未选中）'}，请确认未误用旧稿或他章细纲`,
      fix: '清理大纲目录中重复的细纲命名（统一为 细纲_第NNN章.md），或用显式 outlinePath 指定唯一细纲',
    }));
  }

  const unavailableSteps = [...unavailableStepSet].sort();
  const coverageComplete = unavailableSteps.length === 0;
  if (!coverageComplete) {
    const stepLabel = (id) => {
      const found = GATE_STEPS.find((s) => s.id === id);
      return found ? `${id}（${found.title}）` : id;
    };
    const coverageFinding = makeFinding({
      ruleId: 'INK-GATE-COVERAGE', gate: 'review_required', category: 'gate-coverage',
      location: unavailableSteps.join(', '), evidence: unavailableSteps.join(', '),
      issue: `外部深度检查未完整运行（未执行步骤：${unavailableSteps.map(stepLabel).join('、')}；coverageComplete=false）。本地确定性门禁已完成，但在补齐外部检查或经作者知情放行前，本章不具备晋升或提交资格。`,
      fix: `恢复 story CLI / 外部脚本后重跑完整门禁（当前候选稿 SHA256=${contentSha256}）；若确属离线环境，须由作者本人执行 inkwell ack --rule INK-GATE-COVERAGE --scope chapter --chapter ${ctx.chapter ?? '<章号>'} --candidate-sha256 ${contentSha256} --reason "<放行理由>" 放行（模型不得代签）。`,
    });
    const applied = applyAck(coverageFinding, acks, { mode, chapter: ctx.chapter, contentSha256 });
    if (!strict && applied.gate === 'review_required' && !applied.acked) applied.lenient = true;
    findings.push(applied);
  }

  const verdict = localFailure ? 'unavailable' : decideVerdict(findings, strict);
  const canPromote = !localFailure && verdict === 'pass';
  try {
    gatesLogger(projectRoot).write({
      kind: 'gate', verdict, chapter: ctx.chapter ?? null, file: file ? path.basename(file) : null,
      mode, strict, usage, coverageComplete, unavailableSteps, localFailure,
      findings: findings.map((f) => ({
        ruleId: f.ruleId, gate: f.gate, severity: f.severity, category: f.category,
        location: f.location, issue: f.issue, acked: Boolean(f.acked),
        ...(Array.isArray(f.reviewers) && f.reviewers.length > 0 ? { reviewers: f.reviewers } : {}),
      })),
    });
  } catch { /* 审计写失败不改变判定结果 */ }

  const outlinePathRel = (() => {
    if (!ctx.outlinePath) return null;
    const absO = path.resolve(String(ctx.outlinePath));
    const relO = path.relative(projectRoot, absO);
    return relO && !relO.startsWith('..') && !path.isAbsolute(relO) ? relO.split(path.sep).join('/') : path.basename(absO);
  })();

  return {
    verdict, findings, usage, acks, strict, mode, chapter: ctx.chapter ?? null,
    file: ctx.chapterPath || file, contentSha256, unavailableSteps,
    stepStatuses: Object.fromEntries(Object.entries(usage).map(([k, v]) => [k, v.status])),
    coverageComplete, localFailure,
    inputSummary: {
      chapter: ctx.chapter ?? null, contentSha256, mode, strict, forCommit: Boolean(ctx.forCommit),
      steps: steps.map((s) => s.id), missingTargetWords: positiveTargets.length === 0,
      targetWords: positiveTargets.map((n) => Math.round(Number(n))), hasOutline: Boolean(ctx.outlinePath),
      outlinePath: outlinePathRel, ambiguousOutline,
      listedNamesCount: Array.isArray(ctx.listedNames) ? ctx.listedNames.length : 0,
      allNamesCount: Array.isArray(ctx.allNames) ? ctx.allNames.length : 0,
      candidateNamesCount: Array.isArray(ctx.candidateNames) ? ctx.candidateNames.length : 0,
      requiredScenesCount: Array.isArray(ctx.requiredScenes) ? ctx.requiredScenes.length : 0,
    },
    canPromote, canCommit: canPromote,
  };
}
