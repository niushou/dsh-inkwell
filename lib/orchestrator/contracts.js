/**
 * 契约校验。
 *
 * contracts/*.contract.yaml 每份一个角色，结构对齐 agent-contract.schema.yaml。
 * 校验失败要指名道姓——契约是派单前的最后一道静态检查。
 *
 * 注意：validateContract 是纯函数（不做文件系统存在性检查）；
 * must_read 本地文件与 external_skill_refs 外部技能安装探测由 resolveMustReadRefs 单独执行。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '../core/yaml-lite.js';
import { normalizeRelPath, ROLE_WRITE_SCOPE, ROLE_FS_WRITE_SCOPE, ROLE_TOOL_ALLOWLIST } from '../core/role-policy.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(HERE, '..', '..');
export const CONTRACTS_DIR = path.resolve(PLUGIN_DIR, 'contracts');

/** 按角色契约汇总允许 raw 只读参考的外部技能白名单（主编取并集）。 */
export function roleSkillAllowlist() {
  const out = { 'inkwell-chief': [] };
  const all = new Set();
  for (const file of listContractFiles()) {
    const contract = readContract(file);
    const preset = contract.preset || ROLE_PRESETS[contract.name];
    if (!preset) continue;
    const skills = new Set();
    for (const item of [...(Array.isArray(contract.must_read) ? contract.must_read : []),
      ...(Array.isArray(contract.external_skill_refs) ? contract.external_skill_refs : [])]) {
      if (item && item.skill) {
        const name = String(item.skill).trim();
        if (name) { skills.add(name); all.add(name); }
      }
    }
    out[preset] = [...skills];
  }
  out['inkwell-chief'] = [...all];
  return out;
}

export const REQUIRED_FIELDS = Object.freeze([
  'name', 'role', 'preset', 'triggers', 'reads_allowed', 'writes_allowed',
  'model', 'maxDepth', 'must_read', 'input_contract', 'output_contract', 'on_fail',
]);

export const ROLE_PRESETS = Object.freeze({
  architect: 'inkwell-architect',
  characterizer: 'inkwell-characterizer',
  scout: 'inkwell-scout',
  writer: 'inkwell-writer',
  continuity: 'inkwell-continuity',
  lint: 'inkwell-lint',
  keeper: 'inkwell-keeper',
});

/** 把契约 writes_allowed 条目（如 `设定/**（仅新建）`）归一化为目录前缀；非法返回 null。 */
export function normalizeWritePrefix(item) {
  let s = String(item || '').trim().replace(/\\/g, '/');
  s = s.replace(/[（(][^（）()]*[）)]\s*$/, '').trim();
  for (;;) {
    const before = s;
    s = s.replace(/\/\*\*$/, '').replace(/\/\*$/, '').replace(/\*\*$/, '').replace(/\*$/, '').replace(/\/+$/, '').trim();
    if (s === before) break;
  }
  return normalizeRelPath(s);
}

function scopeCovers(scopePrefixes, prefix) {
  if (!prefix) return false;
  return scopePrefixes.some((p) => prefix === p || prefix.startsWith(`${p}/`));
}

/**
 * 校验一份契约对象（纯函数，不查文件系统）。
 * @returns {string[]} 错误列表
 */
