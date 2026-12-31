#!/usr/bin/env node
/**
 * 角色单一事实源同步器。
 *
 * 事实源：lib/core/role-policy.js（ROLE_FS_WRITE_SCOPE / ROLE_WRITE_SCOPE / ROLE_READ_SCOPE / ROLE_TOOL_ALLOWLIST / ROLE_DUTIES）。
 * 派生目标：
 *   1. presets/presets.yml（整文件生成，纯 YAML 无 # 注释行，兼容 yaml-lite 与宿主 YAML 解析器；不硬编码 agentOptions）
 *   2. contracts/<role>.contract.yaml（writes_allowed=逻辑写集、fs_writes_allowed=raw fs 写集、tools_allowed=墨井工具白名单、参考章节申报纪律）
 *   3. roles/*.prompt.md 的成对标记区块（<!-- BEGIN ROLE_POLICY_SYNC --> … <!-- END ROLE_POLICY_SYNC -->）及冲突表述校正
 *   4. cordis.patch.yml 各 preset persona prefix: | 块标量内的成对标记区块（【角色权限矩阵·自动生成开始/结束】）
 *
 * 用法：
 *   node scripts/sync-role-policy.mjs            # 等价 --check：不一致时逐文件打印并以 exit 1 退出
 *   node scripts/sync-role-policy.mjs --check    # 同上
 *   node scripts/sync-role-policy.mjs --write    # 按事实源重写派生内容后 exit 0
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseYaml, dumpYaml } from '../lib/core/yaml-lite.js';
import {
  ROLE_FS_WRITE_SCOPE,
  ROLE_WRITE_SCOPE,
  ROLE_READ_SCOPE,
  ROLE_TOOL_ALLOWLIST,
  ROLE_DUTIES,
} from '../lib/core/role-policy.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(SCRIPT_DIR, '..');

export const REF_SECTION_LABEL = '实际读取的参考章节（未读取写「未读取」）';
export const SYNC_BEGIN = '<!-- BEGIN ROLE_POLICY_SYNC -->';
export const SYNC_END = '<!-- END ROLE_POLICY_SYNC -->';
export const PATCH_SYNC_BEGIN = '【角色权限矩阵·自动生成开始】';
export const PATCH_SYNC_END = '【角色权限矩阵·自动生成结束】';

const NO_FABRICATION_RULE = '只列出本次实际读取成功的章节，未读取的外部资料写「未读取」，禁止声称已读不存在的文件';
const NO_RAW_TRUTH_RULE = '绝不裸写真相源与账本（chapters/、正文/、大纲/、设定/、characters/、账本/、追踪/、墨井/memory、墨井/ledger）、墨井/audit/acks.json 或 .inkwell/versions、.inkwell/candidates、.inkwell/submitted';

export const PRESET_ORDER = Object.freeze([
  'chief', 'architect', 'characterizer', 'scout', 'writer', 'continuity', 'lint', 'keeper',
]);

export const PRESET_DISPLAY = Object.freeze({
  chief: { name: '墨井·主编', order: 10, hostToolGroups: ['skill', 'fs', 'fs-search', 'todo', 'subagent'] },
  architect: { name: '墨井·架构师', order: 20, hostToolGroups: ['skill', 'fs', 'fs-search'] },
  characterizer: { name: '墨井·人物设计师', order: 30, hostToolGroups: ['skill', 'fs', 'fs-search'] },
  scout: { name: '墨井·资料考据员', order: 40, hostToolGroups: ['skill', 'fs', 'fs-search'] },
  writer: { name: '墨井·叙事写手', order: 50, hostToolGroups: ['skill', 'fs', 'fs-search'] },
  continuity: { name: '墨井·一致性审校', order: 60, hostToolGroups: ['skill', 'fs', 'fs-search'] },
  lint: { name: '墨井·文风审校', order: 70, hostToolGroups: ['skill', 'fs', 'fs-search'] },
  keeper: { name: '墨井·账本管理员', order: 80, hostToolGroups: ['skill', 'fs', 'fs-search'] },
});

const CONTRACT_ROLES = Object.freeze(['architect', 'characterizer', 'scout', 'writer', 'continuity', 'lint', 'keeper']);

function presetIdOf(shortRole) {
  return `inkwell-${shortRole}`;
}

function normalizeEol(s) {
  return String(s).replace(/\r\n/g, '\n');
}

function normalizeTrailingNewline(s) {
  return `${normalizeEol(s).replace(/\n*$/, '')}\n`;
}

function replaceDelimited(text, begin, end, fullBlock, insertBeforeHeading) {
  const b = text.indexOf(begin);
  const e = text.indexOf(end);
  if (b !== -1 && e !== -1 && e > b) {
    return `${text.slice(0, b)}${fullBlock}${text.slice(e + end.length)}`;
  }
  const anchor = insertBeforeHeading ? text.indexOf(insertBeforeHeading) : -1;
  if (anchor !== -1) {
    return `${text.slice(0, anchor)}${fullBlock}\n\n${text.slice(anchor)}`;
  }
  return `${text.replace(/\n*$/, '')}\n\n${fullBlock}\n`;
}

/** 1. presets/presets.yml 生成对象（不含 agentOptions，不硬编码 provider/model/reasoningEffort）。 */
export function buildPresetsObject() {
  const presets = [];
  for (const shortRole of PRESET_ORDER) {
    const pid = presetIdOf(shortRole);
    const meta = PRESET_DISPLAY[shortRole];
    const item = {
      id: pid,
      name: meta.name,
      role: shortRole,
      order: meta.order,
      duties: ROLE_DUTIES[pid],
      writes_allowed: [...ROLE_WRITE_SCOPE[pid]],
      fs_writes_allowed: [...ROLE_FS_WRITE_SCOPE[pid]],
      read_scope: [...ROLE_READ_SCOPE[pid]],
      model_tools: [...ROLE_TOOL_ALLOWLIST[pid]],
      tools: [...meta.hostToolGroups],
    };
    if (shortRole === 'scout') item.web = false;
    if (shortRole === 'chief') {
      item.subagents = CONTRACT_ROLES.map((r) => ({ toolName: `inkwell_${r}`, agentPreset: presetIdOf(r) }));
    }
    presets.push(item);
  }
  return {
    version: 1,
    source: 'lib/core/role-policy.js',
    generated: true,
    note: '自动生成，勿手改；由 scripts/sync-role-policy.mjs --write 依据 lib/core/role-policy.js 生成。defaults 不配置 agentOptions，子代理默认继承宿主与用户模型路由；角色隔离由 cordis.patch.yml 的 dsh-tool-subagent agentPreset/allowedAgentPresets、每个 preset 的 dsh-tool-registry-native.allow（= allowedToolNamesForRole(role)）与墨井读写护栏共同保证；preset 的 plugins 列表本身不是白名单。',
    defaults: {
      provider: 'spawn',
      maxDepth: 1,
    },
    presets,
  };
}

