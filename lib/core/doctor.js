/**
 * 墨井统一体检实现（插件工具、斜杠命令、作者 CLI 共用同一 JSON 契约与格式化器）。
 *
 * 原则：纯查询不修改项目状态；外部 skill 未安装只如实标 installed:false，不算本地零依赖体检失败；
 * 本地配置损坏（config._fileError）与账本状态损坏（readState 抛错）必须显式暴露，不得静默吞掉。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, PROFILE_LABELS } from './config.js';
import { inkwellPaths } from './paths.js';
import { readAudit } from './logger.js';
import { probeStoryCli } from '../story-cli/probe.js';
import { inspectStructure } from '../gates/structure-gate.js';
import { loadAcks } from '../gates/chain.js';
import { readState } from '../ledger/delta.js';
import { diffMirror } from '../ledger/oh-mirror.js';
import { isStoryProject, listChapters, listCharacters } from '../ledger/story-project.js';
import { validateAllContracts, resolveMustReadRefs, readContract, listContractFiles } from '../orchestrator/contracts.js';
import { splitFrontMatter, parseYaml } from './yaml-lite.js';
import { countWords } from './tokens.js';
import { collectSkillRoots } from './project-context.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(HERE, '..', '..');

/** 从 7 份契约的 must_read / external_skill_refs 聚合真正被引用的外部技能名（去重排序）。 */
export function referencedSkillNames(contractFiles = listContractFiles()) {
  const names = new Set();
  for (const file of contractFiles) {
    try {
      const contract = readContract(file);
      for (const item of [
        ...(Array.isArray(contract.must_read) ? contract.must_read : []),
        ...(Array.isArray(contract.external_skill_refs) ? contract.external_skill_refs : []),
      ]) {
        if (item && item.skill && String(item.skill).trim()) names.add(String(item.skill).trim());
      }
    } catch { /* 契约解析错误由 validateAllContracts 报告 */ }
  }
  return [...names].sort();
}

export const WANTED_SKILLS = Object.freeze(referencedSkillNames());
export const GATE_SCRIPT_FILES = Object.freeze([
  'check-ai-patterns.js', 'check-degeneration.js', 'check-outline-contract.js',
  'style-whitelist.js', 'ai-patterns-long.js', 'ai-patterns-short.js', 'wordcount_core.js',
]);

function agentsHomes() {
  const homeDir = os.homedir();
  const candidates = [
    process.env.DSH_AGENTS_HOME,
    homeDir ? path.join(homeDir, '.agents') : null,
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.agents') : null,
    process.env.HOME ? path.join(process.env.HOME, '.agents') : null,
  ].filter((x) => typeof x === 'string' && x.trim() !== '').map((x) => path.resolve(x));
  return [...new Set(candidates)];
}

function inspectSkills(overrideRoots = null) {
  const homes = agentsHomes();
  const skillsRoots = Array.isArray(overrideRoots) && overrideRoots.length > 0
    ? [...overrideRoots]
    : homes.map((h) => path.join(h, 'skills'));
  const primaryRoot = skillsRoots[0] || path.join(process.cwd(), '.agents', 'skills');

  const wanted = referencedSkillNames().map((name) => {
    const hitRoot = skillsRoots.find((r) => fs.existsSync(path.join(r, name))) || primaryRoot;
    return {
      name,
      installed: skillsRoots.some((r) => fs.existsSync(path.join(r, name))),
      path: path.join(hitRoot, name),
    };
  });

  const memberNames = new Set();
  for (const h of homes) {
    const src = path.join(h, 'skills-sources', 'story-skills-main', 'skills');
    try {
      for (const e of fs.readdirSync(src, { withFileTypes: true })) {
        if (e.isDirectory()) memberNames.add(e.name);
      }
    } catch { /* 检出目录不存在 */ }
  }
  const missingNames = [];
  let installedCount = 0;
  for (const name of memberNames) {
    if (skillsRoots.some((r) => fs.existsSync(path.join(r, name)))) installedCount += 1;
    else missingNames.push(name);
  }
  const family = {
    installed: installedCount,
    total: memberNames.size,
    missing: memberNames.size - installedCount,
    missingNames,
  };
  return { root: primaryRoot, roots: skillsRoots, wanted, family, storySkillsFamily: { ...family, missingNames: [...family.missingNames] } };
}

