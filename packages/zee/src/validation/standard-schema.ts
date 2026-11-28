import { ValidationError, type ValidationIssue } from '../core/error.ts';
import type { MaybePromise } from '../core/types.ts';

/**
 * Standard Schema V1 specification interface.
 * Compatible with Zod, Valibot, ArkType, Effect Schema, and Zee `t`.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardSchemaV1Props<Input, Output>;
}

export interface StandardSchemaV1Props<Input = unknown, Output = Input> {
  readonly version: 1;
  readonly vendor: string;
  readonly validate: (
    value: unknown
  ) => MaybePromise<StandardSchemaV1Result<Output>>;
  readonly types?: {
    readonly input: Input;
    readonly output: Output;
  };
}

export type StandardSchemaV1Result<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly StandardSchemaV1Issue[] };

export interface StandardSchemaV1PathSegment {
  readonly key: PropertyKey;
}

export interface StandardSchemaV1Issue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | StandardSchemaV1PathSegment)[] | undefined;
}

export interface TypeBoxLikeSchema<StaticType = unknown> {
  readonly static: StaticType;
  readonly params: readonly unknown[];
  readonly type?: string;
}

export type AnySchema =
  | StandardSchemaV1<any, any>
  | TypeBoxLikeSchema<any>;

export type InferSchema<S> = S extends StandardSchemaV1<any, infer Output>
  ? Output
  : S extends { static: infer T }
    ? T
    : unknown;

export type ValidationTarget =
  | 'body'
  | 'query'
  | 'params'
  | 'headers'
  | 'cookie'
  | 'response';

export type CompiledValidatorFn = (value: unknown) => MaybePromise<unknown>;

export function isStandardSchema(value: unknown): value is StandardSchemaV1<any, any> {
  return (
    typeof value === 'object' &&
    value !== null &&
    '~standard' in value &&
    typeof (value as StandardSchemaV1)['~standard'] === 'object' &&
    (value as StandardSchemaV1)['~standard'] !== null &&
    (value as StandardSchemaV1)['~standard'].version === 1
  );
}

export function formatStandardPath(
  path: readonly (PropertyKey | StandardSchemaV1PathSegment)[] | undefined
): string {
  if (!path || path.length === 0) return '/';
  let out = '';
  for (let i = 0; i < path.length; i++) {
    const seg = path[i]!;
    const key =
      typeof seg === 'object' && seg !== null && 'key' in seg ? seg.key : seg;
    out += '/' + String(key);
  }
  return out || '/';
}

export function mapStandardIssues(
  issues: readonly StandardSchemaV1Issue[]
): ValidationIssue[] {
  const out: ValidationIssue[] = new Array(issues.length);
  for (let i = 0; i < issues.length; i++) {
    const issue = issues[i]!;
    out[i] = {
      path: formatStandardPath(issue.path),
      message: issue.message,
    };
  }
  return out;
}

export function compileStandardValidator(
  schema: StandardSchemaV1<any, any>,
  target: ValidationTarget
): CompiledValidatorFn {
  const validate = schema['~standard'].validate;
  return (value: unknown): MaybePromise<unknown> => {
    const result = validate(value);
    if (result instanceof Promise) {
      return result.then((res) => {
        if (res.issues) {
          throw new ValidationError(target, mapStandardIssues(res.issues));
        }
        return res.value;
      });
    }
    if (result.issues) {
      throw new ValidationError(target, mapStandardIssues(result.issues));
    }
    return result.value;
  };
}