export function buildPresetsYml() {
  return normalizeTrailingNewline(dumpYaml(buildPresetsObject()));
}

/** 2. 契约对象派生（纯函数，保持 contract.spec.mjs 契约校验约束）。 */
export function deriveContract(contract) {
  const c = JSON.parse(JSON.stringify(contract || {}));
  const pid = c.preset;
  if (!pid || !ROLE_FS_WRITE_SCOPE[pid]) {
    throw new Error(`契约 preset 未知：${pid}`);
  }
  c.writes_allowed = ROLE_WRITE_SCOPE[pid].map((p) => `${p}/**`);
  c.fs_writes_allowed = ROLE_FS_WRITE_SCOPE[pid].map((p) => `${p}/**`);
  c.tools_allowed = [...ROLE_TOOL_ALLOWLIST[pid]];
  c.model = {};
  const out = c.output_contract && typeof c.output_contract === 'object' ? c.output_contract : {};
  c.output_contract = out;
  const sections = Array.isArray(out.required_sections) ? out.required_sections.map((s) => String(s).trim()) : [];
  const mapped = sections.filter((s) => s !== '本次使用的 skill 章节' && s !== REF_SECTION_LABEL);
  out.required_sections = [REF_SECTION_LABEL, ...mapped];
  const forbid = Array.isArray(out.forbid) ? out.forbid.map((s) => String(s)) : [];
  if (!forbid.includes('声称已读未实际读取的资料')) forbid.push('声称已读未实际读取的资料');
  out.forbid = forbid;

  const order = [
    'name', 'role', 'preset', 'triggers', 'reads_allowed', 'writes_allowed', 'fs_writes_allowed',
    'tools_allowed', 'tools', 'model', 'maxDepth', 'must_read', 'external_skill_refs', 'input_contract',
    'output_contract', 'on_fail',
  ];
  const ordered = {};
  for (const k of order) if (c[k] !== undefined) ordered[k] = c[k];
  for (const k of Object.keys(c)) if (!(k in ordered)) ordered[k] = c[k];
  return ordered;
}

