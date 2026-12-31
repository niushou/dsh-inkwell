/**
 * defineTool 的本地兜底实现（与宿主 @deepseek-ai/dsh-tools 的 defineTool 产物契约一致）。
 *
 * 优先用宿主提供的 @deepseek-ai/dsh-tools；宿主不可解析时用这份等价实现。
 * 契约：
 *   入参 parameters 为作者参数表 { [name]: { type, required?, description?, items?, properties? } }
 *   产出的 tool.parameters 必须是编译后的 JSON Schema（{ type: 'object', properties, required? }），
 *   因为宿主 projectToolSchema 会把 tool.parameters 原样发给模型。
 *   产出的 tool.output.schema 必须是已编译的 JSON Schema（type:'json' 编译为 {}），
 *   宿主执行管线会用 output.schema 校验工具返回值。
 */

function copyAnnotations(source, target) {
  for (const k of ['description', 'title', 'default', 'examples']) {
    if (source && Object.prototype.hasOwnProperty.call(source, k)) target[k] = source[k];
  }
  return target;
}

export function valueSpecToJsonSchema(spec = {}) {
  if (!spec || typeof spec !== 'object') return {};
  if (Array.isArray(spec.oneOf)) {
    return copyAnnotations(spec, { oneOf: spec.oneOf.map((b) => valueSpecToJsonSchema(b)) });
  }
  const type = spec.type;
  if (type === 'json') return copyAnnotations(spec, {});
  if (type === 'object') {
    const node = { type: 'object' };
    if (typeof spec.additionalProperties === 'boolean') node.additionalProperties = spec.additionalProperties;
    else node.additionalProperties = true;
    if (spec.properties) {
      const properties = {};
      const required = [];
      for (const [k, sub] of Object.entries(spec.properties)) {
        properties[k] = valueSpecToJsonSchema(sub);
        if (sub && sub.required === true) required.push(k);
      }
      node.properties = properties;
      if (required.length > 0) node.required = required;
    }
    return copyAnnotations(spec, node);
  }
  if (type === 'array') {
    const node = { type: 'array' };
    if (spec.items) node.items = valueSpecToJsonSchema(spec.items);
    return copyAnnotations(spec, node);
  }
  if (type === 'string' || type === 'number' || type === 'integer' || type === 'boolean' || type === 'null') {
    const node = { type };
    if (Array.isArray(spec.enum)) node.enum = Array.from(spec.enum);
    if (spec.const !== undefined) node.const = spec.const;
    return copyAnnotations(spec, node);
  }
  if (type === undefined) {
    const node = {};
    if (spec.properties) {
      const parameters = parametersToJsonSchema(spec.properties);
      node.properties = parameters.properties;
      if (parameters.required) node.required = parameters.required;
      node.type = 'object';
      node.additionalProperties = typeof spec.additionalProperties === 'boolean' ? spec.additionalProperties : true;
    }
    return copyAnnotations(spec, node);
  }
  return copyAnnotations(spec, { type });
}

/** 扁平参数表 → 宿主兼容的 JSON Schema object。 */
export function parametersToJsonSchema(parameters = {}) {
  const properties = {};
  const required = [];
  for (const [name, spec] of Object.entries(parameters || {})) {
    properties[name] = valueSpecToJsonSchema(spec || {});
    if (spec && spec.required === true) required.push(name);
  }
  const schema = { type: 'object', properties };
  if (required.length > 0) schema.required = required;
  return schema;
}

function checkSchemaValue(schema, value, path) {
  if (!schema || typeof schema !== 'object') return [];
  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.filter((b) => checkSchemaValue(b, value, path).length === 0).length;
    return matched === 1 ? [] : [`参数 ${path} 必须匹配且仅匹配一个 oneOf 分支`];
  }
  const errors = [];
  const type = schema.type;
  if (type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [`参数 ${path} 应为 object`];
    for (const r of schema.required || []) {
      if (value[r] === undefined || value[r] === null || value[r] === '') errors.push(`缺少必填参数：${r}`);
    }
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      if (value[k] !== undefined) errors.push(...checkSchemaValue(sub, value[k], `${path}.${k}`));
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(schema.properties || {}, k)) errors.push(`参数 ${path}.${k} 不在允许字段中`);
      }
    }
    return errors;
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return [`参数 ${path} 应为 array`];
    if (schema.items) {
      value.forEach((v, i) => errors.push(...checkSchemaValue(schema.items, v, `${path}[${i}]`)));
    }
    return errors;
  }
  if (value === undefined || value === null || value === '') return errors;
  if (type === 'string' && typeof value !== 'string') errors.push(`参数 ${path} 应为 string`);
  else if ((type === 'number' || type === 'integer') && (typeof value !== 'number' || (type === 'integer' && !Number.isInteger(value)))) errors.push(`参数 ${path} 应为 ${type}`);
  else if (type === 'boolean' && typeof value !== 'boolean') errors.push(`参数 ${path} 应为 boolean`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) errors.push(`参数 ${path} 不在允许的枚举值中`);
  return errors;
}

/**
 * 构造工具定义（兜底路径与宿主 defineTool 同构）。
 * @returns {object} 可直接交给 ctx.tools.register 的定义
 */
export function defineTool(tool) {
  const rawParams = tool.parameters || {};
  const parameters = parametersToJsonSchema(rawParams);
  const rawOutputSchema = tool.output && tool.output.schema ? tool.output.schema : { type: 'json' };
  const outputSchema = valueSpecToJsonSchema(rawOutputSchema);
  const rawRender = tool.output && typeof tool.output.render === 'function'
    ? tool.output.render
    : (_a, v) => [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v === undefined ? {} : v) }];
  const rawPresentationMeta = tool.output && typeof tool.output.presentationMeta === 'function'
    ? tool.output.presentationMeta
    : null;
  return {
    name: tool.name,
    description: tool.description || '',
    parameters,
    output: {
      schema: outputSchema,
      render(args, value) {
        return rawRender(args, value);
      },
      ...(rawPresentationMeta ? {
        presentationMeta(args, value) {
          return rawPresentationMeta(args, value);
        },
      } : {}),
    },
    async execute(args, exec) {
      const errors = checkSchemaValue(parameters, args || {}, '');
      if (errors.length > 0) {
        throw new Error(`参数不合法：${errors.join('；')}`);
      }
      return tool.execute(args || {}, exec);
    },
  };
}
