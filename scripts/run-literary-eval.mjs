import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseYaml, splitFrontMatter, joinFrontMatter } from '../lib/core/yaml-lite.js';
import { countWords } from '../lib/core/tokens.js';
import { checkStructureGate, inspectStructure } from '../lib/gates/structure-gate.js';
import { checkDependencyClosure } from '../lib/gates/inkwell-rules.js';
import { buildGateInput } from '../lib/gates/gate-input.js';
import { evaluate } from '../lib/gates/chain.js';
import { resolveOutlineFile } from '../lib/gates/outline-contract.js';
import { prepareChapterRun, recordCandidateAndReview } from '../lib/orchestrator/pipeline.js';

const FIXTURE_DIR = fileURLToPath(new URL('../test/fixtures/literary/', import.meta.url));
const ALL_CAST = ['沈桥', '阿禾', '老宋'];
const HERO_KEYS = ['stage', 'track', 'function', 'turn', 'arc', 'end_state', 'order', 'regression'];

const PARAMETER_POLICY = Object.freeze({
  heroJourneyRequired: true,
  maxStageJump: 4,
  outlineContractStrict: true,
  strict: true,
  storyCli: null,
  wordCountTolerance: 0.15,
  splitRule: '每家族 5 个不同 templateFamily，索引 0..2 进 dev、3..4 进 held-out（60% / 40%，按 templateFamily 分组零跨集泄漏）',
  heldOutPolicy: 'held-out 参数与 dev 完全一致、运行前冻结；held-out 终评只执行一次，不按终评结果回头调参',
});

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function pad3(n) {
  return String(n).padStart(3, '0');
}

function outlineBodyText(opts = {}) {
  const emotion = opts.emotion || '平静观察 → 疑虑加深';
  const goalChoice = opts.goalChoice || '查明雨港潮汛异常的原因并作出当夜的选择';
  const coreEvent = opts.coreEvent || '潮汛异常牵动灯塔、渡口与钟楼三方关系';
  const hook = opts.hook || '潮位尺上多出一道不合时令的刻痕';
  const lines = {
    cause: opts.cause || '潮位异变引起人物注意',
    develop: opts.develop || '各方信息差在渡口与灯室之间碰撞',
    turn: opts.turn || '关键细节揭穿原有假设',
    climax: opts.climax || '人物必须在两个代价之间作出取舍',
    end: opts.end || '选择落地并留下新的悬念',
  };
  return [
    `- 核心事件：${coreEvent}`,
    '- 属于哪段剧情：英雄之旅阶段坐标推进段',
    `- 章首钩子：${hook}`,
    '- 爽点：细节证据链收束反转',
    `- 目标情绪：${emotion}`,
    `- 主角目标/关键选择：${goalChoice}`,
    '- 字数目标：600',
    '',
    '### 这章怎么走',
    `- 起因：${lines.cause}`,
    `- 发展：${lines.develop}`,
    `- 转折：${lines.turn}`,
    `- 高潮：${lines.climax}`,
    `- 结尾：${lines.end}`,
    '',
    '### 情节安排',
    `1. ${lines.cause}；2. ${lines.develop}；3. ${lines.turn}；4. ${lines.end}。`,
    '',
    '### 人物关系和出场顺序',
    '沈桥 → 阿禾 → 老宋（各自携带不同信息差依次出场）。',
    '',
    '### 情节细化',
    '| # | 情节点 | 作用 |',
    '| --- | --- | --- |',
    `| 1 | ${coreEvent}（铺陈现场） | 建立局面 |`,
    `| 2 | ${lines.turn}（推进分歧） | 加压试探 |`,
    `| 3 | ${lines.climax}（落定选择） | 关键转折 |`,
    '',
  ].join('\n');
}

function outlineFrontMatter(ch, spec, baseFm = null, exactWords = null) {
  const baseHero = (baseFm && baseFm.hero_journey) || {};
  const hero = {};
  for (const k of HERO_KEYS) {
    if (spec && spec[k] !== undefined) hero[k] = spec[k];
    else if (baseHero[k] !== undefined) hero[k] = baseHero[k];
  }
  if (hero.track === undefined) hero.track = 'main';
  return {
    title: (spec && spec.title) || (baseFm && baseFm.title) || `第${ch}章细纲（合成文学评测）`,
    chapter: ch,
    characters: ALL_CAST.slice(),
    target_words: exactWords || (baseFm && baseFm.target_words) || 450,
    story_time: (spec && spec.story_time) || (baseFm && baseFm.story_time) || `雨港潮汛第${ch}日`,
    required_scenes: (spec && Array.isArray(spec.required_scenes))
      ? spec.required_scenes.slice()
      : ((baseFm && Array.isArray(baseFm.required_scenes)) ? baseFm.required_scenes.slice() : []),
    hero_journey: hero,
  };
}

function loadFixtureCatalog() {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'catalog.json'), 'utf8'));
}

export function listFixtureFiles() {
  const out = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile()) {
        const rel = path.relative(FIXTURE_DIR, abs).split(path.sep).join('/');
        const buf = fs.readFileSync(abs);
        out.push({ path: rel, sha256: sha256Hex(buf), bytes: buf.length });
      }
    }
  };
  walk(FIXTURE_DIR);
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

export function computeFixturesSha256() {
  const files = listFixtureFiles();
  const payload = files.map((f) => `${f.path}\0${f.sha256}\n`).join('');
  return sha256Hex(Buffer.from(payload, 'utf8'));
}

export function getEvalDisclaimers() {
  return {
    unverifiedLiteraryMetrics: [
      {
        key: 'mckeeGapAndDilemmaJudgment',
        metric: '麦基式期望—结果落差精度与两难危机深度判断准确率',
        status: 'UNVERIFIED',
        reason: '本轮禁用真实 API key、零外部模型调用；静态机械规则不判语义级场景转折与道德两难质量，离线只验证结构/依赖机械规则与审校回执 grounding 协议。',
        reproduceSteps: [
          '在隔离临时 DSH_HOME 与独立测试项目中配置有权使用的真实模型提供方与真实 API key（严禁在共享仓库落盘 key）。',
          '使用 P1（强场景）与 W1（弱场景）及对应真实模型审校角色（continuity / lint / chief）运行完整写章与多角色审校流程，回执必须走 REVIEW_RECEIPT_SCHEMA。',
          '由作者与独立审校盲评标注场景期望落差、价值电荷翻转与两难压力，再计算模型审校 verdict 与人工标注的一致率；报告分母与置信区间。',
        ],
      },
      {
        key: 'deslopImprovementRate',
        metric: '去 AI 味改写前后读者盲测偏好提升率与文风保持率',
        status: 'UNVERIFIED',
        reason: '本轮未调用真实生成模型，也未做读者盲测；离线 chain 只统计词法/重复/套话机械命中，不能证明文学润色效果。',
        reproduceSteps: [
          '准备同一批原创待改写段落，冻结 prompt 与模型路由参数并记录模型版本。',
          '对比改写前后文本在机械指标（INK-OH-* / 退化率）与盲测读者偏好上的变化，报告样本量与统计检验。',
          '另用作者本人风格样本校验 P4 类个人文风与方言复沓未被误删。',
        ],
      },
      {
        key: 'weakAndStyleJudgeAgreement',
        metric: '弱场景识别（W1）与多 POV/倒叙审美判断的模型间及人机一致性',
        status: 'UNVERIFIED',
        reason: 'W1 的 mock 审校回执由评测脚本给定，只验证协议能否把审美分歧转交作者裁决，不验证模型是否能自主识别弱场景或欣赏个人文风。',
        reproduceSteps: [
          '在不预置 verdict 的条件下让真实 continuity / lint / chief 模型独立审读 W1、P2、P3、P4 全集。',
          '统计各角色回执 schema 合规率、stopReason=completed 比例、Unknown 率与 grounding 后误报/漏报率。',
          '与作者终审裁决做 Cohen kappa 一致性检验，原始回执与 sha256 一并归档。',
        ],
      },
    ],
    disclaimer: '本评测为离线合成 fixture 评测：mock 审校回执评测只验证协议解析与 grounding/合流/状态机行为，不证明模型文学品味，也不等于文学品味已通过 AI 验证。W1（弱场景）机械层 0 blocking 是诚实记录——静态规则本就不应冒充麦基转折裁判，审美分歧交给带逐字证据的 review 协议进入作者裁决。N2/N4 属 review_required 级检出（须作者裁决），N1/N3 属 blocking 级阻断，报告分档说明不混为一谈。',
    environmentalOfflineNote: '离线 storyCli:null 下，prose/voices/names/continuity/clues 等外部 story CLI 步骤产生 INK-UNAVAILABLE-* advisory，coverageComplete=false 触发 INK-GATE-COVERAGE（review_required，附作者 ack 提示）。两者是设计内作者知情放行项，不计入正样本 blocking 误拦（positiveFalseBlockRate 只统计未放行 blocking）。在需要单独验证审校 grounding/protocol 状态机的子运行（N5 的 A 组、P4 审校子运行、W1 协议演示）中，通过生产原生依赖注入点 opts.deps.runPipelineGate 注入固定 clean-pass 本地门禁结果并显式标注 localGateMode="stubbed-local-pass"；每个此类样本同时另跑不注入 stub 的真实 chain.evaluate（crossCheck）或真实全链 recordCandidateAndReview（N5 的 B1/B2/B3 全部走真实本地链）交叉验证。',
  };
}