export function buildContractFileText(currentRaw) {
  const derived = deriveContract(parseYaml(normalizeEol(currentRaw)));
  return normalizeTrailingNewline(dumpYaml(derived));
}

/** 3. 角色 prompt 自动生成区块（Markdown）。 */
export function rolePolicyMarkdownInner(presetId) {
  const fsScope = ROLE_FS_WRITE_SCOPE[presetId] || [];
  const logicScope = ROLE_WRITE_SCOPE[presetId] || [];
  const readScope = ROLE_READ_SCOPE[presetId] || [];
  const tools = ROLE_TOOL_ALLOWLIST[presetId] || [];
  const fmt = (arr) => (arr.length > 0 ? arr.map((x) => `\`${x}\``).join('、') : '（无）');
  return [
    '## 权限与工具矩阵（自动生成，勿手改）',
    `- 事实源：\`lib/core/role-policy.js\`（preset \`${presetId}\`）。职责：${ROLE_DUTIES[presetId] || ''}。`,
    `- **raw fs 可写**（write/edit 直接写目录，仅以下前缀）：${fmt(fsScope)}。`,
    `- **逻辑写集**（职责归属，但真相源目录禁止 raw fs 裸写，须走下方受控墨井工具提交）：${fmt(logicScope)}。`,
    `- **可读范围**：${fmt(readScope)}。`,
    `- **可用墨井模型工具（tools_allowed）**：${fmt(tools)}。`,
    `- **禁止事项**：${NO_RAW_TRUTH_RULE}；不使用 shell 绕过写集护栏；模型永不自批，不代作者签发 ack（放行只认作者本人 CLI \`ack\` 或 \`/inkwell-ack\`）。`,
    `- **参考章节申报纪律**：${NO_FABRICATION_RULE}。`,
  ].join('\n');
}

