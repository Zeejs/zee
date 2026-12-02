import { ValidationError, type ValidationIssue } from '../core/error.ts';
import type { MaybePromise, ZeeContext } from '../core/types.ts';
import { coercePrimitiveBySchema, type JsonSchemaLike } from './coerce.ts';
import {
  compileStandardValidator,
  isStandardSchema,
  type AnySchema,
  type CompiledValidatorFn,
  type ValidationTarget,
} from './standard-schema.ts';
import { compileJsonSchema } from './t.ts';
import {
  compileResponseValidateSerializer,
  type CompiledJsonSerializerFn,
} from './serializer.ts';

export interface RouteSchemaDefinition {
  body?: AnySchema;
  query?: AnySchema;
  params?: AnySchema;
  headers?: AnySchema;
  cookie?: AnySchema;
  response?: AnySchema | Record<number, AnySchema>;
}

function compileSingleSchema(
  schema: AnySchema,
  target: ValidationTarget,
  options: { coerce?: boolean; stripAdditional?: boolean } = {}
): CompiledValidatorFn {
  // 1. Standard Schema V1 (Zod, Valibot, ArkType, Effect, or Zee `t`)
  // When coercion is needed for query/params/headers, coerce using JSON Schema metadata if available
  // or pass through when using external Standard Schema (which may handle its own coercion like z.coerce).
  if (isStandardSchema(schema)) {
    const isZeeNative = schema['~standard'].vendor === 'zee';
    if (!isZeeNative) {
      return compileStandardValidator(schema, target);
    }
  }

  // 2. JSON Schema / TypeBox / Zee `t` precompiled validator
  const jsonSchema = schema as JsonSchemaLike;
  const compiled = compileJsonSchema(jsonSchema, options);

  return (value: unknown): unknown => {
    const input = options.coerce
      ? coercePrimitiveBySchema(value, jsonSchema)
      : value;
    const issues: { path: (string | number)[]; message: string }[] = [];
    const out = compiled.validate(input, [], issues);
    if (issues.length > 0) {
      const mapped: ValidationIssue[] = new Array(issues.length);
      for (let i = 0; i < issues.length; i++) {
        const iss = issues[i]!;
        mapped[i] = {
          path: iss.path.length > 0 ? '/' + iss.path.join('/') : '/',
          message: iss.message,
        };
      }
      throw new ValidationError(target, mapped);
    }
    return out;
  };
}

export interface CompiledRouteValidators {
  readonly hasInputValidators: boolean;
  readonly hasBodyValidator: boolean;
  readonly hasResponseValidator: boolean;
  readonly hasResponseSerializer: boolean;
  validateInputs(ctx: ZeeContext<any, any, any, any>): MaybePromise<void>;
  validateResponse(statusCode: number, value: unknown): MaybePromise<unknown>;
  validateAndSerializeResponse(
    statusCode: number,
    value: unknown
  ): string | undefined;
}

