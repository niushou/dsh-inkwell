import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from '../harness.mjs';

const PLUGIN_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const FIXTURE_DIR = path.join(PLUGIN_ROOT, 'test', 'fixtures', 'literary');

async function importNew(rel) {
  try {
    return await import(new URL(`../../${rel}`, import.meta.url).href);
  } catch (err) {
    throw new Error(`无法加载 ${rel}：${err && err.message ? err.message : String(err)}`);
  }
}

function formatSampleFailures(rows) {
  return rows
    .filter((r) => !r.pass)
    .slice(0, 5)
    .map((r) => `${r.id}: ${(r.mismatches || []).join('；')}`)
    .join(' | ');
}

describe('W6 文学评测（离线合成 fixture）', () => {
  test('W6 文学评测 dev 集按 templateFamily 60% 切分且机械指标全达标', async () => {
    const mod = await importNew('scripts/run-literary-eval.mjs');
    const dev = await mod.runLiteraryEval({ mode: 'dev' });

    assert.equal(dev.mode, 'dev');
    assert.equal(dev.familySplit.groupingKey, 'templateFamily');
    assert.deepEqual(dev.familySplit.overlap, []);
    assert.equal(dev.familySplit.leakageFree, true);
    assert.equal(dev.familySplit.devSampleCount, 36);
    assert.equal(dev.familySplit.heldOutSampleCount, 24);
    assert.equal(dev.familySplit.devRatio, 0.6);
    assert.equal(dev.familySplit.heldOutRatio, 0.4);

    assert.equal(dev.sampleCount, 36);
    assert.equal(dev.passCounts.passed, 36);
    assert.equal(dev.passCounts.failed, 0, formatSampleFailures(dev.sampleResults));
    assert.ok(dev.sampleResults.every((r) => r.pass), formatSampleFailures(dev.sampleResults));

    assert.deepEqual(
      {
        tp: dev.confusionMatrix.tp,
        fn: dev.confusionMatrix.fn,
        fp: dev.confusionMatrix.fp,
        tn: dev.confusionMatrix.tn,
        totalClassified: dev.confusionMatrix.totalClassified,
      },
      { tp: 18, fn: 0, fp: 0, tn: 15, totalClassified: 33 },
    );
    assert.equal(dev.positiveFalseBlockRate, 0);
    assert.equal(dev.positiveFalseBlockDetail.numerator, 0);
    assert.equal(dev.positiveFalseBlockDetail.denominator, 15);
    assert.equal(dev.negativeDetectionRate, 1);
    for (const id of ['N1', 'N2', 'N3', 'N4', 'N5', 'N6']) {
      assert.equal(dev.perFamilyDetection[id].rate, 1, `${id} 检出率必须为 1`);
      assert.equal(dev.perFamilyDetection[id].allStrictAssertionsPass, true, `${id} 严格断言必须全过`);
    }
    assert.equal(dev.groundingAccuracy.overall, 1);
    assert.equal(dev.groundingAccuracy.correctCases, dev.groundingAccuracy.totalCases);
    assert.equal(dev.weakProtocolDemonstration.allPass, true);
    assert.equal(dev.weakProtocolDemonstration.includedInConfusionMatrix, false);

    assert.equal(dev.parameterPolicy.maxStageJump, 4);
    assert.equal(dev.parameterPolicy.strict, true);
    assert.equal(dev.parameterPolicy.heroJourneyRequired, true);
    assert.match(dev.parameterPolicySha256, /^[0-9a-f]{64}$/);

    assert.equal(dev.unverifiedLiteraryMetrics.length, 3);
    for (const item of dev.unverifiedLiteraryMetrics) {
      assert.equal(item.status, 'UNVERIFIED');
    }
  });

  test('W6 文学评测 held-out 集参数冻结单次终评达标', async () => {
    // 单次终评：本测试只调用一次 held-out，不因结果重跑、不改 fixture、不按 held-out 调参。
    // 透明披露：held-out 的 strictPositiveViolationCount（非阻断 review_required 计数）允许 >=0；
    // 实测 P2-04 触发 vendor INK-OH-not-is-comparison（review_required，非阻断），按冻结纪律如实保留而非过拟合修样本。
    const mod = await importNew('scripts/run-literary-eval.mjs');
    const held = await mod.runLiteraryEval({ mode: 'held-out' });

    assert.equal(held.mode, 'held-out');
    assert.equal(held.sampleCount, 24);
    assert.equal(held.passCounts.passed, 24);
    assert.equal(held.passCounts.failed, 0, formatSampleFailures(held.sampleResults));
    assert.ok(held.sampleResults.every((r) => r.pass), formatSampleFailures(held.sampleResults));

    assert.deepEqual(
      {
        tp: held.confusionMatrix.tp,
        fn: held.confusionMatrix.fn,
        fp: held.confusionMatrix.fp,
        tn: held.confusionMatrix.tn,
        totalClassified: held.confusionMatrix.totalClassified,
      },
      { tp: 12, fn: 0, fp: 0, tn: 10, totalClassified: 22 },
    );
    assert.equal(held.positiveFalseBlockRate, 0);
    assert.equal(held.positiveFalseBlockDetail.numerator, 0);
    assert.equal(held.positiveFalseBlockDetail.denominator, 10);
    assert.equal(held.negativeDetectionRate, 1);
    assert.equal(held.groundingAccuracy.overall, 1);
    assert.equal(held.groundingAccuracy.correctCases, held.groundingAccuracy.totalCases);
    assert.equal(held.weakProtocolDemonstration.allPass, true);

    assert.equal(held.parameterPolicy.maxStageJump, 4);
    assert.equal(held.parameterPolicy.strict, true);
    assert.equal(held.parameterPolicy.heroJourneyRequired, true);
    assert.equal(held.parameterPolicy.outlineContractStrict, true);
    assert.equal(
      held.parameterPolicySha256,
      '0ac456d450892b51032cc46393bc8a2c6478bdb08d9f5fdf07d166008d473da4',
      'held-out 参数策略哈希必须与冻结值一致',
    );

    assert.equal(typeof held.positiveFalseBlockDetail.strictPositiveViolationCount, 'number');
    assert.ok(held.positiveFalseBlockDetail.strictPositiveViolationCount >= 0);
  });

  test('W6 文学评测 fixture SHA256 稳定可复算且不含真实书稿路径', async () => {
    const mod = await importNew('scripts/run-literary-eval.mjs');
    const first = mod.computeFixturesSha256();
    const second = mod.computeFixturesSha256();
    assert.match(first, /^[0-9a-f]{64}$/);
    assert.equal(first, second);

    const files = mod.listFixtureFiles();
    assert.equal(files.length, 15);
    assert.ok(files.some((f) => f.path === 'catalog.json'));
    assert.ok(files.some((f) => f.path === 'story.md'));

    const payload = files.map((f) => `${f.path}\0${f.sha256}\n`).join('');
    const recomputed = crypto.createHash('sha256').update(Buffer.from(payload, 'utf8')).digest('hex');
    assert.equal(recomputed, first);
    for (const f of files) {
      const abs = path.join(FIXTURE_DIR, f.path);
      const actualFileHash = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      assert.equal(actualFileHash, f.sha256, `${f.path} 文件哈希必须一致`);
    }

    const forbiddenTokens = ['分章源稿', 'V3_终审打磨', '写作过程记录', '创作圣经', '.dsh'];
    for (const f of files) {
      const text = fs.readFileSync(path.join(FIXTURE_DIR, f.path), 'utf8');
      for (const token of forbiddenTokens) {
        assert.ok(!text.includes(token), `${f.path} 不得包含禁读路径标记 ${token}`);
      }
    }
  });

  test('W6 文学评测 P3 多轨 track 隔离与不填 track 旧单轨回退行为分离', async () => {
    const { parseYaml, joinFrontMatter } = await importNew('lib/core/yaml-lite.js');
    const { checkStructureGate } = await importNew('lib/gates/structure-gate.js');

    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'inkwell-lit-p3-track-')));
    try {
      fs.writeFileSync(path.join(root, 'story.md'), '# 合成多轨测试\n', 'utf8');
      const outlineDir = path.join(root, '大纲');
      fs.mkdirSync(outlineDir, { recursive: true });

      const writeOutline = (ch, stage, track) => {
        const fm = {
          title: `第${ch}章合成细纲`,
          chapter: ch,
          target_words: 500,
          story_time: `合成第${ch}日`,
          required_scenes: [],
          hero_journey: {
            stage,
            function: `第${ch}章阶段功能：推进各自视角因果链`,
            turn: `第${ch}章关键转折：不可逆选择落地`,
          },
        };
        if (track !== undefined && track !== null) fm.hero_journey.track = track;
        const body = [
          '### 这章怎么走',
          '- 起因：合成起因',
          '- 发展：合成发展',
          '- 转折：合成转折',
          '- 高潮：合成高潮',
          '- 结尾：合成结尾',
          '',
          '### 情节安排',
          '1. 合成起因；2. 合成转折；3. 合成结尾。',
          '',
          '### 人物关系和出场顺序',
          '甲 → 乙（合成人物）。',
          '',
          '### 情节细化',
          '| # | 情节点 | 作用 |',
          '| --- | --- | --- |',
          '| 1 | 推进（行动） | 转折 |',
          '',
        ].join('\n');
        const p = path.join(outlineDir, `细纲_第${String(ch).padStart(3, '0')}章.md`);
        fs.writeFileSync(p, joinFrontMatter(fm, body), 'utf8');
        return p;
      };

      writeOutline(5, 'reward', 'main');
      writeOutline(6, 'meeting_the_mentor', 'pov-ahe');
      const targetPath = writeOutline(8, 'crossing_the_first_threshold', 'pov-ahe');

      const withTrack = checkStructureGate({ projectRoot: root, chapter: 8, required: true });
      assert.equal(withTrack.declared, true);
      assert.equal(withTrack.hero.declared, true);
      assert.equal(withTrack.previous.prevOrder, 4, '同轨 pov-ahe 前序应为第 6 章 order 4');
      assert.ok(
        !withTrack.findings.some((f) => f.ruleId === 'INK-HERO-004'),
        `带 track 时不应报 INK-HERO-004：${JSON.stringify(withTrack.findings)}`,
      );

      const raw = fs.readFileSync(targetPath, 'utf8');
      const fmNoTrack = parseYaml(raw.match(/^---\n([\s\S]*?)\n---/)[1]);
      delete fmNoTrack.hero_journey.track;
      const bodyNoTrack = raw.replace(/^---\n[\s\S]*?\n---\n?/, '');
      fs.writeFileSync(targetPath, joinFrontMatter(fmNoTrack, bodyNoTrack), 'utf8');

      const withoutTrack = checkStructureGate({ projectRoot: root, chapter: 8, required: true });
      const legacy004 = withoutTrack.findings.filter((f) => f.ruleId === 'INK-HERO-004');
      assert.ok(legacy004.length > 0, '不填 track 的旧单轨回退必须把 main 第 5 章（order 9）视为前序并报 INK-HERO-004');
      assert.equal(legacy004[0].gate, 'review_required');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('W6 文学评测未验证指标如实标 UNVERIFIED 且 mock 与 W1 边界声明完整', async () => {
    const mod = await importNew('scripts/run-literary-eval.mjs');
    const d = mod.getEvalDisclaimers();

    assert.equal(d.unverifiedLiteraryMetrics.length, 3);
    for (const item of d.unverifiedLiteraryMetrics) {
      assert.equal(item.status, 'UNVERIFIED');
      assert.equal(typeof item.reason, 'string');
      assert.ok(item.reason.length >= 10);
      assert.ok(Array.isArray(item.reproduceSteps));
      assert.ok(item.reproduceSteps.length >= 2);
    }

    assert.ok(d.disclaimer.includes('mock'), '边界声明必须说明 mock 审校回执性质');
    assert.ok(d.disclaimer.includes('不证明模型文学品味'), '边界声明必须明确不证明模型文学品味');
    assert.ok(d.disclaimer.includes('W1'), '边界声明必须解释 W1 弱场景演示边界');

    assert.ok(d.environmentalOfflineNote.includes('INK-GATE-COVERAGE'));
    assert.ok(d.environmentalOfflineNote.includes('stubbed-local-pass'));
  });

  test('W6 文学归属参考文档标明特鲁比非麦基与三套结构体系来源', () => {
    const text = fs.readFileSync(path.join(PLUGIN_ROOT, 'references', 'hero-journey.md'), 'utf8');
    for (const needle of [
      '特鲁比',
      '《故事》',
      '《对白》',
      '《人物》',
      '千面英雄',
      '作家之旅',
      '不是麦基著作',
      '菲尔德银幕三幕范式',
      '5-4-3',
      '5-6-6',
      '灵活地图',
    ]) {
      assert.ok(text.includes(needle), `references/hero-journey.md 应包含「${needle}」`);
    }
  });
});
