import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import * as nodeModule from 'node:module';
import { describe, test, assert } from '../harness.mjs';
import { makeProject, tempDir } from '../helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..', '..');
const INDEX_URL = pathToFileURL(path.join(PLUGIN_ROOT, 'index.js')).href;

function makeCordisLikeCtx(inject, overrides = {}) {
  const tools = [];
  const commands = [];
  const sections = [];
  const guards = [];
  const hooks = [];
  const injectSet = new Set(Array.isArray(inject) ? inject : []);
  const coreMethods = new Set(['on', 'once', 'off', 'emit', 'get', 'plugin', 'extend', 'dispose']);
  const services = {
    tools: {
      register: (t) => { tools.push(t); return t; },
      guard: (fn) => { guards.push(fn); return fn; },
    },
    systemPrompt: { section: (s) => { sections.push(s); return s; } },
    commands: { register: (c) => { commands.push(c); return c; } },
    ...overrides,
  };
  const base = {
    on: (event, fn) => { hooks.push({ event, fn }); },
    once: (event, fn) => { hooks.push({ event, fn }); },
    off: () => {},
    emit: () => {},
    get: (name) => (injectSet.has(name) || Object.hasOwn(services, name) ? services[name] : undefined),
  };
  const ctx = new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver);
      if (prop === 'fiber') return { config: undefined };
      if (Object.hasOwn(target, prop)) return Reflect.get(target, prop, receiver);
      if (injectSet.has(prop) || Object.hasOwn(services, prop)) {
        if (!Object.hasOwn(services, prop)) {
          throw new Error(`cannot get required service "${prop}" in inactive context`);
        }
        return services[prop];
      }
      if (coreMethods.has(prop)) return undefined;
      const err = new Error(`cannot get property "${prop}" without inject`);
      err.name = 'CordisError';
      throw err;
    },
  });
  return { ctx, tools, commands, sections, guards, hooks };
}