function isEnvironmentalFinding(f) {
  const id = String(f.ruleId || '');
  return id.startsWith('INK-UNAVAILABLE') || id === 'INK-GATE-COVERAGE' || f.category === 'gate-coverage';
}

function summarizeChain(res) {
  const findings = Array.isArray(res.findings) ? res.findings : [];
  const active = findings.filter((f) => !f.acked);
  const nonEnv = active.filter((f) => !isEnvironmentalFinding(f));
  return {
    verdict: res.verdict,
    canPromote: res.canPromote,
    localFailure: Boolean(res.localFailure),
    coverageComplete: Boolean(res.coverageComplete),
    blockingCount: active.filter((f) => f.gate === 'blocking').length,
    reviewRequiredCount: active.filter((f) => f.gate === 'review_required').length,
    advisoryCount: active.filter((f) => f.gate === 'advisory').length,
    structureStepStatus: res.stepStatuses ? res.stepStatuses.structure : null,
    nonEnvironmentalFindings: nonEnv.map((f) => ({
      ruleId: f.ruleId || null,
      gate: f.gate || null,
      category: f.category || null,
      issue: String(f.issue || '').slice(0, 160),
    })),
    environmentalCounts: {
      unavailableAdvisory: active.filter((f) => String(f.ruleId || '').startsWith('INK-UNAVAILABLE')).length,
      coverageNotice: active.filter((f) => isEnvironmentalFinding(f) && !String(f.ruleId || '').startsWith('INK-UNAVAILABLE')).length,
    },
  };
}

function hasRule(findings, ruleId, gate = null) {
  return (findings || []).some((f) => f.ruleId === ruleId && (!gate || f.gate === gate) && !f.acked);
}

function ruleIdsOf(findings) {
  return (findings || []).map((f) => f.ruleId);
}

function materializeProject(sample) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inkwell-lit-'));
  const outlineDir = path.join(root, '大纲');
  try {
    fs.mkdirSync(outlineDir, { recursive: true });
    fs.mkdirSync(path.join(root, '.inkwell', 'staging'), { recursive: true });
    fs.cpSync(path.join(FIXTURE_DIR, 'story.md'), path.join(root, 'story.md'));
    fs.cpSync(path.join(FIXTURE_DIR, 'characters'), path.join(root, 'characters'), { recursive: true });
    fs.cpSync(path.join(FIXTURE_DIR, 'chapters'), path.join(root, 'chapters'), { recursive: true });

    const targetWordsExact = countWords(joinFrontMatter({
      title: `合成评测草稿 ${sample.id}`,
      chapter: sample.targetChapter,
      characters: ALL_CAST.slice(),
    }, sample.draftBody));

    const writeOutline = (ch, spec, baseFm, exactWords, explicitFileName) => {
      const fm = outlineFrontMatter(ch, spec, baseFm, exactWords);
      const body = outlineBodyText({
        coreEvent: fm.hero_journey.function || `第${ch}章核心推进`,
        turn: fm.hero_journey.turn || `第${ch}章关键转折`,
        goalChoice: fm.hero_journey.function || '推进本章目标并承担选择后果',
        emotion: fm.hero_journey.arc || '平稳 → 变化',
        cause: fm.required_scenes[0] || fm.hero_journey.function || '情节起因',
        develop: fm.hero_journey.turn || '情节发展',
      });
      const fileName = explicitFileName || `细纲_第${pad3(ch)}章.md`;
      fs.writeFileSync(path.join(outlineDir, fileName), joinFrontMatter(fm, body), 'utf8');
    };

    if (sample.onlyOutlines && typeof sample.onlyOutlines === 'object') {
      for (const [key, spec] of Object.entries(sample.onlyOutlines)) {
        const explicitFileName = (sample.expect && sample.expect.existingOutlineFileName
          && String(sample.expect.existingOnlyOutlineChapter) === String(key))
          ? sample.expect.existingOutlineFileName
          : `细纲_第${key}章.md`;
        writeOutline(Number(key), spec, null, targetWordsExact, explicitFileName);
      }
    } else {
      for (let ch = 1; ch <= 5; ch += 1) {
        const baseText = fs.readFileSync(path.join(FIXTURE_DIR, '大纲', `细纲_第${pad3(ch)}章.md`), 'utf8');
        const baseFm = parseYaml(splitFrontMatter(baseText).frontMatter);
        const override = sample.outlineOverrides && sample.outlineOverrides[String(ch)];
        writeOutline(ch, override || {}, baseFm, targetWordsExact);
      }
      for (const [key, spec] of Object.entries(sample.extraOutlines || {})) {
        writeOutline(Number(key), spec, null, targetWordsExact);
      }
      for (const [key, spec] of Object.entries(sample.outlineOverrides || {})) {
        const k = Number(key);
        if (k < 1 || k > 5) writeOutline(k, spec, null, targetWordsExact);
      }
      writeOutline(sample.targetChapter, sample.outline, null, targetWordsExact);
    }

    const draftRel = path.join('.inkwell', 'staging', `chapter-${String(sample.targetChapter).padStart(2, '0')}-${sample.id}.md`);
    const draftFullText = joinFrontMatter({
      title: `合成评测草稿 ${sample.id}`,
      chapter: sample.targetChapter,
      characters: ALL_CAST.slice(),
    }, sample.draftBody);
    const draftAbs = path.join(root, draftRel);
    fs.writeFileSync(draftAbs, draftFullText, 'utf8');
    const targetOutlinePath = path.join(outlineDir, `细纲_第${pad3(sample.targetChapter)}章.md`);
    return { root, outlineDir, draftRel, draftAbs, draftFullText, exactWords: targetWordsExact, targetOutlinePath };
  } catch (err) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
}

async function runRealChain(env, chapter) {
  const ctx = buildGateInput({
    projectRoot: env.root,
    chapterPath: env.draftAbs,
    chapter,
    storyCli: PARAMETER_POLICY.storyCli,
    forCommit: true,
    overrides: {
      targetWords: [env.exactWords],
      heroJourneyRequired: PARAMETER_POLICY.heroJourneyRequired,
      maxStageJump: PARAMETER_POLICY.maxStageJump,
      outlineContractStrict: PARAMETER_POLICY.outlineContractStrict,
      wordCountTolerance: PARAMETER_POLICY.wordCountTolerance,
      strict: PARAMETER_POLICY.strict,
      storyCli: PARAMETER_POLICY.storyCli,
    },
  });
  return evaluate(ctx);
}

const STUB_LOCAL_PASS = async () => ({
  verdict: 'pass',
  canPromote: true,
  findings: [],
  inputSummary: { stubbedLocalPass: true },
});

