import type { Prettify } from '../core/types.ts';
import { coercePrimitiveBySchema, type JsonSchemaLike } from './coerce.ts';
import type {
  StandardSchemaV1,
  StandardSchemaV1Issue,
} from './standard-schema.ts';

export interface ZeeSchema<Output = unknown, Optional extends boolean = false>
  extends StandardSchemaV1<Output, Output>,
    JsonSchemaLike {
  readonly static: Output;
  readonly ['~zeeOptional']?: Optional;
  readonly default?: Output;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly format?: 'email' | 'uuid' | 'url' | 'date-time' | (string & {});
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly multipleOf?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly additionalProperties?: boolean | ZeeSchema<any, any>;
}

type OptionalKeys<Props extends Record<string, ZeeSchema<any, any>>> = {
  [K in keyof Props]: Props[K] extends ZeeSchema<any, true> ? K : never;
}[keyof Props];

type RequiredKeys<Props extends Record<string, ZeeSchema<any, any>>> = Exclude<
  keyof Props,
  OptionalKeys<Props>
>;

type InferObjectProps<Props extends Record<string, ZeeSchema<any, any>>> = Prettify<
  { [K in RequiredKeys<Props>]: Props[K]['static'] } & {
    [K in OptionalKeys<Props>]?: Props[K]['static'];
  }
>;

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

export interface CompiledSchemaCheck {
  validate(value: unknown, path: (string | number)[], issues: StandardSchemaV1Issue[]): unknown;
}

/**
 * Compiles any JSON Schema / TypeBox / Zee `t` schema once at startup
 * into a fast validator closure.
 */
