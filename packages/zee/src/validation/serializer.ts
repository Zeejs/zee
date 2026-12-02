import { ValidationError, type ValidationIssue } from '../core/error.ts';
import type { JsonSchemaLike } from './coerce.ts';
import {
  isStandardSchema,
  type StandardSchemaV1Issue,
} from './standard-schema.ts';
import type { ZeeSchema } from './t.ts';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_DATE_TIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isValidUrl(val: string): boolean {
  try {
    new URL(val);
    return true;
  } catch {
    return false;
  }
}

/**
 * Fast CSP-safe JSON string serializer.
 * Scans for control chars, quotes, backslashes, or UTF-16 surrogates;
 * falls back to `JSON.stringify` only when escaping is required.
 */
export function serializeJsonStringFast(str: string): string {
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (
      code < 32 ||
      code === 34 ||
      code === 92 ||
      (code >= 0xd800 && code <= 0xdfff)
    ) {
      return JSON.stringify(str);
    }
  }
  return '"' + str + '"';
}

export type CompiledJsonSerializerFn = (value: unknown) => string;

interface CompiledSerializerNode {
  serialize(value: unknown): string | undefined;
  validateAndSerialize(
    value: unknown,
    path: (string | number)[],
    issues: StandardSchemaV1Issue[]
  ): string | undefined;
}

function isDangerousKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function serializeDynamicValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'string') return serializeJsonStringFast(value as string);
  if (t === 'number') {
    return Number.isFinite(value as number) ? String(value) : 'null';
  }
  if (t === 'boolean') return value ? 'true' : 'false';
  return JSON.stringify(value);
}

