/**
 * 开书初始化（CLI `inkwell init` 与宿主 `/inkwell-init` 命令共用）。
 * 幂等：已存在的墨井 config.json 不覆盖，只补缺失目录与骨架文件。
 * story CLI 失败时如实返回 ok:false，绝不伪装成开书成功。
 */
import fs from 'node:fs';
import path from 'node:path';
import { inkwellPaths } from './paths.js';
import { INIT_PROFILE, PROFILE_LABELS, profileSwitches } from './config.js';
import { StoryCli } from '../story-cli/api.js';
import { isStoryProject } from '../ledger/story-project.js';
import { toErrorPayload } from './errors.js';
import { writeFileAtomic } from './fs-atomic.js';
import { sha256Hex } from './ack-store.js';
import { joinFrontMatter, parseYaml, splitFrontMatter } from './yaml-lite.js';
import { listGenreStyles } from '../orchestrator/contracts.js';

const ASCII_ID_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;

/** story CLI 的 story id 必须是 ASCII；中文书名生成可编辑的确定性 slug。 */
export function asciiStorySlug(title, target) {
  const raw = String(title || '').trim();
  if (ASCII_ID_RE.test(raw)) return raw;
  const base = String(path.basename(target) || '').match(/[A-Za-z0-9_-]+/g);
  if (base && base.length > 0 && ASCII_ID_RE.test(base[0])) return base[0];
  return `story-${sha256Hex(`${raw}|${path.resolve(target)}`).slice(0, 8)}`;
}

/** 中文作品名存于受保护运行区，story.md 的 title 保持 ASCII slug 以保证 story init --force 幂等。 */
function writeDisplayTitle(target, title) {
  const file = path.join(target, '.inkwell', 'display-title.txt');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, `${title}\n`, 'utf8');
}

export async function initProject({ projectRoot, dir, title = '未命名作品', subGenre = undefined, pluginConfig = {} } = {}) {
  const target = path.resolve(dir || projectRoot || process.cwd());
  const displayTitle = String(title || '').trim() || '未命名作品';
  let wantedSubGenre = typeof subGenre === 'string' ? subGenre.trim() : '';
  if (wantedSubGenre) {
    wantedSubGenre = wantedSubGenre.replace(/\.md$/i, '');
    const available = listGenreStyles();
    if (!available.includes(wantedSubGenre)) {
      const reason = `未知题材样式「${wantedSubGenre}」：可选 ${available.length > 0 ? available.join(' / ') : '（本机未安装 story-setup 流派包）'}`;
      return {
        ok: false, status: 'unknown_sub_genre', reason, dir: target, projectRoot: target,
        profile: INIT_PROFILE, subGenre: null, text: reason,
      };
    }
  }
  fs.mkdirSync(target, { recursive: true });

  const cliAutoDetect = pluginConfig && pluginConfig.cliAutoDetect === false ? false : true;
  const cli = cliAutoDetect ? await StoryCli.create({ projectRoot: target, force: true }) : { available: false, version: null };
  const slug = asciiStorySlug(displayTitle, target);
  let storyInit = null;
  if (cli.available) {
    try {
      storyInit = await cli.run('init', [slug, '--dir', target, '--force'], { allowFailure: true });
    } catch (err) {
      storyInit = { ok: false, error: toErrorPayload(err).message };
    }
  }

  const fail = (status, reason, extra = {}) => ({
    ok: false, status, reason, dir: target, projectRoot: target,
    profile: INIT_PROFILE, storyCliAvailable: cli.available, storyInit,
    text: reason, ...extra,
  });

  if (cli.available) {
    if (!storyInit || storyInit.ok === false) {
      const stderr = storyInit && storyInit.stderr ? String(storyInit.stderr).trim() : '';
      const detail = (storyInit && (storyInit.error || storyInit.reason)) || stderr || '未知原因';
      return fail('story_init_failed', `story 初始化失败：${detail}`, { storyInitError: detail });
    }
    if (!isStoryProject(target)) {
      return fail('story_project_missing', 'story init 未生成 story.md，项目骨架不完整，拒绝标记为开书成功');
    }
    if (slug !== displayTitle) writeDisplayTitle(target, displayTitle);
  }

  let appliedSubGenre = null;
  if (wantedSubGenre) {
    const storyFile = path.join(target, 'story.md');
    if (fs.existsSync(storyFile)) {
      try {
        const raw = fs.readFileSync(storyFile, 'utf8');
        const { frontMatter, body } = splitFrontMatter(raw);
        const fm = frontMatter === null ? {} : (parseYaml(frontMatter) || {});
        fm['sub-genre'] = wantedSubGenre;
        writeFileAtomic(storyFile, joinFrontMatter(fm, body), 'utf8');
        appliedSubGenre = wantedSubGenre;
      } catch { /* story.md 读写失败时不标记写入成功 */ }
    }
  }

  const paths = inkwellPaths(target);
  for (const d of [
    paths.inkwell, paths.audit, paths.memory, paths.ledger, paths.ledgerMirror,
    path.join(paths.ledgerMirror, 'deltas'), paths.staging, paths.work,
    paths.candidates, paths.versions, paths.submitted,
    path.join(paths.work, 'locks'), path.join(paths.work, 'runs'), path.join(paths.work, 'recovery'),
    paths.story.outline, paths.story.settings,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const configFile = paths.config;
  let configCreated = false;
  if (!fs.existsSync(configFile)) {
    writeFileAtomic(configFile, `${JSON.stringify({
      strict: true,
      collaborationMode: 'co-write',
      taskPackBudgetTokens: 12000,
      ...profileSwitches(INIT_PROFILE),
    }, null, 2)}\n`);
    configCreated = true;
  }

  const lines = [
    `已开书：${target}`,
    `墨井目录：${paths.inkwell}`,
    `结构档：${PROFILE_LABELS[INIT_PROFILE]}（新书默认阶段卡必须声明；切档用 inkwell config --profile 或 --hero-required/--outline-contract）`,
    !cli.available
      ? '注意：未找到 story 命令行工具，墨井目录与配置已建好，但 story 项目骨架需安装 story-skills 后补齐。'
      : `story 项目：已初始化（story id：${slug}）`,
  ];
  if (wantedSubGenre) {
    lines.push(appliedSubGenre
      ? `题材样式：${appliedSubGenre}（已写入 story.md 的 sub-genre）`
      : `题材样式：${wantedSubGenre} 未能写入（story.md 尚未生成）`);
  }

  return {
    ok: true,
    status: 'ready',
    dir: target,
    projectRoot: target,
    title: displayTitle,
    storyId: cli.available ? slug : null,
    subGenre: appliedSubGenre,
    configFile,
    configCreated,
    profile: INIT_PROFILE,
    storyCliAvailable: cli.available,
    storyInit,
    lines,
    text: lines.join('\n'),
  };
}
