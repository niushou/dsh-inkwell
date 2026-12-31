import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from '../harness.mjs';
import { tempDir } from '../helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..', '..');
const SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'eval-multi-agent.mjs');
const GOLDEN_DIR = path.join(PLUGIN_ROOT, 'test', 'eval', 'multi-agent-golden');

function goldenCount(name) {
  return JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, `${name}.json`), 'utf8')).cases.length;
}

describe('多 Agent 黄金评测脚本（multi-agent-eval）', () => {
  test('--lane m 确定性评测全绿：G1/G2/G3 golden 用例全覆盖并写出报告', () => {
    const out = path.join(tempDir('ik-eval-out-'), 'm-report.json');
    const res = spawnSync(process.execPath, [SCRIPT, '--lane', 'm', '--out', out], {
      cwd: PLUGIN_ROOT, encoding: 'utf8', timeout: 60000,
    });
    assert.equal(res.status, 0, `lane m 应退出码 0：status=${res.status}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.ok(fs.existsSync(out), '应写出 --out 报告文件');
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(report.ok, true);
    assert.equal(report.lane, 'm');
    assert.equal(report.mode, 'scripted-deterministic');
    assert.equal(report.failed, 0);
    assert.equal(report.total, goldenCount('G1') + goldenCount('G2') + goldenCount('G3'));
    assert.equal(report.passed, report.total);
    for (const suite of ['G1', 'G2', 'G3']) {
      const s = report.suites.find((x) => x.suite === suite);
      assert.ok(s, `报告应含 ${suite}`);
      assert.equal(s.total, goldenCount(suite));
      assert.equal(s.passed, s.total);
      const cases = report.cases.filter((c) => c.suite === suite);
      assert.equal(cases.length, goldenCount(suite));
      assert.ok(cases.every((c) => c.passed === true), `${suite} 含未通过用例：${JSON.stringify(cases.filter((c) => !c.passed))}`);
    }
    assert.ok(report.cases.some((c) => c.id === 'G1-01' && c.detail.includes('prompt')));
    assert.ok(report.cases.some((c) => c.id === 'G3-05' && c.passed));
  });

  test('--lane h 未提供 DEEPSEEK_API_KEY 时明确 BLOCKED（退出码 2），不伪造通过', () => {
    const out = path.join(tempDir('ik-eval-h-'), 'h-report.json');
    const env = { ...process.env };
    delete env.DEEPSEEK_API_KEY;
    const res = spawnSync(process.execPath, [SCRIPT, '--lane', 'h', '--out', out], {
      cwd: PLUGIN_ROOT, encoding: 'utf8', timeout: 30000, env,
    });
    assert.equal(res.status, 2, `缺密钥应退出码 2：status=${res.status}\nstderr=${res.stderr}`);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(report.ok, false);
    assert.equal(report.lane, 'h');
    assert.equal(report.blocked, true);
    assert.ok(String(report.reason).includes('DEEPSEEK_API_KEY'));
  });

  test('golden 文件结构合规且包含三类套件与最小用例量', () => {
    for (const [name, min] of [['G1', 3], ['G2', 6], ['G3', 6]]) {
      const g = JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, `${name}.json`), 'utf8'));
      assert.equal(g.suite, name);
      assert.ok(g.title && g.title.length >= 4);
      assert.ok(Array.isArray(g.cases) && g.cases.length >= min, `${name} 至少 ${min} 条用例`);
      const ids = g.cases.map((c) => c.id);
      assert.equal(new Set(ids).size, ids.length, `${name} 用例 id 必须唯一`);
      assert.ok(g.cases.every((c) => typeof c.kind === 'string' && c.kind.length > 0));
    }
  });
});