export function compileJsonSchema(
  rawSchema: JsonSchemaLike,
  options: { coerce?: boolean; stripAdditional?: boolean } = {}
): CompiledSchemaCheck {
  const isOptional = Boolean(rawSchema['~zeeOptional']);
  const schema = rawSchema['~zeeInner'] ?? rawSchema;
  const coerce = options.coerce ?? false;
  const stripAdditional = options.stripAdditional ?? false;
  const wrapOptional = (inner: CompiledSchemaCheck): CompiledSchemaCheck => {
    if (!isOptional) return inner;
    return {
      validate(value, path, issues) {
        if (value === undefined) {
          return 'default' in schema ? schema.default : undefined;
        }
        return inner.validate(value, path, issues);
      },
    };
  };

  if ('const' in schema) {
    const expected = schema.const;
    return wrapOptional({
      validate(value, path, issues) {
        if (value === undefined && 'default' in (schema as ZeeSchema)) {
          return (schema as ZeeSchema).default;
        }
        if (value !== expected) {
          issues.push({
            path,
            message: `Expected literal ${JSON.stringify(expected)}`,
          });
        }
        return value;
      },
    });
  }

  if (Array.isArray(schema.enum)) {
    const allowed = new Set(schema.enum);
    return wrapOptional({
      validate(value, path, issues) {
        if (value === undefined && 'default' in (schema as ZeeSchema)) {
          return (schema as ZeeSchema).default;
        }
        if (!allowed.has(value)) {
          issues.push({
            path,
            message: `Expected one of ${schema.enum!.map((v) => JSON.stringify(v)).join(', ')}`,
          });
        }
        return value;
      },
    });
  }

  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const branches = (schema.anyOf ?? schema.oneOf)!;
    const compiledBranches = branches.map((b) => compileJsonSchema(b, options));
    return wrapOptional({
      validate(value, path, issues) {
        if (value === undefined && 'default' in (schema as ZeeSchema)) {
          return (schema as ZeeSchema).default;
        }
        const coerced = coerce ? coercePrimitiveBySchema(value, schema) : value;
        for (let i = 0; i < compiledBranches.length; i++) {
          const branchIssues: StandardSchemaV1Issue[] = [];
          const out = compiledBranches[i]!.validate(coerced, path, branchIssues);
          if (branchIssues.length === 0) return out;
        }
        issues.push({ path, message: 'Value did not match any union variant' });
        return value;
      },
    });
  }

  if (Array.isArray(schema.allOf)) {
    const compiledAll = schema.allOf.map((b) => compileJsonSchema(b, options));
    return wrapOptional({
      validate(value, path, issues) {
        let current = value;
        for (let i = 0; i < compiledAll.length; i++) {
          current = compiledAll[i]!.validate(current, path, issues);
        }
        return current;
      },
    });
  }

  const schemaType = schema.type;

  if (schemaType === 'string') {
    const s = schema as ZeeSchema<string>;
    const regex = s.pattern ? new RegExp(s.pattern) : null;
    return wrapOptional({
      validate(value, path, issues) {
        if (value === undefined && s.default !== undefined) return s.default;
        if (typeof value !== 'string') {
          issues.push({ path, message: 'Expected string' });
          return value;
        }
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
          issues.push({ path, message: `String does not match pattern ${s.pattern}` });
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
        return value;
      },
    });
  }

  if (schemaType === 'number' || schemaType === 'integer') {
    const s = schema as ZeeSchema<number>;
    const isInt = schemaType === 'integer';
    const shouldCoerce = coerce || schema['~zeeCoerce'] === 'number';
    return wrapOptional({
      validate(value, path, issues) {
        if (value === undefined && s.default !== undefined) return s.default;
        const val = shouldCoerce ? coercePrimitiveBySchema(value, schema) : value;
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          issues.push({
            path,
            message: isInt ? 'Expected integer' : 'Expected number',
          });
          return value;
        }
        if (isInt && !Number.isInteger(val)) {
          issues.push({ path, message: 'Expected integer' });
        }
        if (s.minimum !== undefined && val < s.minimum) {
          issues.push({ path, message: `Number must be >= ${s.minimum}` });
        }
        if (s.maximum !== undefined && val > s.maximum) {
          issues.push({ path, message: `Number must be <= ${s.maximum}` });
        }
        if (s.exclusiveMinimum !== undefined && val <= s.exclusiveMinimum) {
          issues.push({ path, message: `Number must be > ${s.exclusiveMinimum}` });
        }
        if (s.exclusiveMaximum !== undefined && val >= s.exclusiveMaximum) {
          issues.push({ path, message: `Number must be < ${s.exclusiveMaximum}` });
        }
        if (s.multipleOf !== undefined && val % s.multipleOf !== 0) {
          issues.push({ path, message: `Number must be a multiple of ${s.multipleOf}` });
        }
        return val;
      },
    });
  }

  if (schemaType === 'boolean') {
    const s = schema as ZeeSchema<boolean>;
    const shouldCoerce = coerce || schema['~zeeCoerce'] === 'boolean';
    return wrapOptional({
      validate(value, path, issues) {
        if (value === undefined && s.default !== undefined) return s.default;
        const val = shouldCoerce ? coercePrimitiveBySchema(value, schema) : value;
        if (typeof val !== 'boolean') {
          issues.push({ path, message: 'Expected boolean' });
          return value;
        }
        return val;
      },
    });
  }

  if (schemaType === 'null') {
    return wrapOptional({
      validate(value, path, issues) {
        if (value !== null) issues.push({ path, message: 'Expected null' });
        return value;
      },
    });
  }

  if (schemaType === 'array') {
    const s = schema as ZeeSchema<unknown[]>;
    const itemCheck = schema.items ? compileJsonSchema(schema.items, options) : null;
    return wrapOptional({
      validate(value, path, issues) {
        if (value === undefined && s.default !== undefined) return s.default;
        const arr = coerce && !Array.isArray(value) && value !== undefined ? [value] : value;
        if (!Array.isArray(arr)) {
          issues.push({ path, message: 'Expected array' });
          return value;
        }
        if (s.minItems !== undefined && arr.length < s.minItems) {
          issues.push({ path, message: `Array must have >= ${s.minItems} items` });
        }
        if (s.maxItems !== undefined && arr.length > s.maxItems) {
          issues.push({ path, message: `Array must have <= ${s.maxItems} items` });
        }
        if (!itemCheck) return arr;
        const out = new Array(arr.length);
        for (let i = 0; i < arr.length; i++) {
          out[i] = itemCheck.validate(arr[i], [...path, i], issues);
        }
        return out;
      },
    });
  }

  if (schemaType === 'object') {
    const s = schema as ZeeSchema<Record<string, unknown>>;
    const props = schema.properties ?? {};
    const propKeys = Object.keys(props);
    const compiledProps = propKeys.map((key) => ({
      key,
      schema: props[key]!,
      required:
        Array.isArray(schema.required) &&
        schema.required.includes(key) &&
        !props[key]!['~zeeOptional'],
      check: compileJsonSchema(props[key]!, options),
    }));
    const knownKeys = new Set(propKeys);
    const additionalPropSchema =
      typeof s.additionalProperties === 'object' && s.additionalProperties !== null
        ? compileJsonSchema(s.additionalProperties, options)
        : null;
    const allowAdditional = s.additionalProperties !== false && !stripAdditional;

    return wrapOptional({
      validate(value, path, issues) {
        if (value === undefined && s.default !== undefined) return s.default;
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          issues.push({ path, message: 'Expected object' });
          return value;
        }
        const input = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};

        for (let i = 0; i < compiledProps.length; i++) {
          const prop = compiledProps[i]!;
          const rawVal = input[prop.key];
          if (rawVal === undefined) {
            if ('default' in prop.schema) {
              out[prop.key] = (prop.schema as ZeeSchema).default;
            } else if (prop.required) {
              issues.push({
                path: [...path, prop.key],
                message: `Missing required property "${prop.key}"`,
              });
            }
          } else {
            out[prop.key] = prop.check.validate(
              rawVal,
              [...path, prop.key],
              issues
            );
          }
        }

        const inputKeys = Object.keys(input);
        for (let i = 0; i < inputKeys.length; i++) {
          const k = inputKeys[i]!;
          if (knownKeys.has(k) || k === '__proto__' || k === 'constructor' || k === 'prototype') {
            continue;
          }
          if (additionalPropSchema) {
            out[k] = additionalPropSchema.validate(input[k], [...path, k], issues);
          } else if (allowAdditional) {
            out[k] = input[k];
          } else if (s.additionalProperties === false && !stripAdditional) {
            issues.push({
              path: [...path, k],
              message: `Unexpected property "${k}"`,
            });
          }
        }

        return out;
      },
    });
  }

  return {
    validate(value) {
      return value;
    },
  };
}