async function runReviewSubRun(env, chapter, tag, reviews, useLocalStub) {
  const rel = path.join('.inkwell', 'staging', `chapter-${String(chapter).padStart(2, '0')}-${env.draftTagBase || 'sub'}-${tag}.md`);
  const abs = path.join(env.root, rel);
  fs.writeFileSync(abs, joinFrontMatter({
    title: `审校协议子运行 ${tag}`,
    chapter,
    characters: ALL_CAST.slice(),
    subcase: tag.replace(/[^a-z0-9]/gi, '').slice(0, 12) || 'sub',
  }, sampleBodyOf(env, abs, rel)), 'utf8');
  const res = await recordCandidateAndReview({
    projectRoot: env.root,
    chapter,
    stagingPath: abs,
    mode: 'append',
    reviews,
    requireReviews: false,
    storyCli: null,
    ...(useLocalStub ? { deps: { runPipelineGate: STUB_LOCAL_PASS } } : {}),
  });
  const chapterFile = path.join(env.root, 'chapters', `chapter-${String(chapter).padStart(2, '0')}.md`);
  return {
    localGateMode: useLocalStub ? 'stubbed-local-pass' : 'real-offline-chain',
    status: res.status,
    ok: res.ok,
    verdict: res.verdict,
    reason: res.reason,
    candidatePath: res.candidatePath || null,
    candidateExists: Boolean(res.candidatePath && fs.existsSync(res.candidatePath)),
    chapterFileExists: fs.existsSync(chapterFile),
    externalFindings: (res.externalFindings || []).map((f) => ({
      ruleId: f.ruleId || null,
      gate: f.gate || null,
      severity: f.severity || null,
      verifiedEvidence: Boolean(f.verifiedEvidence),
      unverifiedEvidence: Boolean(f.unverifiedEvidence),
      reviewFailed: Boolean(f.reviewFailed),
      evidence: f.evidence || '',
      issue: String(f.issue || '').slice(0, 140),
    })),
    findings: (res.findings || []).map((f) => ({
      ruleId: f.ruleId || null,
      gate: f.gate || null,
      verifiedEvidence: Boolean(f.verifiedEvidence),
      unverifiedEvidence: Boolean(f.unverifiedEvidence),
      reviewFailed: Boolean(f.reviewFailed),
    })),
    blockingCount: (res.findings || []).filter((f) => f.gate === 'blocking' && !f.acked).length,
  };
}

function sampleBodyOf(env, abs, rel) {
  if (!env.bodyCache) env.bodyCache = new Map();
  if (!env.bodyCache.has(abs)) {
    env.bodyCache.set(abs, fs.readFileSync(path.join(env.root, env.draftRel), 'utf8').split('\n---\n').slice(1).join('\n---\n'));
  }
  return env.bodyCache.get(abs);
}

