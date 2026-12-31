#!/usr/bin/env node
/**
 * 墨井 CLI（零依赖）。
 *
 * 宿主无关的作者终端逃生舱与裁决入口（模型禁用作者子命令）。
 * 子命令：doctor / gate / memory / init / config / structure / ack / promote。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_CONFIG,
  INIT_PROFILE,
  PROFILE_LABELS,
  PROFILE_NAMES,
  loadConfig,
  saveConfigPatch,
  saveProfile,
} from '../lib/core/config.js';
import { inkwellPaths } from '../lib/core/paths.js';
import { sha256Hex } from '../lib/core/ack-store.js';
import { toErrorPayload } from '../lib/core/errors.js';
import { StoryCli } from '../lib/story-cli/api.js';
import { evaluate } from '../lib/gates/chain.js';
import { buildGateInput } from '../lib/gates/gate-input.js';
import { inspectStructure } from '../lib/gates/structure-gate.js';
import { isStoryProject, listChapters, listCharacters, requiredScenes, targetWords } from '../lib/ledger/story-project.js';
import { listRecords, newRecordId, validateRecord, writeRecord } from '../lib/memory/store.js';
import { searchRecords } from '../lib/memory/keyword.js';
import { initProject } from '../lib/core/init-project.js';
import { runDoctor, formatDoctor } from '../lib/core/doctor.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const BOOLEAN_KEYS = new Set([
  'json', 'required', 'force', 'help', 'strict', 'for-commit',
  'hero-required', 'outline-contract', 'require-full-coverage',
]);

function coerceFlagValue(key, raw) {
  if (BOOLEAN_KEYS.has(key)) {
    if (raw === true) return true;
    const s = String(raw).trim().toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
  }
  return raw;
}

/**
 * 解析 CLI 参数：
 *   支持 --k v、--k=v、--flag、--flag=false、--no-flag、-h、--help、-- 之后的位置参数原样进 `_`。
 */