export function validateContract(contract, expectedRole = null) {
  const errors = [];
  if (!contract || typeof contract !== 'object') return ['契约为空或不是对象'];
  for (const field of REQUIRED_FIELDS) {
    if (contract[field] === undefined) errors.push(`缺少字段：${field}`);
  }
  if (contract.name && !/^[a-z][a-z0-9-]{0,31}$/.test(String(contract.name))) {
    errors.push(`name 必须是 ≤32 位小写字母/数字/连字符：${contract.name}`);
  }
  if (expectedRole && contract.name && contract.name !== expectedRole) {
    errors.push(`name 应为 ${expectedRole}，实际为 ${contract.name}`);
  }
  if (expectedRole && contract.preset !== ROLE_PRESETS[expectedRole]) {
    errors.push(`preset 应为 ${ROLE_PRESETS[expectedRole]}，实际为 ${contract.preset || '(缺失)'}`);
  }
  if (contract.maxDepth !== undefined && Number(contract.maxDepth) > 1) {
    errors.push(`maxDepth 不得超过 1（角色不得再委派），实际为 ${contract.maxDepth}`);
  }
  const presetId = (expectedRole && ROLE_PRESETS[expectedRole])
    || (contract.name && ROLE_PRESETS[contract.name])
    || (contract.preset && Object.values(ROLE_PRESETS).includes(contract.preset) ? contract.preset : null);

  if (Array.isArray(contract.writes_allowed)) {
    for (const item of contract.writes_allowed) {
      const s = String(item);
      if (/^(正文|账本|追踪)\//.test(s) && contract.name !== 'keeper') {
        errors.push(`角色 ${contract.name} 不得写 ${s}`);
      }
      const prefix = normalizeWritePrefix(s);
      if (!prefix) {
        errors.push(`角色 ${contract.name || expectedRole || ''} writes_allowed 含非法路径前缀：${s}`);
        continue;
      }
      if (presetId && ROLE_WRITE_SCOPE[presetId] && !scopeCovers(ROLE_WRITE_SCOPE[presetId], prefix)) {
        errors.push(`角色 ${contract.name || presetId} 不得写 ${s}（不在 ${presetId} 逻辑写集前缀内，或应经受控工具写入）`);
      }
    }
  }
  if (contract.fs_writes_allowed !== undefined) {
    if (!Array.isArray(contract.fs_writes_allowed)) {
      errors.push('fs_writes_allowed 必须是数组');
    } else {
      for (const item of contract.fs_writes_allowed) {
        const prefix = normalizeWritePrefix(item);
        if (!prefix) {
          errors.push(`角色 ${contract.name || presetId || ''} fs_writes_allowed 含非法路径前缀：${String(item)}`);
          continue;
        }
        if (presetId && ROLE_FS_WRITE_SCOPE[presetId] && !scopeCovers(ROLE_FS_WRITE_SCOPE[presetId], prefix)) {
          errors.push(`角色 ${contract.name || presetId} fs_writes_allowed 超出 raw fs 可写范围：${String(item)}（应在 ${presetId} fs_writes_allowed 内）`);
        }
      }
    }
  }
  if (contract.tools_allowed !== undefined) {
    if (!Array.isArray(contract.tools_allowed)) {
      errors.push('tools_allowed 必须是数组');
    } else if (presetId && ROLE_TOOL_ALLOWLIST[presetId]) {
      for (const t of contract.tools_allowed) {
        if (!ROLE_TOOL_ALLOWLIST[presetId].includes(t)) {
          errors.push(`角色 ${contract.name || presetId} tools_allowed 含未授权模型工具：${String(t)}（不在 ${presetId} 工具白名单内）`);
        }
      }
    }
  }
  if (contract.output_contract && Array.isArray(contract.output_contract.forbid)) {
    if (contract.name === 'writer' && !contract.output_contract.forbid.includes('写账本')) {
      errors.push('写手的 output_contract.forbid 必须包含「写账本」');
    }
  }
  if (contract.output_contract && Array.isArray(contract.output_contract.required_sections)) {
    if (contract.output_contract.required_sections.some((s) => String(s).trim() === '本次使用的 skill 章节')) {
      errors.push('required_sections 不得诱导编造「本次使用的 skill 章节」：须要求只列实际读取成功的章节（未读取写「未读取」）');
    }
  }
  return errors;
}

/** 读并解析一份契约文件。 */
export function readContract(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return parseYaml(raw);
}

/** 按短角色名读取契约（不存在返回 null）。 */
export function loadContractForRole(role) {
  const key = String(role || '').trim();
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(key)) return null;
  const file = path.join(CONTRACTS_DIR, `${key}.contract.yaml`);
  if (!fs.existsSync(file)) return null;
  return readContract(file);
}

/** 列出全部契约文件。 */
export function listContractFiles() {
  if (!fs.existsSync(CONTRACTS_DIR)) return [];
  return fs.readdirSync(CONTRACTS_DIR)
    .filter((name) => name.endsWith('.contract.yaml'))
    .map((name) => path.join(CONTRACTS_DIR, name))
    .sort();
}