function attachStandardProtocol<T, Opt extends boolean = false>(
  schemaObj: object
): ZeeSchema<T, Opt> {
  let compiled: CompiledSchemaCheck | null = null;
  const standard: StandardSchemaV1<T, T>['~standard'] = {
    version: 1,
    vendor: 'zee',
    validate(value: unknown) {
      if (!compiled) {
        compiled = compileJsonSchema(schemaObj as JsonSchemaLike);
      }
      const issues: StandardSchemaV1Issue[] = [];
      const out = compiled.validate(value, [], issues);
      if (issues.length > 0) return { issues };
      return { value: out as T };
    },
  };

  Object.defineProperty(schemaObj, '~standard', {
    value: standard,
    enumerable: false,
    configurable: true,
  });

  return schemaObj as unknown as ZeeSchema<T, Opt>;
}

export interface StringOptions {
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: 'email' | 'uuid' | 'url' | 'date-time' | (string & {});
  default?: string;
}

export interface NumberOptions {
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  default?: number;
}

export interface ArrayOptions {
  minItems?: number;
  maxItems?: number;
  default?: unknown[];
}

export interface ObjectOptions {
  additionalProperties?: boolean;
}

/**
 * Zee's built-in zero-dependency schema builder.
 * Emits standard JSON Schema + Standard Schema V1 (`~standard`).
 */