const STRICT_HOST_TOOLS_SOURCE = `
const ANNOTATION_KEYS = ['description', 'title', 'default', 'examples'];
function authorError(message) {
  const e = new Error(message);
  e.name = 'JsonSchemaError';
  throw e;
}
function isRec(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function assertAuthorKeys(input, path, allowed) {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) authorError(path + '.' + key + ' is not supported by the value schema DSL');
  }
}
function copyAnnotations(source, target) {
  for (const k of ANNOTATION_KEYS) if (Object.hasOwn(source, k)) target[k] = source[k];
}
function compilePropertyMap(input, path) {
  if (!isRec(input)) authorError(path + ' must be an object of value schemas');
  const properties = {};
  const required = [];
  for (const [key, prop] of Object.entries(input)) {
    if (!isRec(prop)) authorError(path + '.' + key + ' must be a value schema object');
    if (Object.hasOwn(prop, 'required') && prop.required !== true) {
      authorError('unsupported JSON schema: ' + path + '.' + key + '.required must be true when present');
    }
    if (prop.required === true) required.push(key);
    properties[key] = compileValue(prop, path + '.' + key, true);
  }
  const out = { properties };
  if (required.length > 0) out.required = required;
  return out;
}
function compileValue(input, path, allowRequired) {
  if (!isRec(input)) authorError(path + ' must be a value schema object');
  const authorKeys = [...ANNOTATION_KEYS, ...(allowRequired ? ['required'] : [])];
  if (Object.hasOwn(input, 'oneOf')) {
    assertAuthorKeys(input, path, [...authorKeys, 'oneOf']);
    if (!Array.isArray(input.oneOf) || input.oneOf.length < 2) authorError(path + '.oneOf must be an array of at least two value schemas');
    const node = { oneOf: input.oneOf.map((b, i) => compileValue(b, path + '.oneOf[' + i + ']', false)) };
    copyAnnotations(input, node);
    return node;
  }
  const t = Object.hasOwn(input, 'type') ? input.type : undefined;
  if (t === 'json') {
    assertAuthorKeys(input, path, [...authorKeys, 'type']);
    const node = {};
    copyAnnotations(input, node);
    return node;
  }
  if (t === 'object') {
    assertAuthorKeys(input, path, [...authorKeys, 'type', 'properties', 'additionalProperties']);
    if (typeof input.additionalProperties !== 'boolean') authorError(path + '.additionalProperties must be explicitly true or false');
    const node = { type: 'object', additionalProperties: input.additionalProperties };
    copyAnnotations(input, node);
    if (Object.hasOwn(input, 'properties')) {
      const compiled = compilePropertyMap(input.properties, path + '.properties');
      node.properties = compiled.properties;
      if (compiled.required) node.required = compiled.required;
    }
    return node;
  }
  if (t === 'array') {
    assertAuthorKeys(input, path, [...authorKeys, 'type', 'items']);
    const node = { type: 'array' };
    copyAnnotations(input, node);
    if (Object.hasOwn(input, 'items')) node.items = compileValue(input.items, path + '.items', false);
    return node;
  }
  if (['string', 'number', 'integer', 'boolean', 'null'].includes(t)) {
    assertAuthorKeys(input, path, [...authorKeys, 'type', 'enum', 'const']);
    const node = { type: t };
    copyAnnotations(input, node);
    if (Object.hasOwn(input, 'enum')) node.enum = Array.from(input.enum);
    if (Object.hasOwn(input, 'const')) node.const = input.const;
    return node;
  }
  authorError(path + '.type must be string/number/integer/boolean/null/array/object/json, or use oneOf');
}
export function parameterSchemaSpecToJsonSchema(spec) {
  const compiled = compilePropertyMap(spec || {}, 'parameters');
  return { type: 'object', properties: compiled.properties, ...(compiled.required ? { required: compiled.required } : {}) };
}
export function valueSchemaSpecToJsonSchema(spec) {
  return compileValue(spec, 'schema', false);
}
export function validateJsonSchemaValue(schema, value, path = 'arguments') {
  const errs = [];
  if (!schema || typeof schema !== 'object') return errs;
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return ['"' + path + '" must be an object'];
    for (const r of schema.required || []) if (value[r] === undefined) errs.push('"' + path + '.' + r + '" is required');
    if (schema.additionalProperties === false && schema.properties) {
      for (const k of Object.keys(value)) if (!Object.hasOwn(schema.properties, k)) errs.push('"' + path + '.' + k + '" is not allowed');
    }
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      if (value[k] !== undefined) errs.push(...validateJsonSchemaValue(sub, value[k], path + '.' + k));
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) return ['"' + path + '" must be an array'];
    if (schema.items) value.forEach((v, i) => errs.push(...validateJsonSchemaValue(schema.items, v, path + '[' + i + ']')));
  } else if (schema.type === 'string' && typeof value !== 'string') errs.push('"' + path + '" must be a string');
  else if (schema.type === 'boolean' && typeof value !== 'boolean') errs.push('"' + path + '" must be a boolean');
  else if (schema.type === 'number' && typeof value !== 'number') errs.push('"' + path + '" must be a number');
  if (schema.enum && !schema.enum.includes(value)) errs.push('"' + path + '" must be one of enum values');
  return errs;
}
export function defineTool(options) {
  if (!options || !options.output || typeof options.output.render !== 'function') throw new Error('defineTool requires output.render');
  const parameters = parameterSchemaSpecToJsonSchema(options.parameters);
  const outputSchema = valueSchemaSpecToJsonSchema(options.output.schema);
  const userExecute = options.execute;
  const userRender = options.output.render;
  return {
    name: options.name,
    description: options.description,
    parameters,
    output: { schema: outputSchema, render: (args, value) => userRender(args, value) },
    async execute(args, exec) {
      const violations = validateJsonSchemaValue(parameters, args || {}, '');
      if (violations.length > 0) throw new Error('invalid arguments: ' + violations.join('; '));
      const result = await userExecute(args || {}, exec);
      const outViolations = validateJsonSchemaValue(outputSchema, result, 'value');
      if (outViolations.length > 0) throw new Error('ToolOutputError: ' + outViolations.join('; '));
      return result;
    },
  };
}
`;