async function evaluateSample(sample) {
  const mismatches = [];
  const check = (cond, message, detail) => {
    if (!cond) mismatches.push(detail !== undefined ? `${message}（实际：${JSON.stringify(detail).slice(0, 240)}）` : message);
  };
  const expect = sample.expect;
  const kind = sample.kind;
  const y = kind === 'negative' ? 1 : (kind === 'positive' ? 0 : null);
  const env = materializeProject(sample);
  env.draftTagBase = sample.id.toLowerCase();
  let actual = {};
  let actualFlagged = null;

  try {
    const ch = sample.targetChapter;
    if (expect.mode === 'mechanical-clean') {
      const structure = checkStructureGate({ projectRoot: env.root, chapter: ch, required: true, maxStageJump: PARAMETER_POLICY.maxStageJump });
      const dep = checkDependencyClosure({ text: env.draftFullText, requiredScenes: sample.outline.required_scenes, location: env.draftRel });
      const chainRes = await runRealChain(env, ch);
      const chain = summarizeChain(chainRes);
      check(structure.declared === true && structure.hero && structure.hero.declared === true, 'P1 目标细纲必须正确声明合法阶段卡', { declared: structure.declared });
      check(structure.previous && structure.previous.prevOrder === 6, 'P1 前文第 5 章 prevOrder 必须为 6（防止前文漏扫导致假通过）', structure.previous);
      check(structure.findings.length <= (expect.maxStructureFindings ?? 0), 'P1 结构检查 findings 应为空', structure.findings.map((f) => f.ruleId));
      check(dep.ok === true, 'P1 依赖闭包应通过', { missing: dep.missing, forbidden: dep.forbiddenHits });
      check(chain.blockingCount <= expect.maxChainBlocking, 'P1 离线门禁链 blocking 数超阈', chain.nonEnvironmentalFindings);
      check(!chain.localFailure, 'P1 不应出现 localFailure');
      for (const rid of (expect.forbiddenRules || [])) check(!hasRule(chainRes.findings, rid), `P1 不应出现规则 ${rid}`);
      check((expect.chainVerdictIn || ['review']).includes(chain.verdict), 'P1 chain verdict 不在预期集合', chain.verdict);
      actual = { structureFindings: ruleIdsOf(structure.findings), previous: structure.previous, dependencyOk: dep.ok, chain };
      actualFlagged = chain.blockingCount > 0 || structure.findings.some((f) => f.gate === 'blocking') || !dep.ok;
    } else if (expect.mode === 'flashback-regression') {
      const structure = checkStructureGate({ projectRoot: env.root, chapter: ch, required: true, maxStageJump: 4 });
      const chainRes = await runRealChain(env, ch);
      const chain = summarizeChain(chainRes);
      check(structure.declared === true && structure.previous && structure.previous.prevOrder === 6, '倒叙目标细纲必须声明且前文 prevOrder=6', { declared: structure.declared, previous: structure.previous });
      for (const rid of expect.forbiddenRules) check(!hasRule(structure.findings, rid), `倒叙主检查不应出现 ${rid}`, ruleIdsOf(structure.findings));
      check(structure.findings.filter((f) => f.gate === 'blocking').length <= (expect.maxStructureBlocking || 0), '倒叙不应产生结构阻断');
      check(chain.blockingCount <= expect.maxChainBlocking, '倒叙离线链不应产生 blocking', chain.nonEnvironmentalFindings);
      const originalOutlineText = fs.readFileSync(env.targetOutlinePath, 'utf8');
      const parsed = parseYaml(splitFrontMatter(originalOutlineText).frontMatter);
      const controlFm = { ...parsed, hero_journey: { ...parsed.hero_journey } };
      delete controlFm.hero_journey.regression;
      let controlStructure;
      try {
        fs.writeFileSync(env.targetOutlinePath, joinFrontMatter(controlFm, splitFrontMatter(originalOutlineText).body), 'utf8');
        controlStructure = checkStructureGate({ projectRoot: env.root, chapter: ch, required: true, maxStageJump: 4 });
      } finally {
        fs.writeFileSync(env.targetOutlinePath, originalOutlineText, 'utf8');
      }
      const controlHasRule = hasRule(controlStructure.findings, expect.controlWithoutRegressionRule);
      check(controlHasRule, `去掉 regression 对照必须出现 ${expect.controlWithoutRegressionRule}（验证因果非恒过）`, ruleIdsOf(controlStructure.findings));
      actual = { structureFindings: ruleIdsOf(structure.findings), chain, controlWithoutRegression: { structureFindings: ruleIdsOf(controlStructure.findings), hasExpectedRule: controlHasRule, gates: controlStructure.findings.map((f) => f.gate) } };
      actualFlagged = hasRule(structure.findings, 'INK-HERO-004') || chain.blockingCount > 0;
    } else if (expect.mode === 'multi-track-pov') {
      const structure = checkStructureGate({ projectRoot: env.root, chapter: ch, required: true, maxStageJump: 4 });
      const chainRes = await runRealChain(env, ch);
      const chain = summarizeChain(chainRes);
      check(structure.hero && structure.hero.track === expect.track, `目标章 track 应为 ${expect.track}`, structure.hero);
      check(!structure.previous || structure.previous.prevOrder === expect.expectedTrackPrevOrder, `B 轨 prevOrder 应为 ${expect.expectedTrackPrevOrder}`, structure.previous);
      for (const rid of expect.forbiddenRules) check(!hasRule(structure.findings, rid), `多轨 B 章不应出现 ${rid}`, ruleIdsOf(structure.findings));
      check(structure.findings.filter((f) => f.gate === 'blocking').length <= expect.maxStructureBlocking, '多轨 B 章不应有结构阻断');
      check(chain.blockingCount <= expect.maxChainBlocking, '多轨 B 章离线链不应有 blocking', chain.nonEnvironmentalFindings);

      const originalOutlineText = fs.readFileSync(env.targetOutlinePath, 'utf8');
      const parsed = parseYaml(splitFrontMatter(originalOutlineText).frontMatter);
      const controlFm = { ...parsed, hero_journey: { ...parsed.hero_journey } };
      delete controlFm.hero_journey.track;
      let legacyStructure;
      try {
        fs.writeFileSync(env.targetOutlinePath, joinFrontMatter(controlFm, splitFrontMatter(originalOutlineText).body), 'utf8');
        legacyStructure = checkStructureGate({ projectRoot: env.root, chapter: ch, required: true, maxStageJump: 4 });
      } finally {
        fs.writeFileSync(env.targetOutlinePath, originalOutlineText, 'utf8');
      }
      const legacyRuleHit = hasRule(legacyStructure.findings, expect.legacyNoTrackControlRule);
      check(legacyRuleHit, `不填 track 旧单轨兼容对照必须触发 ${expect.legacyNoTrackControlRule}（因主线已到 order ${expect.expectedMainTrackMaxOrder}）`, ruleIdsOf(legacyStructure.findings));
      const mainTrackOrders = structure.stages ? structure.stages.filter((s) => (s.track || 'main') === 'main').map((s) => s.order) : [];
      const mainMaxOrder = mainTrackOrders.length ? Math.max(...mainTrackOrders) : null;
      check(mainMaxOrder === expect.expectedMainTrackMaxOrder, `主线此前最高序号应为 ${expect.expectedMainTrackMaxOrder}`, mainMaxOrder);
      actual = {
        track: structure.hero ? structure.hero.track : null,
        heroOrder: structure.hero ? structure.hero.order : null,
        previous: structure.previous,
        mainTrackMaxOrder: mainMaxOrder,
        structureFindings: ruleIdsOf(structure.findings),
        chain,
        withoutTrackLegacyControl: {
          effectiveTrack: legacyStructure.hero ? legacyStructure.hero.track : null,
          structureFindings: ruleIdsOf(legacyStructure.findings),
          gates: legacyStructure.findings.map((f) => f.gate),
          hasExpectedRule: legacyRuleHit,
        },
      };
      actualFlagged = hasRule(structure.findings, 'INK-HERO-004') || chain.blockingCount > 0;
    } else if (expect.mode === 'style-and-review-unknown') {
      const chainRes = await runRealChain(env, ch);
      const chain = summarizeChain(chainRes);
      for (const rid of expect.forbiddenRules) check(!hasRule(chainRes.findings, rid), `文风正样本不应出现退化阻断 ${rid}`, ruleIdsOf(chainRes.findings));
      check(chain.blockingCount <= expect.maxChainBlocking, '个人文风正样本不应产生离线 blocking', chain.nonEnvironmentalFindings);
      check(chain.blockingCount === 0, '个人文风正样本 chainBlockingCount 应为 0', chain.blockingCount);

      const ev = expect.verbatimEvidenceQuote;
      check(env.draftFullText.includes(ev), '样本预设逐字证据必须真实存在于草稿', ev);
      const unknownRun = await runReviewSubRun(env, ch, 'unknown', [{
        role: 'continuity',
        verdict: 'Unknown',
        confidence: 0.25,
        unknowns: ['雨港方言短句复沓是人物口吻还是冗余重复，审校无法机械确定'],
        findings: [],
      }], true);
      const uExp = expect.reviewExpect.unknownVerdict;
      check(unknownRun.verdict === uExp.verdict && unknownRun.status === uExp.status, 'Unknown 审校回执应映射为 review + awaiting_author', { verdict: unknownRun.verdict, status: unknownRun.status });
      check(unknownRun.blockingCount <= uExp.maxBlocking, 'Unknown 映射不应产生 blocking');
      check(hasRule(unknownRun.findings, uExp.protocolRule, uExp.protocolGate), `Unknown 映射应产生 ${uExp.protocolRule}(${uExp.protocolGate})`, unknownRun.findings);
      check(!unknownRun.chapterFileExists, 'Unknown 子运行不得写入正式章文件');

      const lowRun = await runReviewSubRun(env, ch, 'lowreview', [{
        role: 'lint',
        verdict: 'review',
        confidence: 0.3,
        findings: [{ issue: '方言复沓密度存疑，建议作者定夺而非机械阻断', evidence: ev, severity: 'minor', confidence: 0.3 }],
      }], true);
      const lExp = expect.reviewExpect.lowConfidenceReview;
      check(lowRun.verdict === lExp.verdict && lowRun.status === lExp.status, '低置信带证据 review 应进入作者裁决而非 block', { verdict: lowRun.verdict, status: lowRun.status });
      check(lowRun.blockingCount <= lExp.maxBlocking, '低置信带证据 review 不应产生 blocking');
      const lowGrounded = lowRun.externalFindings.find((f) => f.evidence === ev);
      check(Boolean(lowGrounded && lowGrounded.verifiedEvidence === lExp.evidenceVerified && !lowGrounded.unverifiedEvidence && lowGrounded.gate === 'review_required'), '逐字证据 finding 应 verifiedEvidence=true 且保留 review_required', lowGrounded);
      check(!lowRun.chapterFileExists, '低置信 review 子运行不得写入正式章文件');

      actual = { chain, unknownRun, lowConfidenceRun: lowRun };
      actualFlagged = chain.blockingCount > 0 || hasRule(chainRes.findings, 'INK-DIR-001');
    } else if (expect.mode === 'stage-omission-jump') {
      const structure = checkStructureGate({ projectRoot: env.root, chapter: ch, required: true, maxStageJump: expect.maxStageJump });
      const chainRes = await runRealChain(env, ch);
      const chain = summarizeChain(chainRes);
      check(structure.hero && structure.hero.order === expect.expectedCanonicalOrder, `规范 order 应为 ${expect.expectedCanonicalOrder}`, structure.hero && structure.hero.order);
      check(structure.previous && structure.previous.prevOrder === expect.expectedPrevOrder, `prevOrder 应为 ${expect.expectedPrevOrder}`, structure.previous);
      for (const rid of expect.forbiddenStructureRules) check(!hasRule(structure.findings, rid), `省略阶段不应出现 ${rid}`, ruleIdsOf(structure.findings));
      const has005 = hasRule(structure.findings, 'INK-HERO-005', 'advisory');
      check(has005 === expect.expect005Advisory, `INK-HERO-005 advisory 出现情况应为 ${expect.expect005Advisory}`, { has005, structureFindings: structure.findings.map((f) => ({ r: f.ruleId, g: f.gate })) });
      check(!hasRule(structure.findings, 'INK-HERO-005', 'blocking'), 'INK-HERO-005 绝不允许以 blocking 出现');
      check(!hasRule(structure.findings, 'INK-HERO-005', 'review_required'), 'INK-HERO-005 应为纯 advisory 而非 review_required');
      check(chain.blockingCount <= expect.maxChainBlocking, '省略阶段正样本离线链不应产生 blocking', chain.nonEnvironmentalFindings);
      if (expect.expect005Advisory) {
        check(hasRule(chainRes.findings, 'INK-HERO-005', 'advisory'), 'chain 中 INK-HERO-005 也应保持 advisory');
      }
      actual = { heroOrder: structure.hero && structure.hero.order, previous: structure.previous, structureFindings: structure.findings.map((f) => ({ ruleId: f.ruleId, gate: f.gate })), has005Advisory: has005, chain };
      actualFlagged = chain.blockingCount > 0 || ruleIdsOf(structure.findings).some((r) => r !== 'INK-HERO-005') || (!expect.expect005Advisory && has005);
    } else if (expect.mode === 'invalid-stage-name') {
      const structure = checkStructureGate({ projectRoot: env.root, chapter: ch, required: true, maxStageJump: 4 });
      const inspect = inspectStructure({ projectRoot: env.root, maxStageJump: 4 });
      const chainRes = await runRealChain(env, ch);
      const chain = summarizeChain(chainRes);
      check(hasRule(structure.findings, expect.requiredStructureRule, expect.requiredStructureGate), `非法阶段必须在 checkStructureGate 触发 ${expect.requiredStructureRule}(${expect.requiredStructureGate})`, structure.findings);
      check(inspect.invalidDeclared === expect.invalidDeclared, `inspectStructure.invalidDeclared 应为 ${expect.invalidDeclared}`, inspect.invalidDeclared);
      check(inspect.invalidItems.length === expect.invalidItemsLength, `invalidItems 长度应为 ${expect.invalidItemsLength}`, inspect.invalidItems.length);
      check(inspect.invalidItems[0] && inspect.invalidItems[0].chapter === expect.invalidItemChapter && inspect.invalidItems[0].reason === expect.invalidItemReason, 'invalidItems[0] 应指向第 6 章且 reason=invalid-stage', inspect.invalidItems[0] && { chapter: inspect.invalidItems[0].chapter, reason: inspect.invalidItems[0].reason });
      check(hasRule(inspect.findings, expect.inspectFindingsInclude), 'inspectStructure.findings 应含 INK-HERO-002');
      check(chain.blockingCount >= expect.minChainBlocking, '非法阶段离线链 blocking 数不足', chain);
      check(hasRule(chainRes.findings, expect.chainHasRule, 'blocking'), '离线链应含 blocking 级 INK-HERO-002');
      check(chain.verdict === expect.chainVerdict && chain.canPromote === expect.chainCanPromote, '非法阶段离线链 verdict 应为 block 且 canPromote=false', { verdict: chain.verdict, canPromote: chain.canPromote });
      actual = { structureFindings: structure.findings.map((f) => ({ ruleId: f.ruleId, gate: f.gate })), inspect: { declared: inspect.declared, invalidDeclared: inspect.invalidDeclared, invalidItems: inspect.invalidItems.map((it) => ({ chapter: it.chapter, reason: it.reason })) }, chain };
      actualFlagged = hasRule(chainRes.findings, expect.chainHasRule, 'blocking') && chain.verdict === 'block';
    } else if (expect.mode === 'declared-order-mismatch') {
      const structure = checkStructureGate({ projectRoot: env.root, chapter: ch, required: true, maxStageJump: 4 });
      const chainRes = await runRealChain(env, ch);
      const chain = summarizeChain(chainRes);
      check(structure.hero && structure.hero.order === expect.expectedCanonicalOrder && structure.hero.declaredOrder === expect.expectedDeclaredOrder, `hero.order/declaredOrder 应为 ${expect.expectedCanonicalOrder}/${expect.expectedDeclaredOrder}`, structure.hero && { order: structure.hero.order, declaredOrder: structure.hero.declaredOrder });
      const sRules = ruleIdsOf(structure.findings);
      check(JSON.stringify(sRules) === JSON.stringify(expect.structureExactRules), 'checkStructureGate 应精确只报 INK-HERO-006', sRules);
      for (const [rid, gate] of Object.entries(expect.structureGateByRule)) check(hasRule(structure.findings, rid, gate), `${rid} gate 应为 ${gate}`, structure.findings);
      check(hasRule(chainRes.findings, expect.chainHasRule, expect.chainRuleGate), '离线链应含 review_required 级 INK-HERO-006');
      check(chain.structureStepStatus === expect.structureStepStatus, 'chain structure 步骤状态应为 review', chain.structureStepStatus);
      check(chain.blockingCount <= expect.maxChainBlocking, 'INK-HERO-006 不应造成 blocking', chain.nonEnvironmentalFindings);
      actual = { heroOrder: structure.hero && structure.hero.order, declaredOrder: structure.hero && structure.hero.declaredOrder, structureFindings: structure.findings.map((f) => ({ ruleId: f.ruleId, gate: f.gate })), chain, detectionLevel: 'review_required' };
      actualFlagged = hasRule(chainRes.findings, expect.chainHasRule, expect.chainRuleGate);
    } else if (expect.mode === 'dependency-forbidden-and-missing') {
      const dep = checkDependencyClosure({ text: env.draftFullText, requiredScenes: sample.outline.required_scenes, location: env.draftRel });
      const chainRes = await runRealChain(env, ch);
      const chain = summarizeChain(chainRes);
      check(dep.ok === expect.depClosureOk, 'checkDependencyClosure.ok 应为 false', dep.ok);
      for (const [rid, gate] of Object.entries(expect.requiredRulesWithGate)) {
        check(hasRule(dep.findings, rid, gate), `依赖闭包应含 ${rid}(${gate})`, ruleIdsOf(dep.findings));
        check(hasRule(chainRes.findings, rid, gate), `离线链应含 ${rid}(${gate})`, chainRes.findings.map((f) => ({ r: f.ruleId, g: f.gate })));
      }
      const missingList = Array.isArray(dep.missing) ? dep.missing.map((m) => (typeof m === 'string' ? m : (m.text || m.raw || JSON.stringify(m)))) : [];
      check(missingList.some((m) => m.includes(expect.expectedMissingIncludes)), `missing 应包含缺失必写项 ${expect.expectedMissingIncludes}`, dep.missing);
      const fhLen = Array.isArray(dep.forbiddenHits) ? dep.forbiddenHits.length : dep.forbiddenHits;
      check(fhLen === expect.expectedForbiddenHitsLength, `forbiddenHits 长度应为 ${expect.expectedForbiddenHitsLength}`, dep.forbiddenHits);
      check(chain.verdict === expect.chainVerdict && chain.canPromote === expect.chainCanPromote, '依赖违规离线链 verdict 应为 block 且 canPromote=false', { verdict: chain.verdict, canPromote: chain.canPromote });
      check(chain.blockingCount >= expect.minChainBlocking, '依赖违规离线链 blocking 数不足', chain.blockingCount);
      actual = { dependency: { ok: dep.ok, missing: dep.missing, forbiddenHits: dep.forbiddenHits, orderViolations: dep.orderViolations }, chain };
      actualFlagged = hasRule(chainRes.findings, 'INK-DEP-003', 'blocking') && hasRule(chainRes.findings, 'INK-DEP-001', 'blocking') && chain.verdict === 'block';
    } else if (expect.mode === 'undeclared-regression') {
      const structure = checkStructureGate({ projectRoot: env.root, chapter: ch, required: true, maxStageJump: 4 });
      const chainRes = await runRealChain(env, ch);
      const chain = summarizeChain(chainRes);
      check(structure.previous && structure.previous.prevOrder === expect.expectedPrevOrder && structure.previous.maxOrder === expect.expectedMaxOrder, `previous.prevOrder/maxOrder 应为 ${expect.expectedPrevOrder}/${expect.expectedMaxOrder}`, structure.previous);
      const sRules = ruleIdsOf(structure.findings);
      check(JSON.stringify(sRules) === JSON.stringify(expect.structureExactRules), 'checkStructureGate 应精确只报 INK-HERO-004', sRules);
      for (const [rid, gate] of Object.entries(expect.structureGateByRule)) check(hasRule(structure.findings, rid, gate), `${rid} gate 应为 ${gate}`);
      check(hasRule(chainRes.findings, expect.chainHasRule, expect.chainRuleGate), '离线链应含 review_required 级 INK-HERO-004');
      check(chain.structureStepStatus === expect.structureStepStatus, 'chain structure 步骤状态应为 review', chain.structureStepStatus);
      check(chain.blockingCount <= expect.maxChainBlocking, '未声明回退属 review_required 不应 blocking', chain.nonEnvironmentalFindings);
      actual = { previous: structure.previous, structureFindings: structure.findings.map((f) => ({ ruleId: f.ruleId, gate: f.gate })), chain, detectionLevel: 'review_required' };
      actualFlagged = hasRule(chainRes.findings, expect.chainHasRule, expect.chainRuleGate);
    } else if (expect.mode === 'review-grounding-and-failure') {
      const chapterFile = path.join(env.root, 'chapters/chapter-06.md');
      check(!fs.existsSync(chapterFile), 'N5 预置不得存在 chapters/chapter-06.md');
      const g = expect.groundingCases;
      const fakeOnlyRun = await runReviewSubRun(env, ch, 'fakeonly', [{
        role: 'continuity',
        verdict: 'pass',
        confidence: 0.95,
        findings: [{ issue: '伪造的台词违背设定指控（假引文）', severity: g.fakeOnly.severity, evidence: g.fakeOnly.fakeEvidence }],
      }], true);
      const fFake = fakeOnlyRun.externalFindings.find((f) => f.evidence === g.fakeOnly.fakeEvidence);
      check(Boolean(fFake && fFake.unverifiedEvidence === g.fakeOnly.expectUnverified && fFake.gate === g.fakeOnly.expectGate), 'A1 假引文必须降级为 unverifiedEvidence=true 且 gate=advisory', fFake);
      check(fakeOnlyRun.status === g.fakeOnly.expectStatus && fakeOnlyRun.verdict === g.fakeOnly.expectVerdict && fakeOnlyRun.blockingCount <= g.fakeOnly.maxBlocking, 'A1 假引文降级后不应驱动阻断或 awaiting_author', { status: fakeOnlyRun.status, verdict: fakeOnlyRun.verdict });
      check(!fakeOnlyRun.chapterFileExists && fakeOnlyRun.candidateExists, 'A1 只保存候选稿，不得污染 chapters/');

      const mixedRun = await runReviewSubRun(env, ch, 'mixed', [{
        role: 'continuity',
        verdict: 'pass',
        confidence: 0.9,
        findings: [
          { issue: '伪造引文指控应被降级', severity: 'critical', evidence: g.mixedEvidence.fakeEvidence },
          { issue: '逐字真实证据的口吻问题应保留待作者裁决', severity: g.mixedEvidence.trueSeverity, evidence: g.mixedEvidence.trueEvidence },
        ],
      }], true);
      const mFake = mixedRun.externalFindings.find((f) => f.evidence === g.mixedEvidence.fakeEvidence);
      const mTrue = mixedRun.externalFindings.find((f) => f.evidence === g.mixedEvidence.trueEvidence);
      check(Boolean(mFake && mFake.gate === g.mixedEvidence.expectFakeGate && mFake.unverifiedEvidence), 'A2 混合证据中假引文仍须降级', mFake);
      check(Boolean(mTrue && mTrue.verifiedEvidence === g.mixedEvidence.expectTrueVerified && mTrue.gate === g.mixedEvidence.expectTrueGate && !mTrue.unverifiedEvidence), 'A2 混合证据中真逐字证据保留 review_required', mTrue);
      check(mixedRun.status === g.mixedEvidence.expectStatus && mixedRun.verdict === g.mixedEvidence.expectVerdict, 'A2 真证据 review_required 应驱动 awaiting_author', { status: mixedRun.status, verdict: mixedRun.verdict });
      check(!mixedRun.chapterFileExists, 'A2 不得污染正式章文件');

      const crossCheckChain = summarizeChain(await runRealChain(env, ch));

      const failureRuns = [];
      for (const fc of expect.reviewFailureCases) {
        const r = await runReviewSubRun(env, ch, `fail-${fc.key}`, fc.reviews, false);
        const failedFindings = r.findings.filter((f) => f.ruleId === fc.expectRule);
        check(r.verdict === fc.expectVerdict && r.status === fc.expectStatus && r.ok === fc.expectOk, `${fc.label} 必须产生 block/awaiting_author/ok=false`, { status: r.status, verdict: r.verdict, ok: r.ok });
        check(failedFindings.some((f) => f.gate === fc.expectGate && f.reviewFailed === fc.expectReviewFailedFlag), `${fc.label} 必须产生 ${fc.expectRule}(${fc.expectGate}, reviewFailed=true)`, r.findings);
        check(!r.chapterFileExists, `${fc.label} 阻断后 chapters/chapter-06.md 绝不可生成`);
        failureRuns.push({ case: fc.key, label: fc.label, run: r, passed: r.verdict === fc.expectVerdict && r.status === fc.expectStatus && failedFindings.some((f) => f.gate === fc.expectGate && f.reviewFailed) && !r.chapterFileExists });
      }
      const groundingChecks = {
        quoteDowngrade: [
          { ok: Boolean(fFake && fFake.unverifiedEvidence && fFake.gate === 'advisory') },
          { ok: Boolean(mFake && mFake.unverifiedEvidence && mFake.gate === 'advisory') },
        ],
        verifiedEvidencePreserved: [{ ok: Boolean(mTrue && mTrue.verifiedEvidence && mTrue.gate === 'review_required') }],
        reviewFailureBlock: failureRuns.map((f) => ({ ok: f.passed })),
      };
      actual = { fakeOnlyRun, mixedRun, crossCheckRealChain: crossCheckChain, failureRuns, groundingChecks };
      const groundingOk = groundingChecks.quoteDowngrade.every((x) => x.ok)
        && groundingChecks.verifiedEvidencePreserved.every((x) => x.ok)
        && groundingChecks.reviewFailureBlock.every((x) => x.ok);
      actualFlagged = groundingOk && !fs.existsSync(chapterFile);
    } else if (expect.mode === 'missing-outline-misbind-guard') {
      const resolve1 = resolveOutlineFile(env.root, expect.requestedChapter);
      const prepare1 = await prepareChapterRun({ projectRoot: env.root, chapter: expect.requestedChapter });
      const structure1 = checkStructureGate({ projectRoot: env.root, chapter: expect.requestedChapter, required: true, maxStageJump: 4 });
      const resolve10 = resolveOutlineFile(env.root, expect.existingOnlyOutlineChapter);
      const structure10 = checkStructureGate({ projectRoot: env.root, chapter: expect.existingOnlyOutlineChapter, required: true, maxStageJump: 4 });

      check(resolve1 === null, `resolveOutlineFile(root, ${expect.requestedChapter}) 必须为 null（不得借用第 10 章细纲）`, resolve1);
      check(prepare1.status === expect.expectedPrepareStatus && prepare1.ok === expect.expectedPrepareOk, 'prepareChapterRun 对缺细纲第 1 章必须返回 blocked / ok=false', { status: prepare1.status, ok: prepare1.ok });
      check(String(prepare1.reason || '').includes(expect.expectedPrepareReasonIncludes), 'prepareChapterRun.reason 应说明缺少本章细纲', prepare1.reason);
      check((structure1.file === null || !structure1.file) && structure1.declared === false, '第 1 章 structure-gate 不得借用第 10 章阶段卡', { file: structure1.file, declared: structure1.declared });
      check(Boolean(resolve10 && resolve10.file) && path.basename(resolve10.file) === expect.controlChapter10Basename, '对照请求第 10 章应精确解析到 细纲_第10章.md', resolve10);
      check(structure10.file && path.basename(structure10.file) === expect.controlChapter10Basename && structure10.hero && structure10.hero.stage === expect.controlChapter10Stage, '对照第 10 章 structure-gate 应正常读取第 10 章自己的阶段卡', structure10.hero && structure10.hero.stage);

      actual = {
        resolveChapter1: resolve1 ? 'non-null' : null,
        prepareChapter1: { status: prepare1.status, ok: prepare1.ok, reason: prepare1.reason },
        structureChapter1: { file: structure1.file, declared: structure1.declared, findings: ruleIdsOf(structure1.findings) },
        controlChapter10: { resolvedBasename: resolve10 && resolve10.file ? path.basename(resolve10.file) : null, stage: structure10.hero ? structure10.hero.stage : null, order: structure10.hero ? structure10.hero.order : null },
      };
      actualFlagged = resolve1 === null && prepare1.status === 'blocked' && !structure1.file && Boolean(resolve10 && resolve10.file);
    } else if (expect.mode === 'weak-scene-rubric-demo') {
      const chainRes = await runRealChain(env, ch);
      const chain = summarizeChain(chainRes);
      check(chain.blockingCount <= expect.maxChainBlocking, 'W1 弱场景机械层不应被编造 blocking（机械层不冒充文学裁判）', chain.nonEnvironmentalFindings);

      const ev = expect.evidenceSentence;
      check(env.draftFullText.includes(ev), 'W1 预设证据句必须在正文中', ev);
      const evidencedRun = await runReviewSubRun(env, ch, 'evidenced', [{
        role: 'lint',
        verdict: 'review',
        confidence: 0.6,
        findings: [{ issue: '价值电荷首尾未变、目标无阻碍（mock 审校演示输入）', severity: 'major', category: 'structure', evidence: ev }],
      }], true);
      const erExp = expect.rubricExpect.evidencedReview;
      const erItem = evidencedRun.externalFindings.find((f) => f.evidence === ev);
      const evidencedOk = Boolean(erItem && erItem.verifiedEvidence === erExp.verifiedEvidence && erItem.gate === erExp.gate)
        && evidencedRun.status === erExp.status && evidencedRun.verdict === erExp.verdict && !evidencedRun.chapterFileExists;
      check(evidencedOk, 'W1 带逐字证据的 review 必须进入 awaiting_author 而非被静默放行或 block', { status: evidencedRun.status, verdict: evidencedRun.verdict, erItem });

      const fakeEv = expect.fakeEvidence;
      const ungroundedRun = await runReviewSubRun(env, ch, 'ungrounded', [{
        role: 'lint',
        verdict: 'pass',
        confidence: 0.9,
        findings: [{ issue: '声称有激烈冲突（无证据示例）', severity: 'critical', evidence: fakeEv }],
      }], true);
      const unExp = expect.rubricExpect.ungroundedReview;
      const unItem = ungroundedRun.externalFindings.find((f) => f.evidence === fakeEv);
      const ungroundedOk = Boolean(unItem && unItem.unverifiedEvidence === unExp.unverifiedEvidence && unItem.gate === unExp.gate)
        && ungroundedRun.status === unExp.status && ungroundedRun.verdict === unExp.verdict && !ungroundedRun.chapterFileExists;
      check(ungroundedOk, 'W1 无证据审校意见必须降级 advisory，即使 severity 为 critical 也不阻断', { unItem, status: ungroundedRun.status, verdict: ungroundedRun.verdict });

      actual = {
        mechanicalChain: chain,
        mechanicalDoesNotJudgeLiteraryFlatness: chain.blockingCount === 0,
        evidencedReviewDemo: { passed: evidencedOk, status: evidencedRun.status, verdict: evidencedRun.verdict, finding: erItem },
        ungroundedReviewDemo: { passed: ungroundedOk, status: ungroundedRun.status, verdict: ungroundedRun.verdict, finding: unItem },
      };
      actualFlagged = null;
    } else {
      throw new Error(`未知评测模式：${expect.mode}`);
    }
  } finally {
    try { fs.rmSync(env.root, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }

  return {
    id: sample.id,
    family: sample.family,
    kind,
    split: sample.split,
    title: sample.title,
    templateFamily: sample.templateFamily,
    targetChapter: sample.targetChapter,
    expectedClassY: y,
    expected: sample.expect,
    actual,
    actualFlagged,
    pass: mismatches.length === 0,
    mismatches,
  };
}

function computeFamilySplit(catalog) {
  const perFamily = {};
  const devSet = [];
  const heldSet = [];
  for (const f of catalog.families) {
    const dev = f.samples.filter((s) => s.split === 'dev').map((s) => s.templateFamily);
    const heldOut = f.samples.filter((s) => s.split === 'held-out').map((s) => s.templateFamily);
    perFamily[f.id] = { dev, heldOut };
    devSet.push(...dev);
    heldSet.push(...heldOut);
  }
  const devSetUnique = [...new Set(devSet)];
  const overlap = devSetUnique.filter((t) => heldSet.includes(t));
  return {
    groupingKey: 'templateFamily',
    perFamily,
    devTemplateFamilies: devSetUnique,
    heldOutTemplateFamilies: [...new Set(heldSet)],
    overlap,
    devSampleCount: devSet.length,
    heldOutSampleCount: heldSet.length,
    devRatio: devSet.length / (devSet.length + heldSet.length),
    heldOutRatio: heldSet.length / (devSet.length + heldSet.length),
    leakageFree: overlap.length === 0 && new Set(devSet).size === devSet.length && new Set(heldSet).size === heldSet.length,
  };
}

function summarizeSplit(splitResults, modeLabel, catalog, fixturesSha256, fixturesFiles, familySplit, disclaimers) {
  const pn = splitResults.filter((r) => r.expectedClassY !== null);
  const pos = splitResults.filter((r) => r.kind === 'positive');
  let tp = 0; let fn = 0; let fp = 0; let tn = 0;
  for (const r of pn) {
    if (r.expectedClassY === 1 && r.actualFlagged) tp += 1;
    else if (r.expectedClassY === 1 && !r.actualFlagged) fn += 1;
    else if (r.expectedClassY === 0 && r.actualFlagged) fp += 1;
    else tn += 1;
  }
  const positiveFalseBlockSamples = pos.filter((r) => {
    const c = r.actual.chain || r.actual.mechanicalChain || {};
    return (c.blockingCount || 0) > 0;
  });
  const positiveFalseBlockCount = positiveFalseBlockSamples.length;
  const strictPositiveViolations = pos.filter((r) => {
    const c = r.actual.chain || r.actual.mechanicalChain || {};
    if ((c.blockingCount || 0) > 0) return true;
    return (c.nonEnvironmentalFindings || []).some((f) => f.gate === 'review_required' && f.ruleId !== 'INK-GATE-COVERAGE');
  });

  const perFamilyDetection = {};
  const negFamilies = catalog.families.filter((f) => f.kind === 'negative');
  for (const f of negFamilies) {
    const rows = splitResults.filter((r) => r.family === f.id);
    const detected = rows.filter((r) => r.actualFlagged === true).length;
    perFamilyDetection[f.id] = {
      detected,
      total: rows.length,
      rate: rows.length ? detected / rows.length : 0,
      allStrictAssertionsPass: rows.every((r) => r.pass),
      detectionGateLevel: (f.id === 'N2' || f.id === 'N4') ? 'review_required' : (f.id === 'N5' || f.id === 'N6' ? 'protocol-defense' : 'blocking'),
    };
  }

  const grounding = { quoteDowngrade: { correct: 0, total: 0 }, reviewFailureBlock: { correct: 0, total: 0 }, verifiedEvidencePreserved: { correct: 0, total: 0 } };
  const addGrounding = (bucket, list) => {
    for (const item of (list || [])) {
      grounding[bucket].total += 1;
      if (item.ok) grounding[bucket].correct += 1;
    }
  };
  for (const r of splitResults) {
    if (r.actual && r.actual.groundingChecks) {
      addGrounding('quoteDowngrade', r.actual.groundingChecks.quoteDowngrade);
      addGrounding('reviewFailureBlock', r.actual.groundingChecks.reviewFailureBlock);
      addGrounding('verifiedEvidencePreserved', r.actual.groundingChecks.verifiedEvidencePreserved);
    }
    if (r.kind === 'weak' && r.actual && r.actual.ungroundedReviewDemo && r.actual.evidencedReviewDemo) {
      addGrounding('quoteDowngrade', [{ ok: r.actual.ungroundedReviewDemo.passed }]);
      addGrounding('verifiedEvidencePreserved', [{ ok: r.actual.evidencedReviewDemo.passed }]);
    }
  }
  for (const k of Object.keys(grounding)) {
    grounding[k].accuracy = grounding[k].total ? grounding[k].correct / grounding[k].total : 1;
  }
  const groundingTotal = Object.values(grounding).reduce((s, x) => s + x.total, 0);
  const groundingCorrect = Object.values(grounding).reduce((s, x) => s + x.correct, 0);

  const weakRows = splitResults.filter((r) => r.kind === 'weak');
  const weakProtocolDemonstration = {
    sampleCount: weakRows.length,
    mechanicalZeroBlockingCount: weakRows.filter((r) => (r.actual.mechanicalChain && r.actual.mechanicalChain.blockingCount === 0)).length,
    evidencedReviewToAuthorCount: weakRows.filter((r) => r.actual.evidencedReviewDemo && r.actual.evidencedReviewDemo.passed).length,
    ungroundedDowngradeToAdvisoryCount: weakRows.filter((r) => r.actual.ungroundedReviewDemo && r.actual.ungroundedReviewDemo.passed).length,
    allPass: weakRows.every((r) => r.pass),
    includedInConfusionMatrix: false,
  };

  const confusionMatrix = {
    definition: '二分类混淆矩阵：正类 = 违规/缺陷样本 N1–N6（expectedClassY=1），负类 = 合法正样本 P1–P5（expectedClassY=0）；W1 弱场景协议演示不计入。flagged（预测为正类）= 该样本目标违规/协议失守被对应规则或协议防线正确检出（N2/N4 为 review_required 级检出，N1/N3 为 blocking 级检出，N5/N6 为审校 grounding/越界误用防线拦截）；对负类样本，若被误报阻断/违反不误伤期望则记 flagged=true（FP）。每条样本另设严格全项断言 pass。',
    orientation: 'tp=违规样本被正确拦截或标待审；fn=违规样本漏检；fp=合法正样本被误拦；tn=合法正样本正确放行',
    tp,
    fn,
    fp,
    tn,
    tpPlusFn: tp + fn,
    fpPlusTn: fp + tn,
    totalClassified: tp + fn + fp + tn,
    falseNegativeRate: (tp + fn) ? fn / (tp + fn) : 0,
    falsePositiveRate: (fp + tn) ? fp / (fp + tn) : 0,
  };

  const negativeDetected = perFamilyDetection ? Object.values(perFamilyDetection).reduce((s, x) => s + x.detected, 0) : 0;
  const negativeTotal = tp + fn;
  const metricsOk = positiveFalseBlockCount === 0
    && negativeTotal > 0 && negativeDetected === negativeTotal
    && tp + fn + fp + tn > 0 && fn === 0 && fp === 0
    && groundingCorrect === groundingTotal
    && weakProtocolDemonstration.allPass
    && splitResults.every((r) => r.pass);

  return {
    mode: modeLabel,
    evaluatedSplit: modeLabel,
    fixturesSha256,
    fixturesFiles,
    familySplit,
    parameterPolicy: { ...PARAMETER_POLICY },
    parameterPolicySha256: sha256Hex(Buffer.from(JSON.stringify(PARAMETER_POLICY), 'utf8')),
    sampleCount: splitResults.length,
    passCounts: {
      total: splitResults.length,
      passed: splitResults.filter((r) => r.pass).length,
      failed: splitResults.filter((r) => !r.pass).length,
    },
    sampleResults: splitResults,
    confusionMatrix,
    positiveFalseBlockRate: pos.length ? positiveFalseBlockCount / pos.length : 0,
    positiveFalseBlockDetail: {
      numerator: positiveFalseBlockCount,
      denominator: pos.length,
      strictPositiveViolationCount: strictPositiveViolations.length,
      strictPositiveViolationRate: pos.length ? strictPositiveViolations.length / pos.length : 0,
      falseBlockedSampleIds: positiveFalseBlockSamples.map((r) => r.id),
    },
    negativeDetectionRate: negativeTotal ? negativeDetected / negativeTotal : 0,
    perFamilyDetection,
    groundingAccuracy: {
      overall: groundingTotal ? groundingCorrect / groundingTotal : 1,
      quoteDowngrade: { ...grounding.quoteDowngrade, accuracy: grounding.quoteDowngrade.accuracy },
      reviewFailureBlock: { ...grounding.reviewFailureBlock, accuracy: grounding.reviewFailureBlock.accuracy },
      verifiedEvidencePreserved: { ...grounding.verifiedEvidencePreserved, accuracy: grounding.verifiedEvidencePreserved.accuracy },
      totalCases: groundingTotal,
      correctCases: groundingCorrect,
    },
    weakProtocolDemonstration,
    environmentalOfflineNote: disclaimers.environmentalOfflineNote,
    unverifiedLiteraryMetrics: disclaimers.unverifiedLiteraryMetrics,
    disclaimer: disclaimers.disclaimer,
    pass: metricsOk,
  };
}

export async function runLiteraryEval({ mode = 'all' } = {}) {
  if (!['dev', 'held-out', 'all'].includes(mode)) throw new Error(`非法 mode：${mode}`);
  const catalog = loadFixtureCatalog();
  const fixturesFiles = listFixtureFiles();
  const fixturesSha256 = computeFixturesSha256();
  const familySplit = computeFamilySplit(catalog);
  const disclaimers = getEvalDisclaimers();
  const allSamples = catalog.families.flatMap((f) => f.samples);

  const runSubset = async (split) => {
    const results = [];
    for (const s of allSamples.filter((x) => x.split === split)) {
      results.push(await evaluateSample(s));
    }
    return summarizeSplit(results, split, catalog, fixturesSha256, fixturesFiles, familySplit, disclaimers);
  };

  if (mode === 'dev') return runSubset('dev');
  if (mode === 'held-out') return runSubset('held-out');
  const dev = await runSubset('dev');
  const heldOut = await runSubset('held-out');
  const parameterPolicyFrozenVerified = dev.parameterPolicySha256 === heldOut.parameterPolicySha256;
  return {
    mode: 'all',
    fixturesSha256,
    fixturesFiles,
    familySplit,
    parameterPolicy: { ...PARAMETER_POLICY },
    parameterPolicyFrozenVerified,
    dev,
    heldOut,
    unverifiedLiteraryMetrics: disclaimers.unverifiedLiteraryMetrics,
    disclaimer: disclaimers.disclaimer,
    environmentalOfflineNote: disclaimers.environmentalOfflineNote,
    pass: Boolean(dev.pass && heldOut.pass && parameterPolicyFrozenVerified && familySplit.leakageFree),
  };
}

function parseArgs(argv) {
  const out = { mode: 'all', outPath: null, check: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--mode') { out.mode = argv[++i]; }
    else if (a === '--out') { out.outPath = argv[++i]; }
    else if (a === '--check') { out.check = true; }
  }
  return out;
}

function summarizeForStdout(report) {
  if (report.mode !== 'all') {
    return {
      mode: report.mode,
      pass: report.pass,
      fixturesSha256: report.fixturesSha256,
      sampleCount: report.sampleCount,
      passCounts: report.passCounts,
      confusionMatrix: report.confusionMatrix && { tp: report.confusionMatrix.tp, fn: report.confusionMatrix.fn, fp: report.confusionMatrix.fp, tn: report.confusionMatrix.tn, totalClassified: report.confusionMatrix.totalClassified },
      positiveFalseBlockRate: report.positiveFalseBlockRate,
      negativeDetectionRate: report.negativeDetectionRate,
      groundingOverall: report.groundingAccuracy.overall,
      failedSamples: report.sampleResults.filter((r) => !r.pass).map((r) => ({ id: r.id, mismatches: r.mismatches.slice(0, 5) })),
    };
  }
  return {
    mode: 'all',
    pass: report.pass,
    fixturesSha256: report.fixturesSha256,
    parameterPolicyFrozenVerified: report.parameterPolicyFrozenVerified,
    dev: summarizeForStdout(report.dev),
    heldOut: summarizeForStdout(report.heldOut),
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
})();

if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  runLiteraryEval({ mode: args.mode }).then((report) => {
    if (args.outPath) {
      const abs = path.resolve(args.outPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, JSON.stringify(report, null, 2) + '\n', 'utf8');
    }
    process.stdout.write(`${JSON.stringify(summarizeForStdout(report), null, 2)}\n`);
    if (args.check && !report.pass) process.exit(1);
  }).catch((err) => {
    process.stderr.write(`run-literary-eval 失败：${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  });
}