function compileSerializerNode(rawSchema: JsonSchemaLike): CompiledSerializerNode {
  const isOptional = Boolean(rawSchema['~zeeOptional']);
  const schema = rawSchema['~zeeInner'] ?? rawSchema;
  const hasDefault = 'default' in schema;
  const defaultVal = (schema as ZeeSchema).default;
  const defaultJson =
    hasDefault && defaultVal !== undefined
      ? serializeDynamicValue(defaultVal)
      : undefined;

  const wrapOptional = (inner: CompiledSerializerNode): CompiledSerializerNode => {
    if (!isOptional) return inner;
    return {
      serialize(value) {
        if (value === undefined) return defaultJson;
        return inner.serialize(value);
      },
      validateAndSerialize(value, path, issues) {
        if (value === undefined) return defaultJson;
        return inner.validateAndSerialize(value, path, issues);
      },
    };
  };

  if ('const' in schema) {
    const expected = schema.const;
    const expectedJson = serializeDynamicValue(expected);
    const expectedLabel = JSON.stringify(expected);
    return wrapOptional({
      serialize(value) {
        if (value === undefined && hasDefault) return defaultJson;
        if (value === expected) return expectedJson;
        return serializeDynamicValue(value);
      },
      validateAndSerialize(value, path, issues) {
        if (value === undefined && hasDefault) return defaultJson;
        if (value !== expected) {
          issues.push({
            path,
            message: `Expected literal ${expectedLabel}`,
          });
          return undefined;
        }
        return expectedJson;
      },
    });
  }

  if (Array.isArray(schema.enum)) {
    const allowed = new Set(schema.enum);
    const preSerialized = new Map<unknown, string>();
    for (let i = 0; i < schema.enum.length; i++) {
      const item = schema.enum[i];
      const s = serializeDynamicValue(item);
      if (s !== undefined) preSerialized.set(item, s);
    }
    const allowedLabel = schema.enum.map((v) => JSON.stringify(v)).join(', ');
    return wrapOptional({
      serialize(value) {
        if (value === undefined && hasDefault) return defaultJson;
        return preSerialized.get(value) ?? serializeDynamicValue(value);
      },
      validateAndSerialize(value, path, issues) {
        if (value === undefined && hasDefault) return defaultJson;
        if (!allowed.has(value)) {
          issues.push({
            path,
            message: `Expected one of ${allowedLabel}`,
          });
          return undefined;
        }
        return preSerialized.get(value) ?? serializeDynamicValue(value);
      },
    });
  }

  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const branches = (schema.anyOf ?? schema.oneOf)!;
    const compiledBranches = branches.map((b) => compileSerializerNode(b));
    const isNullableTwoBranch =
      branches.length === 2 &&
      (branches[1]?.type === 'null' || branches[0]?.type === 'null');
    const nonNullBranch =
      isNullableTwoBranch
        ? branches[0]?.type === 'null'
          ? compiledBranches[1]!
          : compiledBranches[0]!
        : null;

    if (nonNullBranch !== null) {
      return wrapOptional({
        serialize(value) {
          if (value === undefined && hasDefault) return defaultJson;
          if (value === null) return 'null';
          return nonNullBranch.serialize(value);
        },
        validateAndSerialize(value, path, issues) {
          if (value === undefined && hasDefault) return defaultJson;
          if (value === null) return 'null';
          return nonNullBranch.validateAndSerialize(value, path, issues);
        },
      });
    }

    return wrapOptional({
      serialize(value) {
        if (value === undefined && hasDefault) return defaultJson;
        for (let i = 0; i < compiledBranches.length; i++) {
          const branchIssues: StandardSchemaV1Issue[] = [];
          const out = compiledBranches[i]!.validateAndSerialize(
            value,
            [],
            branchIssues
          );
          if (branchIssues.length === 0) return out;
        }
        return serializeDynamicValue(value);
      },
      validateAndSerialize(value, path, issues) {
        if (value === undefined && hasDefault) return defaultJson;
        for (let i = 0; i < compiledBranches.length; i++) {
          const branchIssues: StandardSchemaV1Issue[] = [];
          const out = compiledBranches[i]!.validateAndSerialize(
            value,
            path,
            branchIssues
          );
          if (branchIssues.length === 0) return out;
        }
        issues.push({ path, message: 'Value did not match any union variant' });
        return undefined;
      },
    });
  }

  if (Array.isArray(schema.allOf)) {
    return wrapOptional({
      serialize: serializeDynamicValue,
      validateAndSerialize(value) {
        return serializeDynamicValue(value);
      },
    });
  }

  const schemaType = schema.type;

  if (schemaType === 'string') {
    const s = schema as ZeeSchema<string>;
    const regex = s.pattern ? new RegExp(s.pattern) : null;
    const hasBounds =
      s.minLength !== undefined ||
      s.maxLength !== undefined ||
      regex !== null ||
      s.format !== undefined;

    return wrapOptional({
      serialize(value) {
        if (value === undefined && defaultJson !== undefined) return defaultJson;
        if (typeof value === 'string') return serializeJsonStringFast(value);
        return serializeDynamicValue(value);
      },
      validateAndSerialize(value, path, issues) {
        if (value === undefined && defaultJson !== undefined) return defaultJson;
        if (typeof value !== 'string') {
          issues.push({ path, message: 'Expected string' });
          return undefined;
        }
        if (hasBounds) {
          if (s.minLength !== undefined && value.length < s.minLength) {
            issues.push({
              path,
              message: `String length must be >= ${s.minLength}`,
            });
          }
          if (s.maxLength !== undefined && value.length > s.maxLength) {
            issues.push({
              path,
              message: `String length must be <= ${s.maxLength}`,
            });
          }
          if (regex && !regex.test(value)) {
            issues.push({
              path,
              message: `String does not match pattern ${s.pattern}`,
            });
          }
          if (s.format) {
            if (s.format === 'email' && !EMAIL_RE.test(value)) {
              issues.push({ path, message: 'Expected valid email address' });
            } else if (s.format === 'uuid' && !UUID_RE.test(value)) {
              issues.push({ path, message: 'Expected valid UUID' });
            } else if (s.format === 'url' && !isValidUrl(value)) {
              issues.push({ path, message: 'Expected valid URL' });
            } else if (s.format === 'date-time' && !ISO_DATE_TIME_RE.test(value)) {
              issues.push({ path, message: 'Expected valid ISO 8601 date-time' });
            }
          }
        }
        return serializeJsonStringFast(value);
      },
    });
  }

  if (schemaType === 'number' || schemaType === 'integer') {
    const s = schema as ZeeSchema<number>;
    const isInt = schemaType === 'integer';
    const hasBounds =
      s.minimum !== undefined ||
      s.maximum !== undefined ||
      s.exclusiveMinimum !== undefined ||
      s.exclusiveMaximum !== undefined ||
      s.multipleOf !== undefined;

    return wrapOptional({
      serialize(value) {
        if (value === undefined && defaultJson !== undefined) return defaultJson;
        if (typeof value === 'number') {
          return Number.isFinite(value) ? String(value) : 'null';
        }
        return serializeDynamicValue(value);
      },
      validateAndSerialize(value, path, issues) {
        if (value === undefined && defaultJson !== undefined) return defaultJson;
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          issues.push({
            path,
            message: isInt ? 'Expected integer' : 'Expected number',
          });
          return undefined;
        }
        if (isInt && !Number.isInteger(value)) {
          issues.push({ path, message: 'Expected integer' });
        }
        if (hasBounds) {
          if (s.minimum !== undefined && value < s.minimum) {
            issues.push({ path, message: `Number must be >= ${s.minimum}` });
          }
          if (s.maximum !== undefined && value > s.maximum) {
            issues.push({ path, message: `Number must be <= ${s.maximum}` });
          }
          if (s.exclusiveMinimum !== undefined && value <= s.exclusiveMinimum) {
            issues.push({
              path,
              message: `Number must be > ${s.exclusiveMinimum}`,
            });
          }
          if (s.exclusiveMaximum !== undefined && value >= s.exclusiveMaximum) {
            issues.push({
              path,
              message: `Number must be < ${s.exclusiveMaximum}`,
            });
          }
          if (s.multipleOf !== undefined && value % s.multipleOf !== 0) {
            issues.push({
              path,
              message: `Number must be a multiple of ${s.multipleOf}`,
            });
          }
        }
        return String(value);
      },
    });
  }

  if (schemaType === 'boolean') {
    return wrapOptional({
      serialize(value) {
        if (value === undefined && defaultJson !== undefined) return defaultJson;
        if (typeof value === 'boolean') return value ? 'true' : 'false';
        return serializeDynamicValue(value);
      },
      validateAndSerialize(value, path, issues) {
        if (value === undefined && defaultJson !== undefined) return defaultJson;
        if (typeof value !== 'boolean') {
          issues.push({ path, message: 'Expected boolean' });
          return undefined;
        }
        return value ? 'true' : 'false';
      },
    });
  }

  if (schemaType === 'null') {
    return wrapOptional({
      serialize(value) {
        return value === null ? 'null' : serializeDynamicValue(value);
      },
      validateAndSerialize(value, path, issues) {
        if (value !== null) {
          issues.push({ path, message: 'Expected null' });
          return undefined;
        }
        return 'null';
      },
    });
  }

  if (schemaType === 'array') {
    const s = schema as ZeeSchema<unknown[]>;
    const itemNode = schema.items ? compileSerializerNode(schema.items) : null;
    const minItems = s.minItems;
    const maxItems = s.maxItems;

    return wrapOptional({
      serialize(value) {
        if (value === undefined && defaultJson !== undefined) return defaultJson;
        if (!Array.isArray(value)) return serializeDynamicValue(value);
        const len = value.length;
        if (len === 0) return '[]';
        if (!itemNode) return JSON.stringify(value);
        let out = '[';
        for (let i = 0; i < len; i++) {
          if (i > 0) out += ',';
          const serialized = itemNode.serialize(value[i]);
          out += serialized !== undefined ? serialized : 'null';
        }
        return out + ']';
      },
      validateAndSerialize(value, path, issues) {
        if (value === undefined && defaultJson !== undefined) return defaultJson;
        if (!Array.isArray(value)) {
          issues.push({ path, message: 'Expected array' });
          return undefined;
        }
        const len = value.length;
        if (minItems !== undefined && len < minItems) {
          issues.push({
            path,
            message: `Array must have >= ${minItems} items`,
          });
        }
        if (maxItems !== undefined && len > maxItems) {
          issues.push({
            path,
            message: `Array must have <= ${maxItems} items`,
          });
        }
        if (len === 0) return '[]';
        if (!itemNode) return JSON.stringify(value);
        let out = '[';
        for (let i = 0; i < len; i++) {
          if (i > 0) out += ',';
          const serialized = itemNode.validateAndSerialize(
            value[i],
            [...path, i],
            issues
          );
          out += serialized !== undefined ? serialized : 'null';
        }
        return out + ']';
      },
    });
  }

  if (schemaType === 'object') {
    const s = schema as ZeeSchema<Record<string, unknown>>;
    const props = schema.properties ?? {};
    const propKeys = Object.keys(props).filter((k) => !isDangerousKey(k));
    const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
    const compiledProps = propKeys.map((key) => {
      const propSchema = props[key]!;
      const inner = propSchema['~zeeInner'] ?? propSchema;
      const propHasDefault = 'default' in inner;
      const propDefault = propHasDefault ? (inner as ZeeSchema).default : undefined;
      return {
        key,
        keyPrefix: serializeJsonStringFast(key) + ':',
        required: requiredSet.has(key) && !propSchema['~zeeOptional'],
        hasDefault: propHasDefault,
        defaultJson:
          propHasDefault && propDefault !== undefined
            ? serializeDynamicValue(propDefault)
            : undefined,
        node: compileSerializerNode(propSchema),
      };
    });
    const knownKeys = new Set(propKeys);
    const additionalPropNode =
      typeof s.additionalProperties === 'object' && s.additionalProperties !== null
        ? compileSerializerNode(s.additionalProperties)
        : null;
    const propCount = compiledProps.length;

    return wrapOptional({
      serialize(value) {
        if (value === undefined && defaultJson !== undefined) return defaultJson;
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          return serializeDynamicValue(value);
        }
        const input = value as Record<string, unknown>;
        let out = '{';
        let wrote = false;

        for (let i = 0; i < propCount; i++) {
          const prop = compiledProps[i]!;
          const rawVal = input[prop.key];
          if (rawVal === undefined) {
            if (prop.defaultJson !== undefined) {
              out += (wrote ? ',' : '') + prop.keyPrefix + prop.defaultJson;
              wrote = true;
            }
            continue;
          }
          const serVal = prop.node.serialize(rawVal);
          if (serVal !== undefined) {
            out += (wrote ? ',' : '') + prop.keyPrefix + serVal;
            wrote = true;
          }
        }

        if (additionalPropNode !== null) {
          const inputKeys = Object.keys(input);
          for (let i = 0; i < inputKeys.length; i++) {
            const k = inputKeys[i]!;
            if (knownKeys.has(k) || isDangerousKey(k)) continue;
            const rawVal = input[k];
            if (rawVal === undefined) continue;
            const serVal = additionalPropNode.serialize(rawVal);
            if (serVal !== undefined) {
              out += (wrote ? ',' : '') + serializeJsonStringFast(k) + ':' + serVal;
              wrote = true;
            }
          }
        }

        return out + '}';
      },
      validateAndSerialize(value, path, issues) {
        if (value === undefined && defaultJson !== undefined) return defaultJson;
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          issues.push({ path, message: 'Expected object' });
          return undefined;
        }
        const input = value as Record<string, unknown>;
        let out = '{';
        let wrote = false;

        for (let i = 0; i < propCount; i++) {
          const prop = compiledProps[i]!;
          const rawVal = input[prop.key];
          if (rawVal === undefined) {
            if (prop.hasDefault) {
              if (prop.defaultJson !== undefined) {
                out += (wrote ? ',' : '') + prop.keyPrefix + prop.defaultJson;
                wrote = true;
              }
            } else if (prop.required) {
              issues.push({
                path: [...path, prop.key],
                message: `Missing required property "${prop.key}"`,
              });
            }
            continue;
          }
          const serVal = prop.node.validateAndSerialize(
            rawVal,
            [...path, prop.key],
            issues
          );
          if (serVal !== undefined) {
            out += (wrote ? ',' : '') + prop.keyPrefix + serVal;
            wrote = true;
          }
        }

        if (additionalPropNode !== null) {
          const inputKeys = Object.keys(input);
          for (let i = 0; i < inputKeys.length; i++) {
            const k = inputKeys[i]!;
            if (knownKeys.has(k) || isDangerousKey(k)) continue;
            const rawVal = input[k];
            const serVal = additionalPropNode.validateAndSerialize(
              rawVal,
              [...path, k],
              issues
            );
            if (serVal !== undefined) {
              out += (wrote ? ',' : '') + serializeJsonStringFast(k) + ':' + serVal;
              wrote = true;
            }
          }
        }

        return out + '}';
      },
    });
  }

  return {
    serialize: serializeDynamicValue,
    validateAndSerialize(value) {
      return serializeDynamicValue(value);
    },
  };
}

