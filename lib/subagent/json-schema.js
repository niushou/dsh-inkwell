/**
 * 极简 JSON Schema 子集校验器（零依赖，与 DSH outputSchema 常用字段对齐）。
 *
 * 支持：type（字符串或数组）、required、properties、enum、items、minimum、maximum、
 * additionalProperties（boolean 或 schema）、minLength/maxLength、minItems/maxItems。
 * 返回错误字符串数组，空数组表示通过。
 */
import { isDeepStrictEqual } from 'node:util';

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function matchesType(value, type) {
  switch (type) {
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return true;
  }
}

export function validateJsonSchema(value, schema, pathLabel = '$') {
  if (schema === true || schema === undefined || schema === null) return [];
  if (schema === false) return [`${pathLabel} 不允许出现`];
  if (typeof schema !== 'object' || Array.isArray(schema)) return [];

  const errors = [];
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      errors.push(`${pathLabel} 类型应为 ${types.join(' 或 ')}，实际为 ${typeOf(value)}`);
      return errors;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((e) => isDeepStrictEqual(e, value))) {
    errors.push(`${pathLabel} 取值必须属于枚举 [${schema.enum.map((e) => JSON.stringify(e)).join(', ')}]`);
  }

  if (typeof value === 'string') {
    if (Number.isInteger(schema.minLength) && value.length < schema.minLength) {
      errors.push(`${pathLabel} 长度不得小于 ${schema.minLength}`);
    }
    if (Number.isInteger(schema.maxLength) && value.length > schema.maxLength) {
      errors.push(`${pathLabel} 长度不得大于 ${schema.maxLength}`);
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${pathLabel} 不得小于 ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${pathLabel} 不得大于 ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) {
      errors.push(`${pathLabel} 元素数不得少于 ${schema.minItems}`);
    }
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) {
      errors.push(`${pathLabel} 元素数不得多于 ${schema.maxItems}`);
    }
    if (Array.isArray(schema.items)) {
      value.forEach((item, idx) => {
        if (schema.items[idx] !== undefined) {
          errors.push(...validateJsonSchema(item, schema.items[idx], `${pathLabel}[${idx}]`));
        }
      });
    } else if (schema.items !== undefined) {
      value.forEach((item, idx) => {
        errors.push(...validateJsonSchema(item, schema.items, `${pathLabel}[${idx}]`));
      });
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!(key in value) || value[key] === undefined) {
          errors.push(`${pathLabel} 缺少必填字段 ${key}`);
        }
      }
    }
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const [key, propSchema] of Object.entries(props)) {
      if (key in value && value[key] !== undefined) {
        errors.push(...validateJsonSchema(value[key], propSchema, `${pathLabel}.${key}`));
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) errors.push(`${pathLabel} 存在未声明字段 ${key}`);
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const key of Object.keys(value)) {
        if (!(key in props)) errors.push(...validateJsonSchema(value[key], schema.additionalProperties, `${pathLabel}.${key}`));
      }
    }
  }

  return errors;
}