/** 校验全部契约。 */
export function validateAllContracts() {
  const results = [];
  for (const file of listContractFiles()) {
    const role = path.basename(file).replace('.contract.yaml', '');
    let errors = [];
    let contract = null;
    try {
      contract = readContract(file);
    } catch (err) {
      errors = [`解析失败：${err.message}`];
    }
    if (contract) errors = validateContract(contract, role);
    results.push({ role, file, ok: errors.length === 0, errors });
  }
  return results;
}

export const GENRE_STYLES_REL = 'references/agent-references/genre-styles';
/** 全书相对路径统一 POSIX 风格，避免 Windows 反斜杠与双前缀。 */
export const GENRE_STYLE_BASE = 'story-setup/references/agent-references/genre-styles';
const DEFAULT_GENRE = '通用长篇.md';
const GENRE_NAME_RE = /^[A-Za-z0-9\u4e00-\u9fff_-]+$/;

export function defaultSkillsRoots() {
  const home = process.env.DSH_AGENTS_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.agents');
  return [path.join(home, 'skills'), path.join(home, 'skills-sources', 'story-skills-main', 'skills')];
}

/** 列出本机已安装的流派样式名（不含 .md，排序去重；供配置页/开书表单下拉）。 */
export function listGenreStyles(skillsRoots = null) {
  const roots = Array.isArray(skillsRoots) && skillsRoots.length > 0 ? skillsRoots : defaultSkillsRoots();
  const names = new Set();
  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(root, 'story-setup', GENRE_STYLES_REL), { withFileTypes: true });
    } catch { continue; }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.md')) continue;
      const name = e.name.slice(0, -3);
      if (GENRE_NAME_RE.test(name)) names.add(name);
    }
  }
  return [...names].sort();
}

/** 取题材样式相对路径的文件名（兼容 / 与 \）。 */
export function genreStyleBasename(genreRel) {
  const s = String(genreRel || '').replace(/\\/g, '/');
  const base = s.split('/').filter(Boolean).pop() || DEFAULT_GENRE;
  const name = base.endsWith('.md') ? base.slice(0, -3) : base;
  return `${name}.md`;
}

/**
 * 解析题材样式：显式配置 genreStyle → story.md 的 sub-genre / genre → 通用长篇。
 * 返回值统一为 POSIX 全书相对路径；显式指定未知流派时回退通用长篇并标 fallback:true / reason:'unknown-genre'。
 */