export function compileRouteValidators(
  schema: RouteSchemaDefinition | undefined
): CompiledRouteValidators | null {
  if (!schema) return null;

  const paramsValidator = schema.params
    ? compileSingleSchema(schema.params, 'params', { coerce: true })
    : null;
  const queryValidator = schema.query
    ? compileSingleSchema(schema.query, 'query', { coerce: true })
    : null;
  const headersValidator = schema.headers
    ? compileSingleSchema(schema.headers, 'headers', {
        coerce: true,
        stripAdditional: false,
      })
    : null;
  const cookieValidator = schema.cookie
    ? compileSingleSchema(schema.cookie, 'cookie', {
        coerce: true,
        stripAdditional: false,
      })
    : null;
  const bodyValidator = schema.body
    ? compileSingleSchema(schema.body, 'body')
    : null;

  const responseValidators = new Map<number, CompiledValidatorFn>();
  const responseSerializers = new Map<number, CompiledJsonSerializerFn>();
  if (schema.response) {
    if (
      isStandardSchema(schema.response) ||
      'type' in schema.response ||
      'anyOf' in schema.response ||
      'oneOf' in schema.response ||
      'allOf' in schema.response ||
      'enum' in schema.response ||
      'const' in schema.response
    ) {
      responseValidators.set(
        200,
        compileSingleSchema(schema.response as AnySchema, 'response', {
          stripAdditional: true,
        })
      );
      const ser = compileResponseValidateSerializer(
        schema.response as JsonSchemaLike
      );
      if (ser !== null) {
        responseSerializers.set(200, ser);
      }
    } else {
      const map = schema.response as Record<number, AnySchema>;
      for (const codeStr of Object.keys(map)) {
        const code = Number(codeStr);
        const s = map[code];
        if (s) {
          responseValidators.set(
            code,
            compileSingleSchema(s, 'response', { stripAdditional: true })
          );
          const ser = compileResponseValidateSerializer(s as JsonSchemaLike);
          if (ser !== null) {
            responseSerializers.set(code, ser);
          }
        }
      }
    }
  }

  const hasInputValidators = Boolean(
    paramsValidator ||
      queryValidator ||
      headersValidator ||
      cookieValidator ||
      bodyValidator
  );
  const hasResponseValidator = responseValidators.size > 0;

  if (!hasInputValidators && !hasResponseValidator) return null;

  const steps: Array<(ctx: ZeeContext<any, any, any, any>) => MaybePromise<void>> = [];

  if (paramsValidator) {
    steps.push((ctx) => {
      const res = paramsValidator(ctx.params);
      if (res instanceof Promise) {
        return res.then((val) => {
          ctx.params = val as Record<string, string>;
        });
      }
      ctx.params = res as Record<string, string>;
    });
  }

  if (queryValidator) {
    steps.push((ctx) => {
      const res = queryValidator(ctx.query);
      if (res instanceof Promise) {
        return res.then((val) => {
          Object.defineProperty(ctx, 'query', {
            value: val,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        });
      }
      Object.defineProperty(ctx, 'query', {
        value: res,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    });
  }

  if (headersValidator) {
    steps.push((ctx) => {
      const res = headersValidator(ctx.headers);
      if (res instanceof Promise) {
        return res.then((val) => {
          Object.defineProperty(ctx, 'headers', {
            value: val,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        });
      }
      Object.defineProperty(ctx, 'headers', {
        value: res,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    });
  }

  if (cookieValidator) {
    steps.push((ctx) => {
      const cookieObj: Record<string, string | undefined> = Object.create(null);
      const cookieJar = ctx.cookie;
      for (const key of Object.keys(cookieJar)) {
        cookieObj[key] = cookieJar[key]?.value;
      }
      const res = cookieValidator(cookieObj);
      if (res instanceof Promise) {
        return res.then(() => undefined);
      }
    });
  }

  if (bodyValidator) {
    steps.push((ctx) => {
      const res = bodyValidator(ctx.body);
      if (res instanceof Promise) {
        return res.then((val) => {
          ctx.body = val;
        });
      }
      ctx.body = res;
    });
  }

  const validateInputs = (
    ctx: ZeeContext<any, any, any, any>
  ): MaybePromise<void> => {
    const runFrom = (index: number): MaybePromise<void> => {
      for (let i = index; i < steps.length; i++) {
        const res = steps[i]!(ctx);
        if (res instanceof Promise) {
          return res.then(() => runFrom(i + 1));
        }
      }
    };
    return runFrom(0);
  };

  const validateResponse = (
    statusCode: number,
    value: unknown
  ): MaybePromise<unknown> => {
    const validator = responseValidators.get(statusCode);
    if (!validator) return value;
    return validator(value);
  };

  const validateAndSerializeResponse = (
    statusCode: number,
    value: unknown
  ): string | undefined => {
    const serializer = responseSerializers.get(statusCode);
    if (!serializer) return undefined;
    return serializer(value);
  };

  return {
    hasInputValidators,
    hasBodyValidator: Boolean(bodyValidator),
    hasResponseValidator,
    hasResponseSerializer: responseSerializers.size > 0,
    validateInputs,
    validateResponse,
    validateAndSerializeResponse,
  };
}