const ROLE_PROSE_FIXES = Object.freeze({
  architect: [
    ['- **只读**账本（story 项目）。**只写** `大纲/` 与 `设定/`。',
      '- **只读**账本（story 项目）；raw fs 仅可写 `.inkwell/staging/` 与 `.inkwell/work/architect/`；`大纲/` 与 `设定/` 只能分别经受控工具 `inkwell_submit_outline`、`inkwell_submit_setting` 提交，禁止 raw fs 裸写。'],
    ['- 产出文件：卷纲 / 细纲（写到 `大纲/`）',
      '- 产出文件：卷纲 / 细纲（经 `inkwell_submit_outline` 受控提交至 `大纲/`，过程草稿可放 `.inkwell/staging/`）'],
    ['   - 相邻章不要跨超过 4 阶（除非卷纲里写明过渡）。',
      '   - 沃格勒十二阶段是灵活地图，允许省略与调序；同轨道相邻章跨度超过 `heroMaxStageJump`（默认 4）仅触发 advisory 提醒（`INK-HERO-005`），不阻断。'],
    ['霍克斯特九节拍', '九节拍'],
    ['只取麦基因果/激励事件/危机高潮章节作主轴', '以麦基（《故事》《对白》《人物》）的因果、激励事件与危机高潮方法论作主轴'],
  ],
  characterizer: [
    ['- **只读**账本。**只写** `设定/角色/`。',
      '- **只读**账本。raw fs 仅可写 `.inkwell/staging/` 与 `.inkwell/work/characterizer/`；角色卡写入 `characters/` 或 `设定/角色/` 只能经受控工具 `inkwell_submit_setting` 提交。'],
    ['- 产出文件：角色卡（写到 `设定/角色/`）',
      '- 产出文件：角色卡（经 `inkwell_submit_setting` 受控写入 `characters/` 或 `设定/角色/`）'],
  ],
  scout: [
    ['- **只读**账本。**只写** `参考资料/`。',
      '- **只读**账本。raw fs 可写 `参考资料/` 与 `.inkwell/work/scout/`，其它目录不写。'],
  ],
  writer: [
    ['- **只写** `.inkwell/staging/` 下的草稿文件。**不写**正文目录，**不写**账本。',
      '- **raw fs 只写** `.inkwell/staging/` 下的草稿文件与 `.inkwell/work/writer/` 工作笔记。**不写**正文目录，**不写**账本；草稿经 `inkwell_submit_chapter` 提交进入门禁与作者裁决。'],
  ],
  continuity: [
    ['- 全程**只读**。不改一个字，不写任何文件。',
      '- 对正文与设定账本全程**只读**：不改稿、不落盘。raw fs 仅可写自己的工作笔记目录 `.inkwell/work/continuity/`（也可完全不写文件）。'],
    ['- 每条 finding 必须带**当前稿的逐字摘录**。没有原文依据的推测一律不要报。',
      '- 每条 finding 必须带**当前稿的逐字摘录**（evidence 能在被审稿中原样找到）。没有逐字依据的推测会被 grounding 降为 advisory，不得冒充阻断；证据不足用 verdict=Unknown 转作者裁决。'],
    ['- 必含小节：**实际读取的参考章节（未读取写「未读取」）**、**核心要点**、**待作者裁决项**\n- 禁止：改稿、落盘、自批验收',
      '- 必含小节：**实际读取的参考章节（未读取写「未读取」）**、**核心要点**、**待作者裁决项**\n- **最终一条消息必须是回执 JSON**（格式见派单回执尾注：`verdict`、`findings[{ruleId,severity,location,evidence,issue,suggestion}]`、`unknowns`），不要前后附加叙述；主审据该回执经 `inkwell_review_submit` 校验接地。\n- 禁止：改稿、落盘、自批验收'],
  ],
  lint: [
    ['- 全程**只读**。不改稿、不落盘。',
      '- 对正文与设定账本全程**只读**（不改稿、不落盘）；raw fs 仅可写自己的工作笔记目录 `.inkwell/work/lint/`（也可完全不写文件）。'],
    ['- 每条 finding 必须带**当前稿的逐字摘录**。',
      '- 每条 finding 必须带**当前稿的逐字摘录**（未逐字命中的 evidence 会被自动降为 advisory）；证据不足允许 verdict=Unknown，防误伤方言口语与有意复沓。'],
    ['- 必含小节：**实际读取的参考章节（未读取写「未读取」）**、**核心要点**、**待作者裁决项**\n- 禁止：改稿、落盘、自批验收',
      '- 必含小节：**实际读取的参考章节（未读取写「未读取」）**、**核心要点**、**待作者裁决项**\n- **最终一条消息必须是回执 JSON**（格式见派单回执尾注：`verdict`、`findings[{ruleId,severity,location,evidence,issue,suggestion}]`、`unknowns`），不要前后附加叙述；主审据该回执经 `inkwell_review_submit` 校验接地。\n- 禁止：改稿、落盘、自批验收'],
  ],
  keeper: [
    ['- 写 `账本/`、`追踪/`、`墨井/`。**不写**正文目录。',
      '- 账本、追踪、墨井/ledger、墨井/memory 均禁止 raw fs 裸写，只经 `inkwell_chapter_commit` 等受控工具提交；raw fs 仅可写 `.inkwell/work/keeper/`。**不写**正文目录，不代作者签发 ack。'],
  ],
});

