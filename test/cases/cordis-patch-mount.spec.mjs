import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from '../harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..', '..');

const EXPECTED_LOADER_IDS = [
  'inkwell',
  'preset-inkwell-chief',
  'preset-inkwell-architect',
  'preset-inkwell-characterizer',
  'preset-inkwell-scout',
  'preset-inkwell-writer',
  'preset-inkwell-continuity',
  'preset-inkwell-lint',
  'preset-inkwell-keeper',
];

const HOST_SEED_ROWS = [
  { id: 'tools', name: '@deepseek-ai/dsh-tools' },
  { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
  { id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry' },
  { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model' },
  { id: 'commands', name: '@deepseek-ai/dsh-commands' },
];

function itemIndent(line) {
  const m = line.match(/^(\s*)-\s+/);
  return m ? m[1].length : -1;
}

function sliceItems(lines, indent) {
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (itemIndent(lines[i]) === indent) starts.push(i);
  }
  return starts.map((start, idx) => {
    const end = idx + 1 < starts.length ? starts[idx + 1] : lines.length;
    return lines.slice(start, end).join('\n');
  });
}

function parsePatchBlocks(raw) {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const topChunks = sliceItems(lines, 0);
  return topChunks.map((chunk) => {
    const chunkLines = chunk.split('\n');
    const header = chunkLines[0];
    const firstLine = header.match(/^-\s+(.*)$/);
    const rest = firstLine ? firstLine[1] : '';
    const insertMatch = rest.match(/^insert:\s*$/);
    if (insertMatch) {
      const bodyLines = chunkLines.slice(1);
      const firstItemLine = bodyLines.find((l) => itemIndent(l) > 0);
      const innerIndent = firstItemLine ? itemIndent(firstItemLine) : 4;
      const entries = sliceItems(bodyLines, innerIndent).map((block) => parseEntryBlock(block, innerIndent));
      return { kind: 'insert', id: null, entries, raw: chunk };
    }
    const idMatch = rest.match(/^id:\s*['"]?([^\s'"#]+)['"]?\s*$/);
    return {
      kind: 'patch',
      id: idMatch ? idMatch[1] : null,
      entries: [{ id: idMatch ? idMatch[1] : null, name: null, raw: chunk, block: chunk }],
      raw: chunk,
    };
  });
}

function parseEntryBlock(block, dashIndent) {
  const lines = block.split('\n');
  const idLine = lines[0].replace(/^\s*-\s+/, '');
  const idMatch = idLine.match(/^id:\s*['"]?([^\s'"#]+)['"]?/);
  const keyIndent = dashIndent + 2;
  let name = null;
  for (const l of lines.slice(1)) {
    const m = l.match(/^(\s+)name:\s*['"]?([^'"\n]+?)['"]?\s*$/);
    if (m && m[1].length === keyIndent) {
      name = m[2];
      break;
    }
  }
  return { id: idMatch ? idMatch[1] : null, name, raw: block, block };
}

function simulateApplyPatches(seedEntries, blocks) {
  const data = seedEntries.map((e) => ({ ...e }));
  const entries = new Map(data.map((e) => [e.id, e]));
  const warnings = [];
  for (const block of blocks) {
    if (block.kind === 'insert') {
      for (const entry of block.entries) {
        data.push(entry);
        entries.set(entry.id, entry);
      }
      continue;
    }
    if (!block.id) {
      warnings.push('patch: id is required for non-insert patches');
      continue;
    }
    if (!entries.has(block.id)) {
      warnings.push(`patch: entry "${block.id}" not found`);
    }
  }
  return { data, warnings };
}

function loadBlocks() {
  const raw = fs.readFileSync(path.join(PLUGIN_ROOT, 'cordis.patch.yml'), 'utf8');
  return { raw, blocks: parsePatchBlocks(raw) };
}

describe('cordis.patch.yml Loader insert 挂载完整性（INKV5-023）', () => {
  test('cordis.patch.yml 顶层 patch 项全部为无 id 根级 insert，模拟 applyPatches 零 entry not found 警告', () => {
    const { blocks } = loadBlocks();
    const nonInsert = blocks.filter((b) => b.kind !== 'insert');
    assert.deepEqual(nonInsert.map((b) => b.id), [], `存在非 insert 顶层 patch 项，会被上游 applyPatches 因目标 id 不存在而丢弃：${nonInsert.map((b) => b.id).join(', ')}`);
    const { warnings } = simulateApplyPatches(HOST_SEED_ROWS, blocks);
    assert.deepEqual(warnings, [], `Loader patch 产生警告：${warnings.join(' | ')}`);
  });

  test('cordis.patch.yml 经 applyPatches 语义挂载后恰好新增 inkwell 与 8 个 preset-inkwell-* 共 9 个唯一 id 且不碰宿主行', () => {
    const { blocks } = loadBlocks();
    const { data, warnings } = simulateApplyPatches(HOST_SEED_ROWS, blocks);
    assert.deepEqual(warnings, []);
    const added = data.filter((e) => !HOST_SEED_ROWS.some((s) => s.id === e.id));
    assert.deepEqual(added.map((e) => e.id).sort(), [...EXPECTED_LOADER_IDS].sort(), '新增挂载的 Loader id 集合必须恰好为 inkwell + 8 个角色 preset');
    assert.equal(new Set(data.map((e) => e.id)).size, data.length, '不得出现重复 Loader id');
    assert.ok(HOST_SEED_ROWS.every((s) => data.some((e) => e.id === s.id)), '宿主原有行不得丢失');
  });

  test('cordis.patch.yml 各 insert 条目 name/config.id/委派数正确且无 agentOptions 与 shell 插件', () => {
    const { raw, blocks } = loadBlocks();
    assert.ok(!raw.includes('agentOptions'), 'cordis.patch.yml 不得硬编码 agentOptions');
    assert.ok(!raw.includes('deepseek-flash') && !raw.includes('deepseek-account'), 'cordis.patch.yml 不得硬编码模型路由');
    const { data } = simulateApplyPatches(HOST_SEED_ROWS, blocks);
    const byId = new Map(data.map((e) => [e.id, e]));

    assert.equal(byId.get('inkwell')?.name, 'dsh-inkwell', '根插件行 name 必须为 dsh-inkwell');

    for (const role of ['chief', 'architect', 'characterizer', 'scout', 'writer', 'continuity', 'lint', 'keeper']) {
      const lid = `preset-inkwell-${role}`;
      const entry = byId.get(lid);
      assert.ok(entry, `缺少 Loader 条目 ${lid}`);
      assert.equal(entry.name, '@deepseek-ai/dsh-agent-preset', `${lid} name 必须为 @deepseek-ai/dsh-agent-preset`);
      const configIdRe = new RegExp(`^\\s+id:\\s*inkwell-${role}\\s*$`, 'm');
      assert.ok(configIdRe.test(entry.block), `${lid} 缺少 config.id: inkwell-${role}`);

      const subagentCount = (entry.block.match(/name:\s*['"]?@deepseek-ai\/dsh-tool-subagent/g) || []).length;
      assert.equal(subagentCount, role === 'chief' ? 7 : 0, `${lid} 委派插件数错误：${subagentCount}`);

      const pluginNames = [...entry.block.matchAll(/^\s+name:\s*['"]?(@deepseek-ai\/[^\s'"]+)/gm)].map((m) => m[1]);
      for (const pname of pluginNames) {
        assert.ok(!/dsh-tool-(bash|shell|pwsh|powershell|terminal|exec)/i.test(pname), `${lid} 不得挂 shell 插件 ${pname}`);
      }
    }
  });
});
