import fs from 'node:fs';
import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, tempDir } from '../helpers.mjs';
import { loadConfig } from '../../lib/core/config.js';
import {
  listContractFiles,
  readContract,
  resolveMustReadRefs,
  resolveGenreStyleInfo,
  resolveGenreStyle,
  listGenreStyles,
  buildContractDispatchBlock,
  GENRE_STYLE_BASE,
  GENRE_STYLES_REL,
} from '../../lib/orchestrator/contracts.js';

function touch(file, text = 'x\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

/** 构造一个「全量已安装」的假 skills 根，用于验证 7 契约引用解析、双前缀与题材包。 */
function makeSkillsRoot() {
  const root = tempDir('inkwell-skills-');
  const setup = path.join(root, 'story-setup');
  touch(path.join(setup, 'SKILL.md'), '# story-setup\n\n## 风格解析\n');
  for (const rel of [
    'references/agent-references/long-architect-rules.md',
    'references/agent-references/flow-outline.md',
    'references/agent-references/flow-drafting.md',
    'references/agent-references/long-writer-rules.md',
    'references/agent-references/banned-words.md',
    'references/agent-references/deslop-guide.md',
    'references/agent-references/long-consistency-rules.md',
    'references/agent-references/style-resolution.md',
    'references/templates/rules/story-consistency.md',
  ]) touch(path.join(setup, rel));
  for (const name of ['通用长篇', '悬疑', '科幻']) {
    touch(path.join(setup, GENRE_STYLES_REL, `${name}.md`), `# ${name}\n`);
  }
  touch(path.join(root, 'sw-story-structure', 'SKILL.md'), [
    '# sw-story-structure',
    '## 一、结构的层级（麦基）',
    '## 十、结构诊断清单',
    '## 十一、工作流程',
  ].join('\n'));
  touch(path.join(root, 'plot-structure', 'SKILL.md'));
  for (const rel of ['structure-models.md', 'outlining-ladder.md', 'snowflake.md', 'chapter-plan.md']) {
    touch(path.join(root, 'plot-structure', 'references', rel));
  }
  touch(path.join(root, 'story-deslop', 'SKILL.md'));
  return root;
}

function writeStoryGenre(root, subGenre) {
  const file = path.join(root, 'story.md');
  const raw = fs.readFileSync(file, 'utf8');
  const next = raw.replace(/^---\r?\n/, `---\nsub-genre: ${subGenre}\n`);
  fs.writeFileSync(file, next, 'utf8');
}

describe('契约引用与题材样式链路（contracts-genre）', () => {
  test('A-01 7 契约外部引用在完整 skills 根下全部已解析，scout 题材包无双前缀', () => {
    const skillsRoot = makeSkillsRoot();
    const root = makeProject('inkwell-genre-refs-');
    writeStoryGenre(root, '悬疑');
    const genreRel = `${GENRE_STYLE_BASE}/悬疑.md`;

    let externalTotal = 0;
    for (const file of listContractFiles()) {
      const contract = readContract(file);
      const refs = resolveMustReadRefs(contract, { projectRoot: root, skillsRoots: [skillsRoot] });
      assert.equal(refs.genreStyle, genreRel, `${path.basename(file)} 应解析到 story.md 的悬疑题材包`);
      for (const item of refs.external) {
        externalTotal += 1;
        assert.equal(item.installed, true, `${path.basename(file)} 外部引用应已安装：${item.skill}/${item.file || ''}#${item.section || ''}（${item.reason}）`);
        assert.equal(item.reason, null);
        if (item.file) {
          assert.ok(!item.file.includes('story-setup/story-setup/'), `不得出现双前缀：${item.file}`);
          assert.ok(!item.file.includes('<题材>'), `占位符必须已替换：${item.file}`);
        }
      }
    }
    assert.ok(externalTotal >= 15, `7 契约外部引用总数应完整，实际 ${externalTotal}`);

    const scout = readContract(listContractFiles().find((f) => f.endsWith('scout.contract.yaml')));
    const scoutRefs = resolveMustReadRefs(scout, { projectRoot: root, skillsRoots: [skillsRoot] });
    const hit = scoutRefs.external.find((x) => x.skill === 'story-setup');
    assert.ok(hit, 'scout 应保留 story-setup 题材包外部引用');
    assert.equal(hit.file, `references/agent-references/genre-styles/悬疑.md`);
    assert.equal(hit.installed, true);
    assert.ok(fs.existsSync(path.join(skillsRoot, 'story-setup', hit.file)), '解析出的相对路径必须在 skills 根中真实存在');
  });

  test('A-04 section 标题前缀容忍副标题，缺分隔符或缺失时如实标 missing-section', () => {
    const skillsRoot = tempDir('inkwell-skills-heading-');
    touch(path.join(skillsRoot, 'story-setup', 'SKILL.md'), [
      '# story-setup',
      '## 去味检查（含方言口语豁免）',
      '### 三、结构诊断清单：快查',
    ].join('\n'));
    const contract = {
      preset: 'inkwell-lint',
      name: 'lint',
      external_skill_refs: [
        { skill: 'story-setup', section: '去味检查' },
        { skill: 'story-setup', section: '三、结构诊断清单' },
        { skill: 'story-setup', section: '去味' },
        { skill: 'story-setup', section: '不存在的章节' },
      ],
    };
    const { external } = resolveMustReadRefs(contract, { projectRoot: makeProject(), skillsRoots: [skillsRoot] });
    assert.equal(external[0].installed, true, '标题后随全角括号应视为匹配');
    assert.equal(external[1].installed, true, '标题后随冒号应视为匹配');
    assert.equal(external[2].installed, false, '无分隔符的短前缀不得误匹配');
    assert.equal(external[2].reason, 'missing-section');
    assert.equal(external[3].installed, false);
    assert.equal(external[3].reason, 'missing-section');
  });

  test('A-02/D10 题材解析优先级：显式配置 > story.md sub-genre > 通用长篇，未知流派显式回退', () => {
    const skillsRoot = makeSkillsRoot();
    const root = makeProject('inkwell-genre-priority-');
    assert.deepEqual(listGenreStyles([skillsRoot]), ['悬疑', '科幻', '通用长篇'].sort());
    assert.equal(resolveGenreStyleInfo(root, null, { skillsRoots: [skillsRoot] }).file, '通用长篇.md', '无 sub-genre 时回退通用长篇');

    writeStoryGenre(root, '悬疑');
    const fromStory = resolveGenreStyleInfo(root, null, { skillsRoots: [skillsRoot] });
    assert.equal(fromStory.file, '悬疑.md');
    assert.equal(fromStory.source, 'story.md');
    assert.equal(fromStory.fallback, false);

    const explicit = resolveGenreStyleInfo(root, '科幻', { skillsRoots: [skillsRoot] });
    assert.equal(explicit.file, '科幻.md');
    assert.equal(explicit.source, 'explicit');
    assert.equal(explicit.rel, `${GENRE_STYLE_BASE}/科幻.md`);
    assert.equal(resolveGenreStyle(root, '科幻', { skillsRoots: [skillsRoot] }), explicit.rel);

    const unknown = resolveGenreStyleInfo(root, '赛博朋克', { skillsRoots: [skillsRoot] });
    assert.equal(unknown.file, '通用长篇.md');
    assert.equal(unknown.fallback, true);
    assert.equal(unknown.reason, 'unknown-genre');
    assert.equal(unknown.requested, '赛博朋克');

    const refs = resolveMustReadRefs(readContract(listContractFiles().find((f) => f.endsWith('writer.contract.yaml'))), {
      projectRoot: root, skillsRoots: [skillsRoot], genre: '未知流派',
    });
    assert.equal(refs.genreFallback, true);
    assert.equal(refs.genreReason, 'unknown-genre');
    assert.equal(refs.genreStyle, `${GENRE_STYLE_BASE}/通用长篇.md`);
  });

  test('D13 派单契约块包含题材样式包与外部→墨井路径映射文案', () => {
    const skillsRoot = makeSkillsRoot();
    const root = makeProject('inkwell-genre-block-');
    writeStoryGenre(root, '悬疑');
    const writer = readContract(listContractFiles().find((f) => f.endsWith('writer.contract.yaml')));
    const block = buildContractDispatchBlock(writer, { projectRoot: root, skillsRoots: [skillsRoot] });
    assert.ok(block.includes('【角色契约与输入要求（派单器自动附加，优先遵守）】'));
    assert.ok(block.includes('题材样式包：'), `应声明题材样式包：${block.slice(0, 400)}`);
    assert.ok(block.includes('悬疑.md'));
    assert.ok(block.includes('路径映射（外部技能约定 → 墨井目录）'), '应包含路径映射段');
    assert.ok(block.includes('文风指纹=style-sheet.md'));
    assert.ok(block.includes('正文生效稿=chapters/'));
    assert.ok(block.includes('账本与追踪镜像=墨井/ledger/'));
    assert.ok(block.includes('不要运行 tracking_commit.js'));
  });

  test('A-08 genreStyle 配置合法值保留，非法字符/超长值归一为空串', () => {
    const root = makeProject('inkwell-genre-config-');
    const ok = loadConfig(root, { genreStyle: '悬疑' });
    assert.equal(ok.genreStyle, '悬疑');
    for (const bad of ['../越权', 'a/b', 'a\\b', 'a:b', 'a*b', 'x'.repeat(65), '   ']) {
      const cfg = loadConfig(root, { genreStyle: bad });
      assert.equal(cfg.genreStyle, '', `非法 genreStyle 必须归一为自动模式：${bad}`);
    }
    const defaults = loadConfig(root, {});
    assert.equal(defaults.genreStyle, '');
    assert.equal(defaults.maxRevisionRounds, 3);
    assert.equal(defaults.maxDelegationsPerChapter, 8);
    assert.equal(defaults.maxRunMinutes, 15);
    assert.equal(defaults.maxDelegationPromptBytes, 24000);
  });
});