export function parseArgs(argv = []) {
  const args = { _: [] };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const token = String(list[i]);
    if (token === '--') {
      for (let j = i + 1; j < list.length; j += 1) args._.push(String(list[j]));
      break;
    }
    if (token === '-h') {
      args.help = true;
      continue;
    }
    if (token.startsWith('--') && token.length > 2) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      if (eq >= 0) {
        const key = body.slice(0, eq);
        const val = body.slice(eq + 1);
        args[key] = coerceFlagValue(key, val);
      } else {
        const key = body.startsWith('no-') && !BOOLEAN_KEYS.has(body) && !(body in DEFAULT_CONFIG)
          ? body.slice(3)
          : body;
        const negate = body.startsWith('no-') && key !== body;
        const next = list[i + 1];
        if (negate) {
          args[key] = false;
        } else if (BOOLEAN_KEYS.has(key)) {
          if (next !== undefined && /^(true|false|1|0)$/i.test(String(next))) {
            args[key] = coerceFlagValue(key, String(next));
            i += 1;
          } else {
            args[key] = true;
          }
        } else if (next !== undefined && (String(next) === '-' || !String(next).startsWith('--'))) {
          args[key] = String(next);
          i += 1;
        } else {
          args[key] = true;
        }
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function resolveProject(args) {
  if (args.project) return path.resolve(String(args.project));
  return process.cwd();
}

function jsonOut(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function textOut(lines) {
  process.stdout.write(`${lines.join('\n')}\n`);
}

function helpLines() {
  return [
    '墨井 CLI（作者终端工具；模型不得通过 shell 调用 ack/init/config 等子命令）',
    '  doctor [--project <root>] [--json]            体检（不健康时退出码 1）',
    '  gate --file <正文> [--project <root>] [--json] 门禁自检（退出码：pass=0，review=2，block/unavailable=1）',
    '  structure [--project <root>] [--required=true|false]  结构体检（只读）',
    `  config [--profile <${PROFILE_NAMES.join('|')}>] [--outline-contract=true|false] [--hero-required=true|false]  配置查看 / 切结构档`,
    '  memory search --query <文本> [--json]         记忆检索',
    '  memory write --file <记录 json>               写入记忆',
    '  init --title <书名> [--dir <目录>] [--sub-genre <题材样式>]  开书',
    '  ack --rule <编号> --chapter <章号> --reason "<理由>" (--file <候选稿> | --sha256/--candidate-sha256/--candidate-sha <64hex>) [--scope chapter|finding] [--fingerprint <64hex>] [--ttl-hours <小时>]  作者显式放行',
    '  promote --candidate <candidateId> [--project <root>] [--mode append|revision] [--expected-revision <n>] [--json]  作者放行后晋升候选稿',
  ];
}

/** 体检（与 inkwell_doctor 工具共用同一 runDoctor 与 formatDoctor）。 */
async function cmdDoctor(args) {
  const root = resolveProject(args);
  const report = await runDoctor(root, {});
  if (!report.healthy) process.exitCode = 1;
  if (args.json) {
    jsonOut(report);
    return;
  }
  textOut(formatDoctor(report, '').split('\n'));
}

/** 门禁自检：pass=0，review=2，block/unavailable=1。 */
async function cmdGate(args) {
  const root = resolveProject(args);
  // 相对 --file / --outline 一律相对项目根解析（不按 process.cwd()）
  const file = args.file ? path.resolve(root, String(args.file)) : null;
  if (!file) {
    textOut(['用法：inkwell gate --file <正文路径> [--project <root>] [--chapter N] [--for-commit] [--json]']);
    process.exitCode = 2;
    return;
  }
  const config = loadConfig(root, {});
  const cli = await StoryCli.create({ projectRoot: root });
  const chapter = args.chapter !== undefined ? Number(args.chapter) : undefined;
  let input;
  try {
    input = buildGateInput({
      projectRoot: root,
      chapterPath: file,
      chapter: Number.isInteger(chapter) ? chapter : undefined,
      mode: args.mode === 'revision' ? 'revision' : 'append',
      forCommit: args['for-commit'] === true,
      config,
      storyCli: cli,
      overrides: {
        outlinePath: args.outline ? path.resolve(root, String(args.outline)) : undefined,
        ...(args.strict !== undefined ? { strict: args.strict === true } : {}),
      },
    });
  } catch (err) {
    const payload = toErrorPayload(err);
    if (args.json) jsonOut({ verdict: 'unavailable', error: payload, canPromote: false, canCommit: false });
    else textOut([`门禁输入无效（fail-closed）：${payload.code} ${payload.message}`]);
    process.exitCode = 1;
    return;
  }
  const result = await evaluate(input);
  if (args.json) {
    jsonOut({
      verdict: result.verdict,
      findings: result.findings,
      coverageComplete: result.coverageComplete,
      unavailableSteps: result.unavailableSteps,
      localFailure: result.localFailure,
      contentSha256: result.contentSha256,
      canPromote: result.canPromote,
      canCommit: result.canCommit,
      usage: result.usage,
      stepStatuses: result.stepStatuses,
      inputSummary: result.inputSummary,
    });
  } else {
    textOut([
      `判定：${result.verdict}`,
      ...result.findings.map((f) => `- [${f.severity}/${f.gate}] ${f.ruleId} ${f.location}\n  ${f.issue}${Array.isArray(f.reviewers) && f.reviewers.length > 0 ? `\n  审校：${f.reviewers.join('+')}` : ''}${f.acked ? `\n  （已放行：${f.ackReason}）` : ''}`),
      `输入摘要：${JSON.stringify(result.inputSummary)}`,
    ]);
  }
  process.exitCode = result.verdict === 'pass' ? 0
    : result.verdict === 'review' ? 2 : 1;
}

/** 记忆检索与写入。 */
async function cmdMemory(args) {
  const root = resolveProject(args);
  const sub = args._[1] || 'search';
  if (sub === 'write') {
    if (!args.file) {
      textOut(['用法：inkwell memory write --file <记录 json>']);
      process.exitCode = 2;
      return;
    }
    const raw = JSON.parse(fs.readFileSync(path.resolve(String(args.file)), 'utf8'));
    const record = { ...raw };
    if (!record.id) record.id = newRecordId();
    if (!record.status) record.status = 'active';
    if (!record.valid_from) record.valid_from = new Date().toISOString().slice(0, 10);
    const errors = validateRecord(record);
    if (errors.length > 0) {
      textOut([`记忆记录不合规：${errors.join('；')}`]);
      process.exitCode = 1;
      return;
    }
    const file = writeRecord(root, record);
    textOut([`已写入：${file}`]);
    return;
  }
  const records = listRecords(root);
  const rules = {
    any: args.any ? String(args.any).split(/[,，\n]/).map((s) => s.trim()).filter(Boolean) : [],
    all: args.all ? String(args.all).split(/[,，\n]/).map((s) => s.trim()).filter(Boolean) : [],
    none: args.none ? String(args.none).split(/[,，\n]/).map((s) => s.trim()).filter(Boolean) : [],
  };
  if (!rules.any.length && !rules.all.length && !rules.none.length && args.query) {
    rules.any = [String(args.query)];
  }
  const hits = searchRecords(records, rules, { limit: Number(args.limit) || 20 });
  if (args.json) {
    jsonOut(hits.map((h) => h.record));
    return;
  }
  if (hits.length === 0) {
    textOut(['无命中记忆。']);
    return;
  }
  textOut(hits.map((h) => `- [${h.record.scope.level}] ${h.record.assertion}`));
}

/** 配置查看与结构档/细纲契约/阶段卡独立开关（保留手写其它键）。 */
async function cmdConfig(args) {
  const root = resolveProject(args);
  const configFile = inkwellPaths(root).config;
  const switchPatch = {};
  if (args['outline-contract'] !== undefined) {
    if (typeof args['outline-contract'] !== 'boolean') {
      throw new Error('--outline-contract 只接受 true 或 false（如 --outline-contract=false）');
    }
    switchPatch.outlineContractStrict = args['outline-contract'];
  }
  if (args['hero-required'] !== undefined) {
    if (typeof args['hero-required'] !== 'boolean') {
      throw new Error('--hero-required 只接受 true 或 false（如 --hero-required=false）');
    }
    switchPatch.heroJourneyRequired = args['hero-required'];
  }
  if (args.strict !== undefined) {
    if (typeof args.strict !== 'boolean') {
      throw new Error('--strict 只接受 true 或 false（如 --strict=false 或 --no-strict）');
    }
    switchPatch.strict = args.strict;
  }

  if (args.profile || Object.keys(switchPatch).length > 0) {
    let result = { before: null, after: null, file: configFile, changes: {} };
    if (args.profile) {
      result = saveProfile(root, String(args.profile));
    }
    if (Object.keys(switchPatch).length > 0) {
      const patchResult = saveConfigPatch(root, switchPatch);
      result = {
        ...result,
        after: args.profile ? result.after : patchResult.config._profile,
        changes: { ...result.changes, ...switchPatch },
        config: patchResult.config,
      };
    }
    const effective = loadConfig(root, {});
    if (args.json) {
      jsonOut({ ...result, effectiveProfile: effective._profile, config: effective });
      return;
    }
    textOut([
      args.profile
        ? `结构档：${PROFILE_LABELS[result.before] || result.before} → ${PROFILE_LABELS[result.after] || result.after}（${result.after}）`
        : `配置开关已更新：${Object.entries(switchPatch).map(([k, v]) => `${k}=${v}`).join('，')}`,
      `已写入：${result.file}`,
      `生效：阶段卡${effective.heroJourneyRequired ? '必须声明（缺失即阻断）' : '不强制（缺失只提示）'}｜细纲契约${effective.outlineContractStrict ? '保持阻断' : '降为提醒'}`,
    ]);
    return;
  }
  const config = loadConfig(root, {});
  if (args.json) {
    jsonOut({ file: configFile, profile: config._profile, sources: config._sources, config });
    return;
  }
  textOut([
    `配置文件：${configFile}${config._sources.fileConfig === false ? '（不存在，全用默认值）' : ''}`,
    config._fileError ? `警告：解析失败（${config._fileError}）；已回退默认值，不会覆盖你的文件` : '',
    `结构档：${PROFILE_LABELS[config._profile] || config._profile}（profile=${config._profile}）`,
    `  阶段卡：${config.heroJourneyRequired ? '必须声明，缺失即阻断' : '不强制，缺失只提示'}`,
    `  细纲契约：${config.outlineContractStrict ? 'vendor blocking 保持阻断' : 'vendor blocking 降为提醒'}`,
    `阻断档：${config.strict ? 'blocking 拒绝落盘' : 'blocking 只告警'}`,
    `预算：任务包 ${config.taskPackBudgetTokens} tokens｜记忆层 ${config.memoryBudgetBytes} 字节｜并行 ${config.maxParallel}`,
    `结构：跳阶阈值 ${config.heroMaxStageJump} 阶`,
    '',
    `切档：inkwell config --profile <${PROFILE_NAMES.join('|')}>`,
  ].filter(Boolean));
}

/** 全书结构体检（只读，不改任何文件）。 */
async function cmdStructure(args) {
  const root = resolveProject(args);
  const config = loadConfig(root, {});
  const report = inspectStructure({
    projectRoot: root,
    required: args.required !== undefined ? args.required === true : config.heroJourneyRequired,
    maxStageJump: config.heroMaxStageJump,
  });
  if (args.json) {
    jsonOut(report);
    return;
  }
  const lines = [
    `结构体检：${report.outlineDir || '（没有大纲目录）'}`,
    `细纲 ${report.total} 份｜有合法阶段卡 ${report.declared} 份｜非法/损坏 ${report.invalidDeclared || 0} 份｜未声明 ${report.undeclared.length} 份｜十二阶段覆盖 ${report.coverage.covered}/12`,
  ];
  if (!report.exists) {
    lines.push('目录不存在：先让架构师产出 大纲/细纲_第NNN章.md，或在 墨井/config.json 指向别处。');
    textOut(lines);
    return;
  }
  for (const item of (report.invalidItems || [])) {
    lines.push(`- 第${item.chapter ?? '?'}章（${item.relFile || item.file}）：阶段卡非法或不可读（${item.reason}）`);
  }
  if (report.coverage.missing.length > 0) {
    lines.push(`缺阶段：${report.coverage.missing.map((m) => `${m.order}.${m.label}`).join('、')}`);
  }
  if (report.coverage.regressions.length > 0) {
    lines.push(`阶段倒序：${report.coverage.regressions.map((r) => `${r.from}→${r.to}`).join('、')}`);
  }
  for (const c of report.chapters) {
    const blocking = c.findings.filter((f) => f.gate === 'blocking').length;
    const flag = blocking > 0 ? '阻断' : c.findings.length > 0 ? '提示' : '通过';
    lines.push(`- 第${c.chapter ?? '?'}章 ${c.label}（${c.order}/12，${c.actLabel || ''}）：${flag}${c.findings.length > 0 ? ` ${c.findings.length} 条` : ''}`);
    for (const f of c.findings) lines.push(`    [${f.gate}] ${f.ruleId} ${f.issue}`);
  }
  if (report.undeclared.length > 0) {
    lines.push(`未声明阶段：${report.undeclared.map((u) => `第${u.chapter ?? '?'}章`).join('、')}`);
  }
  lines.push(report.ready ? '结论：结构层就绪（无阻断项）。' : '结论：结构层未就绪——先补阶段卡再开写。');
  textOut(lines);
}

/** 开书（共用 initProject）。 */
async function cmdInit(args) {
  const title = args.title ? String(args.title) : '未命名作品';
  const dir = args.dir ? path.resolve(String(args.dir)) : path.resolve(process.cwd(), 'story-project');
  const subGenre = args['sub-genre'] !== undefined && args['sub-genre'] !== true ? String(args['sub-genre']) : undefined;
  const result = await initProject({ title, dir, subGenre });
  textOut(result.lines || [result.reason || '开书失败']);
  if (!result.ok) process.exitCode = 1;
}

/** 显式放行（仅作者终端）。 */
async function cmdAck(args) {
  const { issueAuthorAck } = await import('../lib/core/ack-store.js');
  const root = resolveProject(args);
  if (!args.rule || args.rule === true) {
    textOut(['用法：inkwell ack --rule <规则编号> --chapter <章号> --reason "<非空理由>" (--file <候选稿> | --sha256/--candidate-sha256/--candidate-sha <64hex>) [--scope chapter|finding] [--fingerprint <64hex>]']);
    process.exitCode = 2;
    return;
  }
  let sha = args.sha256 || args['candidate-sha256'] || args['candidate-sha'];
  if (!sha && args.file && args.file !== true) {
    const file = path.resolve(String(args.file));
    sha = sha256Hex(fs.readFileSync(file, 'utf8'));
  }
  const scope = args.scope !== undefined ? String(args.scope) : (args.fingerprint ? 'finding' : 'chapter');
  const entry = issueAuthorAck(root, {
    ruleId: String(args.rule),
    reason: args.reason !== undefined && args.reason !== true ? String(args.reason) : '',
    chapter: args.chapter,
    candidateSha256: sha,
    scope,
    fingerprint: args.fingerprint !== undefined && args.fingerprint !== true ? String(args.fingerprint) : undefined,
    ttlHours: args['ttl-hours'] !== undefined ? Number(args['ttl-hours']) : undefined,
  }, {
    ttlHours: args['ttl-hours'] !== undefined ? Number(args['ttl-hours']) : undefined,
    channel: 'cli',
  });
  const payload = { ok: true, ack: entry };
  if (args.json) jsonOut(payload);
  else textOut([`已放行：${entry.ruleId}（scope=${entry.scope}，第 ${entry.chapter} 章，绑定 SHA256 ${entry.candidateSha256.slice(0, 12)}…，有效期至 ${entry.expiresAt}；理由：${entry.reason}）`]);
}

async function cmdPromote(args) {
  const candidateId = args.candidate && args.candidate !== true
    ? String(args.candidate)
    : (args._[1] ? String(args._[1]) : '');
  if (!candidateId) {
    if (args.json) jsonOut({ ok: false, code: 'INVALID_ARGS', message: '缺少 --candidate <candidateId>' });
    else textOut(['用法：inkwell promote --candidate <candidateId> [--project <root>] [--mode append|revision] [--expected-revision <n>] [--json]']);
    process.exitCode = 2;
    return;
  }
  const root = resolveProject(args);
  const config = loadConfig(root, {});
  const cli = await StoryCli.create({ projectRoot: root });
  const { promoteCandidate } = await import('../lib/ledger/candidates.js');
  const expectedRevision = args['expected-revision'] !== undefined && args['expected-revision'] !== true
    ? Number(args['expected-revision'])
    : undefined;
  const result = await promoteCandidate({
    projectRoot: root,
    candidateId,
    config,
    storyCli: cli && cli.available ? cli : null,
    mode: args.mode === 'revision' || args.mode === 'append' ? args.mode : undefined,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  });
  if (args.json) {
    jsonOut(result);
  } else if (result.ok) {
    textOut([
      `已晋升候选稿 ${result.candidateId} → ${result.target}`,
      result.snapshot ? `旧稿快照：${result.snapshot.file}` : null,
      result.archivedTo ? `原 staging 已归档：${result.archivedTo}` : null,
    ].filter(Boolean));
  } else {
    textOut([
      `晋升未完成（${result.status}）：${result.reason}`,
      ...(result.findings || []).filter((f) => !f.acked && (f.gate === 'blocking' || f.gate === 'review_required')).slice(0, 10)
        .map((f) => `- [${f.gate}] ${f.ruleId || f.category}：${f.issue}`),
    ]);
  }
  process.exitCode = result.ok ? 0 : (result.status === 'awaiting_author' || result.verdict === 'review' ? 2 : 1);
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const command = args._[0] || 'doctor';
  if (args.help || command === 'help') {
    textOut(helpLines());
    process.exitCode = 0;
    return;
  }
  const known = new Set(['doctor', 'gate', 'memory', 'init', 'config', 'structure', 'ack', 'promote']);
  if (!known.has(command)) {
    textOut([`未知子命令：${command}`, ...helpLines()]);
    process.exitCode = 2;
    return;
  }
  try {
    switch (command) {
      case 'doctor': await cmdDoctor(args); break;
      case 'gate': await cmdGate(args); break;
      case 'memory': await cmdMemory(args); break;
      case 'init': await cmdInit(args); break;
      case 'config': await cmdConfig(args); break;
      case 'structure': await cmdStructure(args); break;
      case 'ack': await cmdAck(args); break;
      case 'promote': await cmdPromote(args); break;
      default: break;
    }
  } catch (err) {
    const payload = toErrorPayload(err);
    if (args.json) jsonOut({ ok: false, ...payload });
    else textOut([`墨井命令失败：${payload.code ? `[${payload.code}] ` : ''}${payload.message}`]);
    process.exitCode = payload.code === 'ACK_INVALID' ? 2 : 1;
  }
}

const isDirectRun = Boolean(process.argv[1])
  && (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
    || pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url);

if (isDirectRun) {
  await main();
}
