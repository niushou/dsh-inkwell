import { describe, test, assert } from '../harness.mjs';
import { parseCommands, parseVersion, probeStoryCli } from '../../lib/story-cli/probe.js';
import { StoryCli } from '../../lib/story-cli/api.js';
import { ErrorCodes } from '../../lib/core/errors.js';

const SAMPLE_HELP = [
  'Usage: story <command> [options]',
  '',
  'Commands:',
  '  init <title>       Scaffold a story project',
  '  context <id>       Pack drafting context',
  '  continuity [path]  Check contracts',
  '  prose [path|-]     Lint chapter prose',
  '',
  'Options:',
  '  --title <name>     Title',
  '  --json             Print JSON',
].join('\n');

describe('story CLI 能力探测', () => {
  test('从 --help 解析出真实命令集', () => {
    const commands = parseCommands(SAMPLE_HELP);
    assert.ok(commands.includes('init'));
    assert.ok(commands.includes('context'));
    assert.ok(commands.includes('continuity'));
    assert.ok(commands.includes('prose'));
    assert.ok(!commands.includes('--title'));
    assert.ok(!commands.includes('json'));
  });

  test('命令集去重且有序', () => {
    const commands = parseCommands(SAMPLE_HELP);
    assert.equal(new Set(commands).size, commands.length);
    assert.deepEqual(commands, [...commands].sort());
  });

  test('版本号解析', () => {
    assert.equal(parseVersion('0.29.0'), '0.29.0');
    assert.equal(parseVersion('v1.2.3-rc.1'), '1.2.3-rc.1');
    assert.equal(parseVersion('not a version'), null);
  });

  test('本机 story CLI 可被定位并探测到命令', async () => {
    const capabilities = await probeStoryCli();
    if (!capabilities.available) {
      // 未安装 story CLI 的环境（如 CI）必须给出明确原因并降级，不得静默假装可用
      assert.equal(typeof capabilities.error, 'string');
      assert.ok(capabilities.error.trim().length > 0, '探测失败必须带原因');
      assert.deepEqual(capabilities.commands, []);
      assert.equal(capabilities.supportsJson, false);
      return;
    }
    assert.ok(capabilities.commands.length > 30);
    assert.ok(capabilities.commands.includes('context'));
    assert.ok(capabilities.commands.includes('continuity'));
    assert.equal(capabilities.supportsJson, true);
  });

  test('缺少的能力抛 STORY_CLI_CAP_MISSING', async () => {
    const cli = new StoryCli({
      located: { file: 'x', kind: 'script', interpreter: process.execPath },
      capabilities: { available: true, commands: ['init'], file: 'x', interpreter: process.execPath },
    });
    assert.throws(() => cli.require('mentions'), (e) => e.code === ErrorCodes.STORY_CLI_CAP_MISSING);
    assert.equal(cli.has('init'), true);
  });

  test('CLI 不可用时抛 STORY_CLI_NOT_FOUND', async () => {
    const cli = new StoryCli({
      located: { file: null, kind: 'script', interpreter: null },
      capabilities: { available: false, commands: [], file: null, interpreter: null },
    });
    assert.throws(() => cli.require('init'), (e) => e.code === ErrorCodes.STORY_CLI_NOT_FOUND);
    assert.equal(cli.available, false);
  });
});