function isGuaranteedJsonSchema(rawSchema: JsonSchemaLike): boolean {
  if (isStandardSchema(rawSchema) && rawSchema['~standard'].vendor !== 'zee') {
    return false;
  }
  const schema = rawSchema['~zeeInner'] ?? rawSchema;
  if (
    schema.type === 'object' ||
    schema.type === 'array' ||
    schema.type === 'number' ||
    schema.type === 'integer' ||
    schema.type === 'boolean'
  ) {
    return true;
  }
  if ('const' in schema) {
    const t = typeof schema.const;
    return t === 'number' || t === 'boolean';
  }
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const branches = (schema.anyOf ?? schema.oneOf)!;
    return branches.length > 0 && branches.every((b) => isGuaranteedJsonSchema(b));
  }
  return false;
}

/**
 * Compiles a CSP-safe closure JSON serializer from a Zee `t` or JSON Schema definition.
 * Does not use `eval` or `new Function`.
 */
export function compileJsonSerializer(
  rawSchema: JsonSchemaLike
): CompiledJsonSerializerFn {
  const node = compileSerializerNode(rawSchema);
  return (value: unknown): string => {
    const out = node.serialize(value);
    return out !== undefined ? out : 'null';
  };
}

/**
 * Compiles a single-pass response validator + CSP-safe JSON serializer for schemas
 * guaranteed to emit JSON responses (`object`, `array`, `number`, `boolean`, or unions thereof).
 * Returns `null` for external Standard Schemas (e.g., Zod) or non-JSON schemas (`t.String`, `t.Null`, `t.Any`).
 */
export function compileResponseValidateSerializer(
  rawSchema: JsonSchemaLike
): CompiledJsonSerializerFn | null {
  if (!isGuaranteedJsonSchema(rawSchema)) return null;
  const node = compileSerializerNode(rawSchema);

  return (value: unknown): string => {
    const issues: StandardSchemaV1Issue[] = [];
    const out = node.validateAndSerialize(value, [], issues);
    if (issues.length > 0) {
      const mapped: ValidationIssue[] = new Array(issues.length);
      for (let i = 0; i < issues.length; i++) {
        const iss = issues[i]!;
        mapped[i] = {
          path: iss.path && iss.path.length > 0 ? '/' + iss.path.join('/') : '/',
          message: iss.message,
        };
      }
      throw new ValidationError('response', mapped);
    }
    return out !== undefined ? out : 'null';
  };
}