function inspectGateScripts() {
  const dir = path.join(PLUGIN_DIR, 'lib', 'gates', 'vendor');
  const files = GATE_SCRIPT_FILES.map((n) => ({ name: n, present: fs.existsSync(path.join(dir, n)) }));
  return { dir, files, allPresent: files.every((f) => f.present) };
}

/** 只读检查：当前活跃派单租约与近期失败回执（来自 per-run 运行档案）。 */
function inspectDelegations(root) {
  const dir = path.join(inkwellPaths(root).work, 'delegations', 'runs');
  const active = [];
  let total = 0;
  let failedOutcomes = 0;
  const now = Date.now();
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (!rec || typeof rec !== 'object') continue;
        total += 1;
        if (rec.state !== 'released' && Number(rec.until) > now) {
          active.push({
            id: rec.id || name.replace(/\.json$/, ''), roleId: rec.roleId || null, chapter: rec.chapter ?? null,
            state: rec.state || 'active', until: rec.until, runId: rec.runId || null,
          });
        }
        if (rec.state === 'released' && ['error', 'timeout', 'receipt-invalid'].includes(rec.outcome)) failedOutcomes += 1;
      } catch { /* 损坏档案跳过 */ }
    }
  } catch { /* 尚未发生委派 */ }
  return { active, total, failedOutcomes };
}

/** 只读检查：生效稿 front matter 的 word-count 声明与正文实际字数是否一致（外部改稿后的漂移提示）。 */
function inspectWordCountDrift(root) {
  const drifts = [];
  let chapters = [];
  try { chapters = listChapters(root); } catch { return drifts; }
  for (const c of chapters) {
    if (!c || !c.file) continue;
    try {
      const raw = fs.readFileSync(c.file, 'utf8');
      const { frontMatter, body } = splitFrontMatter(raw);
      if (frontMatter === null) continue;
      const fm = parseYaml(frontMatter);
      const declared = Number(fm['word-count'] ?? fm.word_count ?? fm.wordCount);
      if (!Number.isFinite(declared)) continue;
      const actual = countWords(body);
      if (actual !== declared) {
        drifts.push({ chapter: c.number, file: path.basename(c.file), declared, actual });
      }
    } catch { /* 坏文件跳过，门禁另行报告 */ }
  }
  return drifts;
}

/**
 * @param {string} projectRoot
 * @param {object} [options] 可直接传 pluginConfig，或传 { pluginConfig, hint }
 */