export function syncRolePromptText(shortRole, raw) {
  const pid = presetIdOf(shortRole);
  let text = normalizeEol(raw);
  for (const [from, to] of ROLE_PROSE_FIXES[shortRole] || []) {
    if (from !== to) text = text.split(from).join(to);
  }
  text = text.split('**本次使用的 skill 章节**').join(`**${REF_SECTION_LABEL}**`);
  const fullBlock = `${SYNC_BEGIN}\n${rolePolicyMarkdownInner(pid)}\n${SYNC_END}`;
  return normalizeTrailingNewline(replaceDelimited(text, SYNC_BEGIN, SYNC_END, fullBlock, '## 输出契约'));
}

/** 4. cordis.patch.yml persona 块内自动生成行（纯文本，不用 HTML 注释污染 system prompt）。 */
export function patchPolicyLines(presetId) {
  const fmt = (arr) => (arr.length > 0 ? arr.join('、') : '（无）');
  return [
    PATCH_SYNC_BEGIN,
    `角色 preset：${presetId}｜职责：${ROLE_DUTIES[presetId] || ''}。`,
    `raw fs 可写目录（仅此范围内可用 write/edit）：${fmt(ROLE_FS_WRITE_SCOPE[presetId])}。`,
    `逻辑写集（能力职责归属，真相源不得 raw fs 直写，须走受控墨井工具）：${fmt(ROLE_WRITE_SCOPE[presetId])}。`,
    `可读范围：${fmt(ROLE_READ_SCOPE[presetId])}。`,
    `可用墨井模型工具（tools_allowed）：${fmt(ROLE_TOOL_ALLOWLIST[presetId])}。`,
    `共同铁律：${NO_RAW_TRUTH_RULE}；不调用 shell 绕过写集护栏；模型永不自批，不代作者签发 ack（放行只认作者本人 CLI ack 或 /inkwell-ack）；${NO_FABRICATION_RULE}。`,
    PATCH_SYNC_END,
  ];
}

export function syncPatchYmlText(raw) {
  const text = normalizeEol(raw);
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(/^(\s*)- id: preset-(inkwell-[a-z-]+)\s*$/);
    if (!m) {
      out.push(lines[i]);
      i += 1;
      continue;
    }
    const segIndent = m[1];
    const pid = m[2];
    // 复制整个 preset 段，定位其中的 prefix: | 块标量
    const seg = [lines[i]];
    i += 1;
    while (i < lines.length) {
      const listItem = lines[i].match(/^(\s*)- /);
      if (listItem && listItem[1].length <= segIndent.length) break;
      if (lines[i].trim() !== '' && !lines[i].startsWith(`${segIndent} `)) break;
      seg.push(lines[i]);
      i += 1;
    }
    const pIdx = seg.findIndex((l) => /^\s+prefix:\s*\|\s*$/.test(l));
    if (pIdx === -1 || !ROLE_FS_WRITE_SCOPE[pid]) {
      out.push(...seg);
      continue;
    }
    const indentMatch = seg[pIdx].match(/^(\s+)prefix:/);
    const bodyIndent = `${indentMatch[1]}  `;
    let j = pIdx + 1;
    const bodyLines = [];
    while (j < seg.length && (seg[j] === '' || seg[j].startsWith(bodyIndent))) {
      bodyLines.push(seg[j] === '' ? '' : seg[j].slice(bodyIndent.length));
      j += 1;
    }
    let persona = bodyLines.join('\n');
    persona = persona
      .split('每次交付必须列出「本次使用的 skill 章节（未安装须标未安装）」与「待作者裁决项」。')
      .join('每次交付必须列出「实际读取的参考章节」（只列本次实际读取成功的章节，未读取写「未读取」，严禁编造）与「待作者裁决项」。')
      .split('每次交付必须列出「本次使用的 skill 章节」与「待作者裁决项」。')
      .join('每次交付必须列出「实际读取的参考章节」（只列本次实际读取成功的章节，未读取写「未读取」，严禁编造）与「待作者裁决项」。');

    const blockText = patchPolicyLines(pid).join('\n');
    const hasMarkers = persona.includes(PATCH_SYNC_BEGIN) && persona.includes(PATCH_SYNC_END);
    let nextPersona;
    if (hasMarkers) {
      nextPersona = replaceDelimited(persona, PATCH_SYNC_BEGIN, PATCH_SYNC_END, blockText, null);
    } else {
      nextPersona = `${persona.replace(/\n+$/, '')}\n${blockText}`;
    }
    const nextBodyLines = nextPersona.split('\n').map((l) => (l === '' ? '' : `${bodyIndent}${l}`));
    out.push(...seg.slice(0, pIdx + 1), ...nextBodyLines, ...seg.slice(j));
  }
  return normalizeTrailingNewline(out.join('\n'));
}