export const t = {
  String(options: StringOptions = {}): ZeeSchema<string> {
    return attachStandardProtocol<string>({ type: 'string', ...options });
  },

  Number(options: NumberOptions = {}): ZeeSchema<number> {
    return attachStandardProtocol<number>({ type: 'number', ...options });
  },

  Integer(options: NumberOptions = {}): ZeeSchema<number> {
    return attachStandardProtocol<number>({ type: 'integer', ...options });
  },

  Numeric(options: NumberOptions = {}): ZeeSchema<number> {
    return attachStandardProtocol<number>({
      type: 'number',
      '~zeeCoerce': 'number',
      ...options,
    });
  },

  Boolean(options: { default?: boolean } = {}): ZeeSchema<boolean> {
    return attachStandardProtocol<boolean>({ type: 'boolean', ...options });
  },

  BooleanString(options: { default?: boolean } = {}): ZeeSchema<boolean> {
    return attachStandardProtocol<boolean>({
      type: 'boolean',
      '~zeeCoerce': 'boolean',
      ...options,
    });
  },

  Literal<const V extends string | number | boolean | null>(
    value: V
  ): ZeeSchema<V> {
    return attachStandardProtocol<V>({ const: value });
  },

  Enum<const T extends Record<string, string | number>>(
    enumObj: T
  ): ZeeSchema<T[keyof T]> {
    const values = Object.keys(enumObj)
      .filter((k) => Number.isNaN(Number(k)))
      .map((k) => enumObj[k]!);
    return attachStandardProtocol<T[keyof T]>({ enum: values });
  },

  Array<Item extends ZeeSchema<any, any>>(
    items: Item,
    options: ArrayOptions = {}
  ): ZeeSchema<Item['static'][]> {
    return attachStandardProtocol<Item['static'][]>({
      type: 'array',
      items,
      ...options,
    });
  },

  Object<Props extends Record<string, ZeeSchema<any, any>>>(
    properties: Props,
    options: ObjectOptions = {}
  ): ZeeSchema<InferObjectProps<Props>> {
    const required = Object.keys(properties).filter(
      (key) => !properties[key]!['~zeeOptional']
    );
    return attachStandardProtocol<InferObjectProps<Props>>({
      type: 'object',
      properties,
      required,
      additionalProperties: options.additionalProperties ?? false,
    });
  },

  Optional<S extends ZeeSchema<any, any>>(
    schema: S
  ): ZeeSchema<S['static'] | undefined, true> {
    return attachStandardProtocol<S['static'] | undefined, true>({
      ...schema,
      '~zeeOptional': true,
      '~zeeInner': schema,
    });
  },

  Nullable<S extends ZeeSchema<any, any>>(
    schema: S
  ): ZeeSchema<S['static'] | null> {
    return attachStandardProtocol<S['static'] | null>({
      anyOf: [schema, { type: 'null' }],
    });
  },

  Union<Schemas extends readonly ZeeSchema<any, any>[]>(
    schemas: [...Schemas]
  ): ZeeSchema<Schemas[number]['static']> {
    return attachStandardProtocol<Schemas[number]['static']>({
      anyOf: schemas,
    });
  },

  Record<Value extends ZeeSchema<any, any>>(
    valueSchema: Value
  ): ZeeSchema<Record<string, Value['static']>> {
    return attachStandardProtocol<Record<string, Value['static']>>({
      type: 'object',
      properties: {},
      additionalProperties: valueSchema,
    });
  },

  Any(): ZeeSchema<any> {
    return attachStandardProtocol<any>({});
  },

  Unknown(): ZeeSchema<unknown> {
    return attachStandardProtocol<unknown>({});
  },
};
