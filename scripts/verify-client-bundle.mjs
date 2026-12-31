/**
 * 校验预构建客户端产物 lib/client.js 与 package.json 的宿主契约。
 * 用法：node scripts/verify-client-bundle.mjs [--json]
 * 也导出 verifyClientBundle(root) 供测试复用（不写文件）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHARED_EXTERNALS } from './client-externals.mjs';

const ALLOWED_REQUIRES = new Set(SHARED_EXTERNALS);

export function verifyClientBundle(root) {
  const errors = [];
  const warnings = [];
  const info = {};
  const pkgFile = path.join(root, 'package.json');
  const bundleFile = path.join(root, 'lib', 'client.js');
  let pkg = null;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  } catch (err) {
    errors.push(`package.json 无法读取：${err.message}`);
  }
  if (pkg) {
    const exportsField = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports : {};
    if (exportsField['./client'] !== './lib/client.js') errors.push(`package.json exports["./client"] 应为 ./lib/client.js，实际为 ${String(exportsField['./client'])}`);
    if (!exportsField['.']) errors.push('package.json 缺少 exports["."]');
    const client = pkg.dsh && typeof pkg.dsh === 'object' ? pkg.dsh.client : null;
    if (!client || typeof client !== 'object') {
      errors.push('package.json 缺少 dsh.client 声明');
    } else {
      if (client.platform !== 'web') errors.push(`dsh.client.platform 应为 web，实际为 ${String(client.platform)}`);
      const injectList = Array.isArray(client.inject) ? client.inject : [];
      for (const required of ['@deepseek-ai/dsh-api-remotes', '@deepseek-ai/dsh-client-ui-sidebar', '@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-ui-tool']) {
        if (!injectList.includes(required)) errors.push(`dsh.client.inject 缺少 ${required}`);
      }
      if (client.external && Array.isArray(client.external) && client.external.length > 0) {
        warnings.push(`dsh.client.external 非空（当前方案不依赖它）：${client.external.join(', ')}`);
      }
    }
    if (!Array.isArray(pkg.files) || !pkg.files.includes('lib')) errors.push('package.json files 必须包含 lib（lib/client.js 随包发布）');
    if (!pkg.files || !pkg.files.includes('LICENSES.md')) errors.push('package.json files 必须保留 LICENSES.md');
    const dev = pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {};
    if (!dev.esbuild) errors.push('devDependencies 缺少 esbuild（本地构建所需，非运行时依赖）');
    if (!dev.react || !dev['react-dom']) warnings.push('devDependencies 建议保留 react/react-dom 以便本地冒烟');
    if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) errors.push('运行期 dependencies 应为空（本 UI 不新增运行时依赖）');
    info.packageVersion = pkg.version;
    info.scripts = pkg.scripts || {};
  }

  if (!fs.existsSync(bundleFile)) {
    errors.push('缺少构建产物 lib/client.js（运行 node scripts/build-client.mjs）');
    return { ok: false, errors, warnings, info };
  }
  const code = fs.readFileSync(bundleFile, 'utf8');
  info.bytes = Buffer.byteLength(code, 'utf8');

  if (!code.startsWith('/* dsh-inkwell browser client')) errors.push('lib/client.js 不是预期的构建产物（缺少生成标记）');
  if (!code.includes('window.__ModuleLoader__.load({')) errors.push('缺少 window.__ModuleLoader__.load({...}) 注册调用');
  if (!/id:\s*"dsh-inkwell"/.test(code)) errors.push('缺少模块 id "dsh-inkwell"');
  if (!/factory:\s*function\s*\(require\)/.test(code)) errors.push('缺少 factory(require)');
  if (!/meta:\s*function\s*\(\)/.test(code)) errors.push('缺少 meta()');
  if (!code.includes('stylesheets')) errors.push('meta 中缺少 stylesheets');
  if (!code.includes('client/inkwell.css')) errors.push('meta.stylesheets 缺少 client/inkwell.css 键');
  if (!code.includes('return module.exports;')) errors.push('factory 未返回 module.exports');
  if (!/exports\.apply\s*=|apply:\s*\(\)\s*=>|apply:\s*function/.test(code)) errors.push('产物中未发现 apply 导出');
  if (!/exports\.inject\s*=|inject:\s*\(\)\s*=>|inject:\s*function/.test(code)) errors.push('产物中未发现 inject 导出');

  if (/require\(["']node:/.test(code)) errors.push('浏览器产物包含 node: 内建 require');
  if (/from\s*["']node:/.test(code)) errors.push('浏览器产物包含 node: ESM import');
  if (/require\(["'](fs|path|child_process|os|url)["']\)/.test(code)) errors.push('浏览器产物包含 Node 内建 require');
  if (/\bprocess\.(env|version|platform|cwd)\b/.test(code)) errors.push('浏览器产物包含未替换的 process.* 访问');
  if (/__dshNode|node:fs|node:child_process/.test(code)) errors.push('浏览器产物含有 Node 宿主痕迹');

  const required = new Set();
  for (const m of code.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)) required.add(m[1]);
  info.requires = [...required].sort();
  for (const spec of required) {
    if (!ALLOWED_REQUIRES.has(spec)) errors.push(`产物 require 了共享表之外的模块：${spec}`);
  }
  const mustExternal = ['react', 'react/jsx-runtime'];
  for (const spec of mustExternal) {
    if (!required.has(spec)) errors.push(`产物应通过宿主共享表 require(${spec})，但未发现`);
  }

  // 第二份 React / ReactDOM 的典型特征（若被打包会出现这些实现片段）
  if (/react\.development\.js|react\.production\.min\.js|__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED|ReactCurrentDispatcher/.test(code)) {
    errors.push('产物疑似打包了第二份 React 实现');
  }
  if (/createRoot\s*=|ReactDOM\.createRoot\s*=/.test(code)) errors.push('产物疑似打包了 ReactDOM 实现');

  // 不得含 Node 侧受控写逻辑或凭据签发实现（浏览器只做展示与调用）
  if (/issueAuthorAck\s*\(/.test(code)) errors.push('产物不应包含作者凭据签发实现（应在 Node 桥接后端）');
  if (/commitApprovedRun\s*\(/.test(code)) errors.push('产物不应包含账本提交实现（应在 Node 桥接后端）');

  // 界面关键文案存在（确保是完整的墨井 UI，而非占位产物）
  for (const needle of ['墨井工作台', '章节流水线', '英雄之旅结构', '记忆提案', '墨井设置', '墨井创作助手', 'tool.call.toolview', 'sidebar.panellist']) {
    if (!code.includes(needle)) errors.push(`产物缺少界面/注册关键内容：${needle}`);
  }

  info.hasCss = code.includes('--dsw-');
  if (!info.hasCss) errors.push('内嵌 CSS 未使用 --dsw-* 令牌');
  if (/@import\s+url\(https?:/.test(code)) errors.push('内嵌 CSS 含外部 @import（禁止外部字体/图标 CDN）');
  if (/url\(\s*["']?https?:/.test(code)) warnings.push('内嵌 CSS 含外部 URL');
  return { ok: errors.length === 0, errors, warnings, info };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = verifyClientBundle(root);
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`[verify-client-bundle] ${result.ok ? 'OK' : 'FAILED'}\n`);
    for (const k of ['packageVersion', 'bytes', 'requires', 'hasCss']) {
      if (result.info[k] !== undefined) process.stdout.write(`  ${k}: ${Array.isArray(result.info[k]) ? result.info[k].join(', ') : result.info[k]}\n`);
    }
    for (const w of result.warnings) process.stdout.write(`  warning: ${w}\n`);
    for (const e of result.errors) process.stdout.write(`  error: ${e}\n`);
  }
  if (!result.ok) process.exitCode = 1;
}