export async function runDoctor(projectRoot, options = {}) {
  const opts = options && typeof options === 'object' && ('pluginConfig' in options || 'hint' in options || 'skillRoots' in options)
    ? options
    : { pluginConfig: options || {} };
  const root = path.resolve(projectRoot || process.cwd());
  const pluginConfig = opts.pluginConfig || {};
  const config = loadConfig(root, pluginConfig);
  const paths = inkwellPaths(root);

  const skillRoots = Array.isArray(opts.skillRoots) && opts.skillRoots.length > 0
    ? opts.skillRoots
    : collectSkillRoots({ projectRoot: root });
  const skills = inspectSkills(skillRoots);
  const storyCli = await probeStoryCli();
  const gateScripts = inspectGateScripts();
  const contractResults = validateAllContracts();

  const missingLocalRefs = [];
  const externalMissingRefs = [];
  const externalMissingDetail = [];
  const refsBySkill = new Map();
  for (const file of listContractFiles()) {
    try {
      const c = readContract(file);
      const { local, external } = resolveMustReadRefs(c, { projectRoot: root, pluginDir: PLUGIN_DIR, skillsRoots: skillRoots });
      for (const l of local) if (!l.exists) missingLocalRefs.push(l.file);
      for (const e of external) {
        const item = refsBySkill.get(e.skill) || { skill: e.skill, installed: true, missing: [] };
        if (!e.installed) {
          const refText = `${e.skill}${e.file ? `/${e.file}` : ''}${e.section ? `#${e.section}` : ''}`;
          externalMissingRefs.push(`${e.skill}${e.file ? `/${e.file}` : ''}`);
          externalMissingDetail.push({ skill: e.skill, file: e.file || null, section: e.section || null, reason: e.reason || 'missing-skill', ref: refText });
          item.missing.push({ file: e.file || null, section: e.section || null, reason: e.reason || 'missing-skill' });
        } else {
          item.installed = item.installed && skills.roots.some((r) => fs.existsSync(path.join(r, e.skill)));
        }
        refsBySkill.set(e.skill, item);
      }
    } catch { /* 契约解析错误已由 validateAllContracts 报告 */ }
  }
  const referencedSkills = referencedSkillNames().map((name) => {
    const found = refsBySkill.get(name);
    const inRoot = skills.roots.some((r) => fs.existsSync(path.join(r, name)));
    return { skill: name, installed: inRoot && (!found || found.missing.length === 0), missing: found ? found.missing : [] };
  });
  const externalMissingUnique = [...new Set(externalMissingRefs)];
  const externalMissingDetailUnique = externalMissingDetail.filter((item, idx, arr) => arr.findIndex((x) => x.ref === item.ref) === idx);
  skills.referenced = referencedSkills;
  skills.allRefsResolved = externalMissingUnique.length === 0;
  skills.skillsRoots = [...skills.roots];

  const storyOk = isStoryProject(root);
  const chapters = storyOk ? listChapters(root) : [];
  const wordCountDrift = storyOk ? inspectWordCountDrift(root) : [];
  let stateInfo = { revision: 0 };
  let stateCorrupt = false;
  let stateError = null;
  try {
    stateInfo = readState(root);
  } catch (err) {
    stateCorrupt = true;
    stateError = err && err.message ? err.message : String(err);
  }
  let mirror = { ok: false, differences: [] };
  try { mirror = diffMirror(root); } catch (err) { mirror = { ok: false, differences: [{ field: 'mirror', actual: String(err && err.message ? err.message : err) }] }; }

  const structure = storyOk ? inspectStructure({
    projectRoot: root,
    required: config.heroJourneyRequired === true,
    maxStageJump: config.heroMaxStageJump,
  }) : null;

  const gateAudit = readAudit(root, 'gates.log');
  const decisionAudit = readAudit(root, 'decisions.log');
  let acksCount = 0;
  let acksCorrupt = false;
  let acksError = null;
  try {
    acksCount = loadAcks(root).length;
  } catch (err) {
    acksCorrupt = true;
    acksError = err && err.message ? err.message : String(err);
    acksCount = 0;
  }

  const commits = gateAudit.filter((e) => e && typeof e === 'object' && e.kind === 'commit');
  const lastCommit = commits.length > 0 ? commits[commits.length - 1] : null;
  const failedPostOps = lastCommit && lastCommit.postOpsOk === false
    ? (Array.isArray(lastCommit.postOps) ? lastCommit.postOps.filter((s) => String(s).endsWith(':failed')) : [])
    : [];

  const fileError = config._fileError || null;
  const warnings = [];
  if (fileError) warnings.push(`墨井/config.json 解析失败（${fileError}），当前配置为默认值与插件配置兜底结果，请修复配置文件。`);
  if (stateCorrupt) warnings.push(`账本状态读取失败（${stateError}），请先备份并修复账本状态文件。`);
  if (acksCorrupt) warnings.push(`放行凭据存储损坏或不可读（${acksError}），门禁与提交将 fail-closed；请先备份并修复 墨井/audit/acks.json。`);
  if (missingLocalRefs.length > 0) warnings.push(`契约本地必读文件缺失：${[...new Set(missingLocalRefs)].join('、')}（缺失项不得编造已读）。`);
  if (externalMissingUnique.length > 0) {
    warnings.push(`外部技能引用缺失（不阻断）：${externalMissingUnique.join('、')}（缺失项不得编造已读）。`);
  }
  if (wordCountDrift.length > 0) {
    warnings.push(`字数字段漂移：${wordCountDrift.length} 章 front matter 的 word-count 与实际正文不一致（${wordCountDrift.slice(0, 5).map((d) => `${d.file}：申报 ${d.declared} / 实际 ${d.actual}`).join('；')}${wordCountDrift.length > 5 ? ' …' : ''}）。`);
  }

  return {
    at: new Date().toISOString(),
    projectRoot: root,
    isStoryProject: storyOk,
    healthy: !fileError && !stateCorrupt && !acksCorrupt && contractResults.every((r) => r.ok) && gateScripts.allPresent,
    config: {
      strict: config.strict,
      collaborationMode: config.collaborationMode,
      profile: config._profile,
      profileLabel: PROFILE_LABELS[config._profile] || config._profile,
      heroJourneyRequired: config.heroJourneyRequired,
      outlineContractStrict: config.outlineContractStrict,
      heroMaxStageJump: config.heroMaxStageJump,
      fileError,
      fileErrorPresent: Boolean(fileError),
      configFile: paths.config,
    },
    structure: structure
      ? {
        outlineDir: structure.outlineDir,
        declared: structure.declared,
        total: structure.total,
        covered: structure.coverage.covered,
        missingStages: structure.coverage.missing.length,
        undeclared: structure.undeclared.length,
        blocking: structure.findings.filter((f) => f.gate === 'blocking').length,
        ready: structure.ready,
      }
      : null,
    skills,
    storyCli,
    gateScripts,
    contracts: {
      total: contractResults.length,
      passed: contractResults.filter((c) => c.ok).length,
      failed: contractResults.filter((c) => !c.ok),
      results: contractResults.map((c) => ({ role: c.role, ok: c.ok, errors: c.errors })),
    },
    chapters: chapters.length,
    characters: storyOk ? listCharacters(root).length : 0,
    acks: acksCount,
    acksCorrupt,
    acksError,
    ledger: {
      revision: typeof stateInfo.revision === 'number' ? stateInfo.revision : 0,
      corrupt: stateCorrupt,
      error: stateError,
      stateCorrupt,
      stateError,
      mirrorConsistent: Boolean(mirror.ok),
      mirrorReason: mirror.reason || null,
      differences: mirror.differences || [],
      postOps: {
        lastCommitAt: lastCommit ? (lastCommit.at || lastCommit.ts || null) : null,
        lastPostOpsOk: lastCommit ? lastCommit.postOpsOk !== false : null,
        failedSteps: failedPostOps,
        pendingRebuild: failedPostOps.length > 0,
      },
    },
    refs: {
      missingLocal: [...new Set(missingLocalRefs)],
      externalMissing: externalMissingUnique,
      externalMissingDetail: externalMissingDetailUnique,
      skillsRoots: [...skills.roots],
    },
    wordCountDrift,
    delegations: storyOk ? inspectDelegations(root) : { active: [], total: 0, failedOutcomes: 0 },
    warnings,
    audit: {
      gates: gateAudit.length,
      decisions: decisionAudit.length,
    },
    paths: { inkwell: paths.inkwell, staging: paths.staging, audit: paths.audit, config: paths.config },
  };
}

