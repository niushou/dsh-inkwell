#!/usr/bin/env node
/**
 * pass-to-pass 与测试体哈希奇偶审计。
 *
 *   node scripts/check-test-parity.mjs \
 *     --baseline <baseline-tests.json> \
 *     --current <final-tests.json> \
 *     [--migrations test/test-migrations.json]
 *
 * 规则（任一违反退出码 1，参数错误退出码 2）：
 *  1. current 必须全量执行（filtered === 0）、failed === 0，所有用例 status === 'passed'。
 *  2. baseline 每个 fullName 必须在 current 中存在且 passed。
 *  3. bodyHash 或 fullName 变化必须在 migrations 中找到精确匹配的登记项
 *     （oldFullName/newFullName/oldBodyHash/newBodyHash 全等，reason.trim().length >= 15）；
 *     反向校验 migrations 不得有未使用的僵尸条目。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function parseArgs(argv) {
  const out = { baseline: null, current: null, migrations: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    let key = token;
    let inline;
    if (token.startsWith('--') && token.includes('=')) {
      const idx = token.indexOf('=');
      key = token.slice(0, idx);
      inline = token.slice(idx + 1);
    }
    if (key === '--help' || key === '-h') {
      out.help = true;
      continue;
    }
    if (!['--baseline', '--current', '--migrations'].includes(key)) {
      throw new Error(`未知参数：${token}`);
    }
    const v = inline !== undefined ? inline : argv[++i];
    if (!v) throw new Error(`${key} 缺少参数值`);
    out[key.slice(2)] = path.resolve(v);
  }
  if (!out.help && (!out.baseline || !out.current)) {
    throw new Error('必须同时提供 --baseline 与 --current');
  }
  return out;
}

export function checkParity({ baseline, current, migrations = [] }) {
  const errors = [];
  const matchedMigrations = new Set();
  const migrationList = Array.isArray(migrations) ? migrations : (migrations && migrations.migrations) || [];

  if (!Array.isArray(current.tests)) errors.push('current.tests 不是数组');
  if (!Array.isArray(baseline.tests)) errors.push('baseline.tests 不是数组');
  if (errors.length > 0) return { ok: false, errors, matchedMigrations: 0, totalMigrations: migrationList.length };

  if (current.failed !== 0) errors.push(`current.failed = ${current.failed}（要求 0）`);
  if (current.filtered !== 0) errors.push(`current.filtered = ${current.filtered}（非全量运行，filtered 必须为 0）`);
  if (current.runnerError) errors.push(`current.runnerError = ${current.runnerError}`);
  if (current.executed !== current.registered) {
    errors.push(`current.executed (${current.executed}) !== registered (${current.registered})`);
  }

  const currentByName = new Map();
  for (const t of current.tests) {
    if (currentByName.has(t.fullName)) errors.push(`current 存在重复 fullName：${t.fullName}`);
    currentByName.set(t.fullName, t);
  }
  const baselineNames = new Set();
  for (const b of baseline.tests) {
    if (baselineNames.has(b.fullName)) errors.push(`baseline 存在重复 fullName：${b.fullName}`);
    baselineNames.add(b.fullName);
  }

  for (const b of baseline.tests) {
    const c = currentByName.get(b.fullName);
    if (c) {
      if (c.status !== 'passed') {
        errors.push(`基线用例未通过：${b.fullName} → status=${c.status}`);
        continue;
      }
      if (c.bodyHash !== b.bodyHash) {
        const idx = migrationList.findIndex((m) =>
          m && m.oldFullName === b.fullName && m.newFullName === c.fullName
          && m.oldBodyHash === b.bodyHash && m.newBodyHash === c.bodyHash);
        if (idx === -1) {
          errors.push(`测试体哈希变更未登记：${b.fullName}（baseline=${b.bodyHash} current=${c.bodyHash}）`);
        } else if (typeof migrationList[idx].reason !== 'string' || migrationList[idx].reason.trim().length < 15) {
          errors.push(`迁移条目 reason 不足 15 字：#${idx} ${b.fullName}`);
          matchedMigrations.add(idx);
        } else {
          matchedMigrations.add(idx);
        }
      }
      continue;
    }
    // fullName 变更：按 oldFullName + oldBodyHash 精确匹配登记项，再由下方核对 newFullName 与 newBodyHash
    const idx = migrationList.findIndex((m, mi) =>
      !matchedMigrations.has(mi) && m && m.oldFullName === b.fullName
      && m.oldBodyHash === b.bodyHash
      && Boolean(m.newFullName)
      && currentByName.get(m.newFullName));
    if (idx !== -1) {
      const m = migrationList[idx];
      const target = currentByName.get(m.newFullName);
      if (target.status !== 'passed') {
        errors.push(`迁移后目标用例未通过：${m.newFullName}`);
      } else if (m.newBodyHash !== target.bodyHash) {
        errors.push(`迁移条目 newBodyHash 与 current 不一致：${m.newFullName}`);
      } else if (typeof m.reason !== 'string' || m.reason.trim().length < 15) {
        errors.push(`迁移条目 reason 不足 15 字：#${idx} ${b.fullName}`);
        matchedMigrations.add(idx);
      } else {
        matchedMigrations.add(idx);
      }
    } else {
      errors.push(`基线用例在 current 中缺失（且无合法迁移登记）：${b.fullName}`);
    }
  }

  migrationList.forEach((m, idx) => {
    if (!matchedMigrations.has(idx)) {
      errors.push(`僵尸迁移条目（未匹配任何实际基线→当前差异）：#${idx} ${m && m.oldFullName} → ${m && m.newFullName}`);
    }
  });

  return {
    ok: errors.length === 0,
    errors,
    matchedMigrations: matchedMigrations.size,
    totalMigrations: migrationList.length,
    baselineCount: baseline.tests.length,
    currentCount: current.tests.length,
    currentPassed: current.tests.filter((t) => t.status === 'passed').length,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write('用法：node scripts/check-test-parity.mjs --baseline <json> --current <json> [--migrations <json>]\n');
    process.exitCode = 0;
    return;
  }
  const baseline = JSON.parse(fs.readFileSync(args.baseline, 'utf8'));
  const current = JSON.parse(fs.readFileSync(args.current, 'utf8'));
  const migrationsPath = args.migrations || path.resolve(HERE, '..', 'test', 'test-migrations.json');
  const migrations = fs.existsSync(migrationsPath) ? JSON.parse(fs.readFileSync(migrationsPath, 'utf8')) : [];
  const result = checkParity({ baseline, current, migrations });
  result.migrationsFile = migrationsPath;
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`check-test-parity 参数/IO 错误：${err.message}\n`);
    process.exitCode = 2;
  });
}
