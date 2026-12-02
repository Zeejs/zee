/**
 * Schema-driven safe string coercion for HTTP text transport targets
 * (`query`, `params`, `headers`, `cookie`).
 * Never mutates the raw input object when coercion occurs.
 */

export interface JsonSchemaLike {
  type?: string;
  properties?: Record<string, JsonSchemaLike>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchemaLike;
  default?: unknown;
  items?: JsonSchemaLike;
  anyOf?: JsonSchemaLike[];
  oneOf?: JsonSchemaLike[];
  allOf?: JsonSchemaLike[];
  const?: unknown;
  enum?: unknown[];
  ['~zeeOptional']?: boolean;
  ['~zeeInner']?: JsonSchemaLike;
  ['~zeeCoerce']?: 'number' | 'boolean';
}

const NUMERIC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function coercePrimitiveBySchema(
  value: unknown,
  schema: JsonSchemaLike
): unknown {
  const effective = schema['~zeeInner'] ?? schema;

  if (effective.anyOf || effective.oneOf) {
    const branches = effective.anyOf ?? effective.oneOf ?? [];
    for (let i = 0; i < branches.length; i++) {
      const b = branches[i]!;
      if (b.type === 'number' || b.type === 'integer' || b['~zeeCoerce'] === 'number') {
        const coerced = coercePrimitiveBySchema(value, b);
        if (typeof coerced === 'number') return coerced;
      }
      if (b.type === 'boolean' || b['~zeeCoerce'] === 'boolean') {
        const coerced = coercePrimitiveBySchema(value, b);
        if (typeof coerced === 'boolean') return coerced;
      }
    }
    return value;
  }

  if (effective.type === 'array' && effective.items) {
    if (Array.isArray(value)) {
      return value.map((item) => coercePrimitiveBySchema(item, effective.items!));
    }
    if (value !== undefined) {
      return [coercePrimitiveBySchema(value, effective.items)];
    }
    return value;
  }

  if (
    effective.type === 'number' ||
    effective.type === 'integer' ||
    effective['~zeeCoerce'] === 'number'
  ) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0 && NUMERIC_RE.test(trimmed)) {
        const n = Number(trimmed);
        if (Number.isFinite(n)) return n;
      }
    }
    return value;
  }

  if (effective.type === 'boolean' || effective['~zeeCoerce'] === 'boolean') {
    if (typeof value === 'string') {
      const lower = value.trim().toLowerCase();
      if (lower === 'true' || lower === '1') return true;
      if (lower === 'false' || lower === '0') return false;
    }
    return value;
  }

  if (effective.type === 'object' && effective.properties && value && typeof value === 'object') {
    const input = value as Record<string, unknown>;
    const out: Record<string, unknown> = Object.assign(Object.create(null), input);
    const props = effective.properties;
    const keys = Object.keys(props);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (key in input && input[key] !== undefined) {
        out[key] = coercePrimitiveBySchema(input[key], props[key]!);
      }
    }
    return out;
  }

  return value;
}