export function resolveGenreStyleInfo(projectRoot, explicitGenre = null, options = {}) {
  const roots = Array.isArray(options.skillsRoots) && options.skillsRoots.length > 0 ? options.skillsRoots : defaultSkillsRoots();
  const known = new Set(listGenreStyles(roots));
  const explicitRaw = explicitGenre !== null && explicitGenre !== undefined ? String(explicitGenre).trim() : '';
  let wanted = '';
  let source = 'default';
  if (explicitRaw) {
    wanted = explicitRaw.replace(/\.md$/i, '');
    source = 'explicit';
  } else if (projectRoot) {
    try {
      const raw = fs.readFileSync(path.join(path.resolve(projectRoot), 'story.md'), 'utf8');
      const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(raw);
      if (m) {
        const sub = /^sub-genre:\s*(.+)$/m.exec(m[1]);
        const gen = /^genre:\s*(.+)$/m.exec(m[1]);
        const text = String((sub && sub[1]) || (gen && gen[1]) || '').trim().replace(/^["']|["']$/g, '');
        if (text && !/^(fiction|general|unspecified)$/i.test(text)) {
          wanted = text.replace(/\.md$/i, '');
          source = 'story.md';
        }
      }
    } catch { /* story.md 缺失时回退通用长篇 */ }
  }
  if (wanted && GENRE_NAME_RE.test(wanted) && known.has(wanted)) {
    return { rel: `${GENRE_STYLE_BASE}/${wanted}.md`, file: `${wanted}.md`, requested: wanted, source, fallback: false, reason: null };
  }
  const fallback = Boolean(wanted);
  return {
    rel: `${GENRE_STYLE_BASE}/${DEFAULT_GENRE}`,
    file: DEFAULT_GENRE,
    requested: wanted || null,
    source,
    fallback,
    reason: fallback ? 'unknown-genre' : null,
  };
}

export function resolveGenreStyle(projectRoot, explicitGenre = null, options = {}) {
  return resolveGenreStyleInfo(projectRoot, explicitGenre, options).rel;
}

function probeSkillInstalled(skill, file, skillsRoots) {
  if (typeof file === 'string' && /[<>]/.test(file)) return false;
  for (const root of skillsRoots) {
    const skillDir = path.join(root, skill);
    if (!fs.existsSync(skillDir)) continue;
    if (!file) return true;
    const target = path.join(skillDir, file);
    if (!fs.existsSync(target)) continue;
    if (fs.existsSync(path.join(skillDir, 'SKILL.md'))) return true;
  }
  return false;
}

/** 标题前缀容忍匹配：精确相等，或以 section 开头且后随空白/冒号/括号分隔（兼容标题补充副标题）。 */
function headingMatchesSection(heading, section) {
  const h = String(heading || '').trim();
  const s = String(section || '').trim();
  if (!s) return true;
  if (h === s) return true;
  if (!h.startsWith(s)) return false;
  return /[\s：:（(]/.test(h.slice(s.length, s.length + 1));
}

function probeSkillSection(skill, section, skillsRoots) {
  if (!section) return true;
  for (const root of skillsRoots) {
    const skillMd = path.join(root, skill, 'SKILL.md');
    if (!fs.existsSync(skillMd)) continue;
    const text = fs.readFileSync(skillMd, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = /^#{1,4}\s+(.+?)\s*$/.exec(line);
      if (m && headingMatchesSection(m[1], section)) return true;
    }
  }
  return false;
}

/**
 * 解析 must_read（插件内/项目内本地文件）与 external_skill_refs（外部 skill 引用）的真实可用性。
 * 外部技能未安装或占位符未解析时明确标 installed:false，供任务包声明「禁止编造章节内容」。
 */
export function resolveMustReadRefs(contract, { projectRoot, pluginDir = PLUGIN_DIR, skillsRoots, genre } = {}) {
  const roots = Array.isArray(skillsRoots) && skillsRoots.length > 0 ? skillsRoots : defaultSkillsRoots();
  const genreInfo = resolveGenreStyleInfo(projectRoot, genre, { skillsRoots: roots });
  const genreFile = genreInfo.rel;
  const genreBasename = genreStyleBasename(genreFile);
  const local = [];
  const external = [];
  const seenExt = new Set();

  const resolveFile = (raw) => {
    if (!raw) return null;
    let file = String(raw);
    if (file.includes('<题材>')) file = file.replace(/<题材>(?:\.md)?/g, genreBasename);
    return /[<>]/.test(file) ? null : file;
  };

  const addExternal = (entry) => {
    if (!entry || typeof entry !== 'object' || !entry.skill) return;
    const skill = String(entry.skill).trim();
    if (!skill) return;
    const file = resolveFile(entry.file);
    const section = entry.section ? String(entry.section) : null;
    const key = `${skill}\0${file || ''}\0${section || ''}`;
    if (seenExt.has(key)) return;
    seenExt.add(key);
    const skillInstalled = probeSkillInstalled(skill, file, roots);
    const sectionInstalled = skillInstalled ? probeSkillSection(skill, section, roots) : false;
    const installed = skillInstalled && sectionInstalled;
    let reason = null;
    if (!installed) {
      const skillDirExists = roots.some((root) => fs.existsSync(path.join(root, skill)));
      if (!skillDirExists) reason = 'missing-skill';
      else if (file && !skillInstalled) reason = 'missing-file';
      else if (section && !sectionInstalled) reason = 'missing-section';
      else reason = 'missing-skill';
    }
    external.push({
      skill, file, section, genreStyle: genreFile, installed, reason,
    });
  };

  if (contract && Array.isArray(contract.must_read)) {
    for (const item of contract.must_read) {
      if (!item || typeof item !== 'object') continue;
      if (item.skill) {
        addExternal(item);
      } else if (item.file) {
        const rel = String(item.file);
        const candidates = path.isAbsolute(rel)
          ? [rel]
          : [path.resolve(pluginDir, rel), ...(projectRoot ? [path.resolve(projectRoot, rel)] : [])];
        const hit = candidates.find((p) => fs.existsSync(p)) || candidates[0];
        local.push({ file: rel, absPath: hit, exists: fs.existsSync(hit) });
      }
    }
  }
  if (contract && Array.isArray(contract.external_skill_refs)) {
    for (const item of contract.external_skill_refs) addExternal(item);
  }
  return {
    local,
    external,
    genreStyle: genreFile,
    genreRequested: genreInfo.requested,
    genreFallback: genreInfo.fallback,
    genreReason: genreInfo.reason,
  };
}

/** 生成派单提示词前部的契约输入要求块。 */
export function buildContractDispatchBlock(contract, opts = {}) {
  const presetId = contract.preset || ROLE_PRESETS[contract.name] || '';
  const fsScope = ROLE_FS_WRITE_SCOPE[presetId] || [];
  const logicScope = ROLE_WRITE_SCOPE[presetId] || [];
  const out = contract.output_contract || {};
  const { local, external, genreStyle, genreFallback } = resolveMustReadRefs(contract, opts);

  const lines = ['【角色契约与输入要求（派单器自动附加，优先遵守）】'];
  if (contract.input_contract !== undefined) {
    lines.push(`输入契约：${Array.isArray(contract.input_contract) ? contract.input_contract.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('；') : JSON.stringify(contract.input_contract)}`);
  }
  if (Array.isArray(out.files) && out.files.length > 0) lines.push(`预期产出位置：${out.files.join('、')}`);
  if (out.summary_max_chars) lines.push(`交付摘要上限：${out.summary_max_chars} 字`);
  if (Array.isArray(out.required_sections) && out.required_sections.length > 0) lines.push(`摘要必含要点：${out.required_sections.join('、')}`);
  if (Array.isArray(out.forbid) && out.forbid.length > 0) lines.push(`严禁事项：${out.forbid.join('、')}`);
  lines.push(`逻辑职责写集：${logicScope.join('、') || '（只读）'}；raw fs 可写目录（fs_writes_allowed）：${fsScope.join('、') || '（无）'}。`);
  lines.push('真相源目录（chapters/正文/大纲/设定/characters/账本/追踪/墨井/memory/墨井/ledger 与 acks.json）禁止用 write/edit/shell 直写，只能经对应受控墨井工具提交。');

  if (local.length > 0) {
    const present = local.filter((x) => x.exists);
    const missing = local.filter((x) => !x.exists);
    if (present.length > 0) lines.push(`本地必读文件（已核实存在）：${present.map((x) => x.absPath).join('、')}`);
    if (missing.length > 0) lines.push(`本地必读文件缺失（不要假装已读）：${missing.map((x) => x.file).join('、')}`);
  }
  if (external.length > 0) {
    const installed = external.filter((x) => x.installed);
    const missing = external.filter((x) => !x.installed);
    if (installed.length > 0) {
      lines.push(`可调用外部技能引用（本机已安装，可用 skill 工具按需查阅，未读章节不得声称已读）：${installed.map((x) => `${x.skill}${x.file ? `/${x.file}` : ''}${x.section ? `#${x.section}` : ''}`).join('；')}`);
    }
    if (missing.length > 0) {
      lines.push(`以下外部技能引用当前环境未安装，仅作背景知识方向说明，严禁编造其章节标题、条款或声称已阅读：${missing.map((x) => `${x.skill}${x.file ? `/${x.file}` : ''}${x.section ? `#${x.section}` : ''}`).join('；')}`);
    }
    if (genreStyle) {
      lines.push(`题材样式包：${genreStyle}${genreFallback ? '（指定题材未找到，已回退通用长篇）' : ''}`);
    }
    lines.push('路径映射（外部技能约定 → 墨井目录）：文风指纹=style-sheet.md；正文生效稿=chapters/；账本与追踪镜像=墨井/ledger/（追踪/ 仅为派生镜像）；不要运行 tracking_commit.js，不要反向写入派生镜像。');
  }
  return lines.join('\n');
}