/** 共用格式化器（CLI、inkwell_doctor 工具、/inkwell-doctor 斜杠命令同一份文本口径）。 */
export function formatDoctor(report, hint = '') {
  if (!report || typeof report !== 'object') return '墨井体检：无报告数据';
  const lines = [];
  lines.push(`墨井体检（${hint || '总览'}）`);
  lines.push(`项目：${report.projectRoot}${report.isStoryProject ? '' : '（尚未开书）'}`);
  const cfg = report.config || {};
  const strictText = cfg.strict ? '严格' : '宽松';
  lines.push(`模式：${cfg.collaborationMode || 'co-write'}｜门禁严格度：${strictText}｜结构档：${cfg.profileLabel || cfg.profile || '未知'}`);
  if (cfg.fileError || cfg.fileErrorPresent) {
    lines.push(`【配置损坏警告】墨井/config.json 解析失败：${cfg.fileError || '未知错误'}。当前配置由默认值兜底，请立即修复配置文件！`);
  }
  if (report.structure) {
    const s = report.structure;
    lines.push(`结构层：${s.declared}/${s.total} 章有阶段卡｜十二阶段覆盖 ${s.covered}/12（缺 ${s.missingStages} 阶）｜未声明 ${s.undeclared} 章｜${s.blocking > 0 ? `阻断 ${s.blocking} 条` : '无阻断'}`);
  }
  const skills = report.skills || { wanted: [], storySkillsFamily: { installed: 0, total: 0, missing: 0, missingNames: [] } };
  lines.push('技能（外部 skill 未安装不阻断本地零依赖门禁，仅如实标注）：');
  for (const s of skills.wanted || []) {
    lines.push(`  - ${s.name}：${s.installed ? '已就绪' : '未安装'}`);
  }
  if (Array.isArray(report.refs && report.refs.externalMissing) && report.refs.externalMissing.length > 0) {
    lines.push(`  - 外部技能引用缺失（不阻断）：${report.refs.externalMissing.join('、')}`);
  } else if (report.refs) {
    lines.push('  - 外部技能引用：全部已解析');
  }
  const fam = skills.family || skills.storySkillsFamily || { installed: 0, total: 0, missing: 0, missingNames: [] };
  lines.push(`  - story-skills 家族：${fam.installed}/${fam.total}（缺 ${fam.missing} 个，不自动安装）`);
  if (fam.missingNames && fam.missingNames.length > 0) {
    lines.push(`    缺：${fam.missingNames.slice(0, 12).join('、')}${fam.missingNames.length > 12 ? ' …' : ''}`);
  }
  const cli = report.storyCli || { available: false, commands: [] };
  lines.push(`story 命令行工具：${cli.available ? '已就绪' : '未找到'}`);
  if (cli.available) {
    lines.push(`  - 路径：${cli.file}`);
    lines.push(`  - 版本：${cli.version || '未知'}｜可用命令 ${(cli.commands || []).length} 个`);
  }
  lines.push(`门禁脚本：${report.gateScripts && report.gateScripts.allPresent ? '副本齐全' : '副本缺失'}`);
  const contracts = report.contracts || { total: 0, failed: [] };
  lines.push(`角色契约：${contracts.total - contracts.failed.length}/${contracts.total} 通过`);
  for (const f of contracts.failed || []) {
    lines.push(`  - 失败 ${f.role || ''}：${(f.errors || []).join('；')}`);
  }
  const ledger = report.ledger || { revision: 0, mirrorConsistent: false };
  const mirrorText = ledger.mirrorConsistent
    ? '一致'
    : (ledger.mirrorReason === 'missing-mirror' ? '未生成（新书正常，首次提交后生成）' : '有偏差');
  lines.push(`账本：修订号 ${ledger.revision}｜派生镜像${mirrorText}${typeof report.acks === 'number' ? `｜放行凭据 ${report.acks} 条` : ''}`);
  if (report.acksCorrupt) {
    lines.push(`【放行凭据损坏警告】墨井/audit/acks.json 解析失败：${report.acksError || '未知错误'}。当前放行凭据不可信，门禁与提交按 fail-closed 拒绝；请先备份修复。`);
  }
  if (ledger.corrupt || ledger.stateCorrupt) {
    lines.push(`【账本状态损坏警告】${ledger.error || ledger.stateError || '状态文件无法解析'}，请勿强行覆盖提交！`);
  }
  if (ledger.postOps && ledger.postOps.pendingRebuild) {
    lines.push(`派生后处理待重建：上次提交后处理未全部成功（${ledger.postOps.failedSteps.join('、') || '未知步骤'}），请运行 story reindex / wordcount 或重新触发受控提交修复派生镜像与索引。`);
  }
  if (report.chapters !== undefined) {
    lines.push(`章节与角色：章节 ${report.chapters}${typeof report.characters === 'number' ? `｜角色 ${report.characters}` : ''}`);
  }
  if (Array.isArray(report.wordCountDrift) && report.wordCountDrift.length > 0) {
    lines.push(`字数漂移：${report.wordCountDrift.length} 章 front matter 的 word-count 与正文实际字数不一致（详见提示）。`);
  }
  const del = report.delegations || null;
  if (del) {
    lines.push(`派单运行态：活跃租约 ${del.active.length} 个｜累计留痕 ${del.total} 条｜失败/超时/坏回执 ${del.failedOutcomes} 条`);
    for (const a of del.active.slice(0, 8)) {
      lines.push(`  - ${a.id}｜${a.roleId || '-'}｜第 ${a.chapter ?? '-'} 章｜state=${a.state}｜runId=${a.runId || '-'}`);
    }
  }
  const audit = report.audit || { gates: 0, decisions: 0 };
  lines.push(`审计：门禁 ${audit.gates} 条｜裁决 ${audit.decisions} 条`);
  for (const w of report.warnings || []) {
    lines.push(`提示：${w}`);
  }
  return lines.join('\n');
}