async function importWithStrictHostTools(tag) {
  const registerHooks = nodeModule.registerHooks;
  assert.equal(typeof registerHooks, 'function', '当前 Node 运行时须支持 module.registerHooks（Node >= 22.15 / 24）');
  const dir = tempDir('inkwell-host-tools-replica-');
  const file = path.join(dir, 'host-dsh-tools.mjs');
  fs.writeFileSync(file, STRICT_HOST_TOOLS_SOURCE, 'utf8');
  const targetUrl = pathToFileURL(file).href;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@deepseek-ai/dsh-tools') return { url: targetUrl, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  try {
    const mod = await import(`${INDEX_URL}?${tag}=${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const a = makeCordisLikeCtx(mod.inject);
    mod.apply(a.ctx, {});
    return a.tools;
  } finally {
    hook.deregister();
  }
}

describe('W7 宿主 Loader 插件激活回归（INKV5-024 / INKV5-025）', () => {
  test('INKV5-024 apply(ctx, config) 经 Cordis Context Proxy 激活且不读取未声明 inject 的 ctx.config', async () => {
    const entry = await import(`${INDEX_URL}?inkv5-024=${Date.now()}`);
    assert.equal(typeof entry.apply, 'function');

    const a1 = makeCordisLikeCtx(entry.inject);
    const r1 = entry.apply(a1.ctx, undefined);
    assert.ok(a1.tools.length > 0, 'Loader 行未提供 config 时 apply 也必须注册模型工具');
    assert.ok(a1.sections.length > 0, 'apply 必须注册 systemPrompt 槽位');
    if (r1 && typeof r1 === 'object' && r1.pluginConfig) assert.ok(typeof r1.pluginConfig === 'object');

    const a2 = makeCordisLikeCtx(entry.inject);
    const r2 = entry.apply(a2.ctx, { maxParallel: 6, strict: false });
    assert.ok(a2.tools.length > 0);
    if (r2 && typeof r2 === 'object' && r2.pluginConfig) {
      assert.equal(r2.pluginConfig.maxParallel, 6, 'apply 第二参数 config 必须来自 Loader entry.config');
      assert.equal(r2.pluginConfig.strict, false);
    }
  });

  test('INKV5-025 全部模型工具定义通过宿主严格 defineTool schema DSL 编译且 JSON Schema 合法', async () => {
    const entry = await import(`${INDEX_URL}?inkv5-025-ns=${Date.now()}`);
    const strictTools = await importWithStrictHostTools('inkv5-025');

    assert.equal(strictTools.length, entry.MODEL_TOOLS.length, `经宿主严格 defineTool 编译后应注册 ${entry.MODEL_TOOLS.length} 个工具`);
    assert.deepEqual(strictTools.map((t) => t.name).sort(), [...entry.MODEL_TOOLS].sort());

    for (const t of strictTools) {
      assert.equal(t.parameters && t.parameters.type, 'object', `${t.name} 的 tool.parameters 必须是 JSON Schema object（供 projectToolSchema 直接发给模型）`);
      assert.ok(t.parameters.properties && typeof t.parameters.properties === 'object', `${t.name} parameters.properties 必须存在`);
      for (const [pk, pv] of Object.entries(t.parameters.properties)) {
        assert.equal(typeof pv.type === 'string' || Array.isArray(pv.oneOf), true, `${t.name}.${pk} 必须是编译后的 JSON Schema 节点而非原始扁平参数表`);
        assert.ok(!Object.hasOwn(pv, 'required') || pv.required === undefined || Array.isArray(pv.required), `${t.name}.${pk} 不得残留布尔 required`);
      }
      if (t.parameters.required !== undefined) {
        assert.ok(Array.isArray(t.parameters.required), `${t.name} parameters.required 必须是字符串数组`);
        for (const r of t.parameters.required) assert.ok(Object.hasOwn(t.parameters.properties, r), `${t.name} required 中的 ${r} 必须出现在 properties 中`);
      }
      assert.ok(t.output && t.output.schema && typeof t.output.render === 'function', `${t.name} output.schema 必须为已编译 JSON Schema 且有 render`);

      const probeArgs = {};
      for (const k of t.parameters.required || []) {
        const prop = t.parameters.properties[k];
        probeArgs[k] = prop.type === 'number' || prop.type === 'integer' ? 1 : prop.type === 'boolean' ? true : prop.type === 'array' ? [] : 'test';
      }
      const reqErrors = t.parameters.required || [];
      for (const r of reqErrors) assert.ok(Object.hasOwn(probeArgs, r));
    }

    const projectRoot = makeProject();
    const doctor = strictTools.find((t) => t.name === 'inkwell_doctor');
    const doctorResult = await doctor.execute({ projectRoot }, {});
    assert.ok(doctorResult && typeof doctorResult === 'object', 'inkwell_doctor 返回值应为对象且通过宿主 output.schema 校验');
    const assertLossless = (v, where) => {
      if (v === null || typeof v === 'string' || typeof v === 'boolean') return;
      if (typeof v === 'number') { assert.ok(Number.isFinite(v) && !Object.is(v, -0), `${where} 数值须为有限 JSON 数字`); return; }
      assert.equal(typeof v === 'object', true, `${where} 不得含 undefined/函数等非 JSON 值`);
      if (Array.isArray(v)) { v.forEach((item, i) => assertLossless(item, `${where}[${i}]`)); return; }
      for (const [k, val] of Object.entries(v)) assertLossless(val, `${where}.${k}`);
    };
    assertLossless(doctorResult, 'doctorResult');

    const aFallback = makeCordisLikeCtx(entry.inject);
    entry.apply(aFallback.ctx, {});
    for (const t of aFallback.tools) {
      assert.equal(t.parameters && t.parameters.type, 'object', `无宿主 defineTool 时（纯 node 测试/CLI）兜底产物的 ${t.name}.parameters 也必须是 JSON Schema object`);
    }
  });

  test('INKV5-025 本地兜底 defineTool 产出 JSON Schema parameters/output.schema 并正确校验必填与类型', async () => {
    const mod = await import(`${pathToFileURL(path.join(PLUGIN_ROOT, 'lib/core/define-tool.js')).href}?inkv5-025-fallback=${Date.now()}`);
    assert.equal(typeof mod.defineTool, 'function');

    const tool = mod.defineTool({
      name: 'demo_tool',
      description: '测试工具',
      parameters: {
        chapter: { type: 'number', required: true, description: '章号' },
        label: { type: 'string', required: false, description: '标签' },
        meta: { type: 'object', required: false, description: '元数据', additionalProperties: true },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) { return { ok: true, chapter: args.chapter }; },
    });

    assert.equal(tool.parameters.type, 'object', '兜底 defineTool 必须把 parameters 编译为 JSON Schema（type=object）');
    assert.deepEqual(tool.parameters.properties.chapter.type, 'number');
    assert.equal(Object.hasOwn(tool.parameters.properties.chapter, 'required'), false, '编译后的 JSON Schema 属性节点不得含 required 布尔字段');
    assert.deepEqual(tool.parameters.required, ['chapter']);
    assert.equal(tool.output.schema.type, undefined, 'valueSchemaSpec type=json 必须编译为无 type 的开放 JSON Schema {}');
    assert.ok(tool.output.schema.additionalProperties === undefined);

    const res = await tool.execute({ chapter: 3 }, {});
    assert.equal(res.chapter, 3);
    await assert.rejects(() => tool.execute({ label: '缺 chapter' }, {}));
    await assert.rejects(() => tool.execute({ chapter: '不是数字' }, {}));
  });
});
