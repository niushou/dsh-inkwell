#!/usr/bin/env node
/**
 * 多 Agent 黄金评测（G1 契约与题材注入 / G2 回执协议 / G3 所有权与预算护栏）。
 *
 * 用法：
 *   node scripts/eval-multi-agent.mjs --lane m [--out report.json]
 *   node scripts/eval-multi-agent.mjs --lane h [--out report.json]
 *
 * lane m：确定性脚本化评测（零网络、零模型），入全量测试；
 * lane h：真实模型趋势评测，需 DEEPSEEK_API_KEY，并委托真机运行器 h-lane-real-model.mjs 执行（本脚本自身不直接发网络请求）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { buildDelegatedPrompt } from '../lib/orchestrator/delegate.js';
import { parseReviewReceipt } from '../lib/plugin/review-protocol.js';
import { parseSubagentResult } from '../lib/orchestrator/dispatcher.js';
import { checkStagingOwnership } from '../lib/core/role-policy.js';
import { mergeFindings } from '../lib/orchestrator/pipeline.js';
import { DelegationCoordinator } from '../lib/orchestrator/delegate.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const GOLDEN_DIR = path.join(PLUGIN_ROOT, 'test', 'eval', 'multi-agent-golden');

function parseArgs(argv) {
  const out = { lane: 'm', out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--lane') out.lane = argv[++i] || 'm';
    else if (a.startsWith('--lane=')) out.lane = a.slice('--lane='.length);
    else if (a === '--out') out.out = argv[++i] || null;
    else if (a.startsWith('--out=')) out.out = a.slice('--out='.length);
  }
  return out;
}

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function touch(file, text = 'x\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function makeProjectFixture() {
  const root = mkTemp('ik-eval-proj-');
  touch(path.join(root, 'story.md'), '---\ntitle: 评测书\n---\n\n# 评测书\n');
  return root;
}

function makeSkillsFixture() {
  const root = mkTemp('ik-eval-skills-');
  for (const name of ['通用长篇', '悬疑']) {
    touch(path.join(root, 'story-setup', 'references', 'agent-references', 'genre-styles', `${name}.md`), `# ${name}\n`);
  }
  return root;
}

function evalG1(c) {
  const projectRoot = makeProjectFixture();
  const skillsRoots = [makeSkillsFixture()];
  const text = buildDelegatedPrompt({
    toolName: c.toolName,
    prompt: c.prompt,
    projectRoot,
    skillsRoots,
    genre: c.genreStyle || null,
  });
  const problems = [];
  for (const m of c.expectMarkers || []) {
    if (!text.includes(m)) problems.push(`缺少标记：${m}`);
  }
  for (const m of c.expectExcluded || []) {
    if (text.includes(m)) problems.push(`不应出现：${m}`);
  }
  return { passed: problems.length === 0, detail: problems.join('；') || `prompt ${Buffer.byteLength(text, 'utf8')} bytes` };
}

function evalG2(c) {
  const problems = [];
  if (c.kind === 'review-receipt') {
    const r = parseReviewReceipt(c.receipt);
    const e = c.expect || {};
    if (Boolean(r.ok) !== Boolean(e.ok)) problems.push(`ok=${r.ok}，期望 ${e.ok}`);
    if (e.ok) {
      if (e.effectiveVerdict && r.effectiveVerdict !== e.effectiveVerdict) problems.push(`effectiveVerdict=${r.effectiveVerdict}，期望 ${e.effectiveVerdict}`);
      if (e.mappedFromUnknown !== undefined && Boolean(r.mappedFromUnknown) !== Boolean(e.mappedFromUnknown)) problems.push(`mappedFromUnknown=${r.mappedFromUnknown}，期望 ${e.mappedFromUnknown}`);
      if (e.findingCount !== undefined && (r.receipt.findings || []).length !== e.findingCount) problems.push(`findings=${(r.receipt.findings || []).length}，期望 ${e.findingCount}`);
    } else if (e.errorCode && r.errorCode !== e.errorCode) {
      problems.push(`errorCode=${r.errorCode}，期望 ${e.errorCode}`);
    }
  } else if (c.kind === 'subagent-result') {
    const r = parseSubagentResult({ stopReason: c.stopReason, output: [{ type: 'text', text: c.text }] });
    const e = c.expect || {};
    if (Boolean(r.ok) !== Boolean(e.ok)) problems.push(`ok=${r.ok}，期望 ${e.ok}`);
    if (e.ok) {
      if (e.structuredSummary !== undefined) {
        const got = r.structured && r.structured.summary;
        if (got !== e.structuredSummary) problems.push(`summary=${got}，期望 ${e.structuredSummary}`);
      }
    } else if (e.errorCode && r.errorCode !== e.errorCode) {
      problems.push(`errorCode=${r.errorCode}，期望 ${e.errorCode}`);
    }
  } else {
    problems.push(`未知用例类型：${c.kind}`);
  }
  return { passed: problems.length === 0, detail: problems.join('；') || 'ok' };
}

function evalG3(c) {
  const problems = [];
  if (c.kind === 'staging-ownership') {
    const r = checkStagingOwnership(c.roleId, c.path);
    if (r.ok !== Boolean(c.expectAllowed)) problems.push(`allowed=${r.ok}，期望 ${c.expectAllowed}${r.reason ? `（${r.reason}）` : ''}`);
  } else if (c.kind === 'merge-findings') {
    const merged = mergeFindings([c.findings || []]);
    if (merged.length !== c.expectCount) problems.push(`合并后 ${merged.length} 条，期望 ${c.expectCount}`);
    const revs = (merged[0] && merged[0].reviewers) || [];
    for (const want of c.expectReviewers || []) {
      if (!revs.includes(want)) problems.push(`缺少 reviewer ${want}（实际 ${revs.join(',')}）`);
    }
  } else if (c.kind === 'budget') {
    const root = makeProjectFixture();
    const coord = new DelegationCoordinator({ maxParallel: 4, maxDelegationsPerChapter: c.maxDelegationsPerChapter });
    let gotCode = null;
    try {
      for (let i = 0; i < c.maxDelegationsPerChapter; i += 1) {
        const lease = coord.acquire(root, { chapter: 1, toolName: 'inkwell_writer' });
        coord.release(root, lease.id, { reason: 'tool-failed', outcome: 'error' });
      }
      coord.acquire(root, { chapter: 1, toolName: 'inkwell_writer' });
    } catch (err) {
      gotCode = (err && err.details && err.details.code) || (err && err.message) || 'error';
    }
    if (gotCode !== c.expectErrorCode) problems.push(`errorCode=${gotCode}，期望 ${c.expectErrorCode}`);
  } else {
    problems.push(`未知用例类型：${c.kind}`);
  }
  return { passed: problems.length === 0, detail: problems.join('；') || 'ok' };
}

function runLaneM() {
  const suites = ['G1', 'G2', 'G3'];
  const results = [];
  const evaluators = { G1: evalG1, G2: evalG2, G3: evalG3 };
  for (const suite of suites) {
    const file = path.join(GOLDEN_DIR, `${suite}.json`);
    const golden = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const c of golden.cases) {
      let r;
      try { r = evaluators[suite](c); } catch (err) { r = { passed: false, detail: `异常：${err && err.message ? err.message : String(err)}` }; }
      results.push({ suite, id: c.id, kind: c.kind, passed: r.passed, detail: r.detail });
    }
  }
  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  return {
    ok: failed === 0,
    lane: 'm',
    mode: 'scripted-deterministic',
    generatedAt: new Date().toISOString(),
    total: results.length,
    passed,
    failed,
    suites: suites.map((s) => ({ suite: s, total: results.filter((r) => r.suite === s).length, passed: results.filter((r) => r.suite === s && r.passed).length })),
    cases: results,
  };
}

function runLaneH(out) {
  if (!process.env.DEEPSEEK_API_KEY) {
    return {
      code: 2,
      report: {
        ok: false, lane: 'h', blocked: true,
        reason: '缺少 DEEPSEEK_API_KEY（真实模型趋势评测需由作者导出密钥后执行）',
        generatedAt: new Date().toISOString(),
      },
    };
  }
  // 真机运行器路径由使用者通过环境变量提供：仓库内不内置任何本机路径。
  const candidates = [process.env.INKWELL_H_LANE_RUNNER].filter(Boolean);
  const runner = candidates.find((p) => fs.existsSync(p));
  if (!runner) {
    return {
      code: 2,
      report: {
        ok: false, lane: 'h', blocked: true,
        reason: '已提供 DEEPSEEK_API_KEY，但未找到真机运行器 h-lane-real-model.mjs（可用 INKWELL_H_LANE_RUNNER 指定）',
        generatedAt: new Date().toISOString(),
      },
    };
  }
  const args = [runner];
  if (out) args.push('--out', out);
  const res = spawnSync(process.execPath, args, { stdio: 'inherit', env: process.env, cwd: PLUGIN_ROOT });
  return {
    code: res.status === 0 ? 0 : 1,
    report: {
      ok: res.status === 0,
      lane: 'h', delegated: true, runner,
      exitCode: res.status,
      generatedAt: new Date().toISOString(),
    },
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const lane = String(args.lane || 'm').toLowerCase();
  if (lane !== 'm' && lane !== 'h') {
    console.error(JSON.stringify({ ok: false, error: `未知 lane：${args.lane}` }));
    process.exit(2);
  }
  let code = 0;
  let report;
  if (lane === 'm') {
    report = runLaneM();
    code = report.ok ? 0 : 1;
  } else {
    const res = runLaneH(args.out);
    report = res.report;
    code = res.code;
  }
  const text = JSON.stringify(report, null, 2);
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(path.resolve(args.out), `${text}\n`, 'utf8');
  }
  if (!args.out || code !== 0) process.stdout.write(`${text}\n`);
  process.exit(code);
}

main();