export function listDerivedRelPaths() {
  return [
    'presets/presets.yml',
    'cordis.patch.yml',
    ...CONTRACT_ROLES.map((r) => `contracts/${r}.contract.yaml`),
    ...CONTRACT_ROLES.map((r) => `roles/${r}.prompt.md`),
  ];
}

/** 纯计算所有派生文件目标内容：输入 {relPath: 当前文本}，输出 {relPath: 目标文本}。 */
export function computeDerivedFiles(currentFiles) {
  const result = {};
  for (const rel of listDerivedRelPaths()) {
    const raw = currentFiles[rel];
    if (typeof raw !== 'string') throw new Error(`缺少派生源文件内容：${rel}`);
    if (rel === 'presets/presets.yml') result[rel] = buildPresetsYml();
    else if (rel === 'cordis.patch.yml') result[rel] = syncPatchYmlText(raw);
    else if (rel.startsWith('contracts/')) result[rel] = buildContractFileText(raw);
    else {
      const shortRole = path.basename(rel, '.prompt.md');
      result[rel] = syncRolePromptText(shortRole, raw);
    }
  }
  return result;
}

export function runSync({ root = PLUGIN_ROOT, write = false } = {}) {
  const current = {};
  for (const rel of listDerivedRelPaths()) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) throw new Error(`派生目标文件不存在：${rel}`);
    current[rel] = fs.readFileSync(abs, 'utf8');
  }
  const derived = computeDerivedFiles(current);
  const diffs = [];
  const written = [];
  for (const rel of listDerivedRelPaths()) {
    if (normalizeEol(current[rel]) === derived[rel]) continue;
    diffs.push(rel);
    if (write) {
      fs.writeFileSync(path.join(root, rel), derived[rel], 'utf8');
      written.push(rel);
    }
  }
  return { ok: diffs.length === 0 || write, mode: write ? 'write' : 'check', diffs, written };
}

const isDirectRun = Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  try {
    const res = runSync({ write });
    if (write) {
      process.stdout.write(`sync-role-policy --write：已同步 ${res.written.length} 个文件${res.written.length ? `（${res.written.join('、')}）` : ''}\n`);
      process.exitCode = 0;
    } else if (!res.ok) {
      process.stdout.write(`sync-role-policy --check 失败：以下 ${res.diffs.length} 个派生文件与 lib/core/role-policy.js 不一致：\n`);
      for (const d of res.diffs) process.stdout.write(`  - ${d}\n`);
      process.stdout.write('请运行 node scripts/sync-role-policy.mjs --write 后重试（禁止手改派生区块）。\n');
      process.exitCode = 1;
    } else {
      process.stdout.write('sync-role-policy --check 通过：presets.yml、7 份契约、7 份角色提示词与 cordis.patch.yml persona 区块均与 lib/core/role-policy.js 一致。\n');
      process.exitCode = 0;
    }
  } catch (err) {
    process.stderr.write(`sync-role-policy 失败：${err && err.stack ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  }
}
