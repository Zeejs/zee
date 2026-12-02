import type { ZeeError, ZeeStatusResponse } from './error.ts';
import type { RuntimeAdapter, ZeeServer } from '../adapters/types.ts';
import type { AnySchema, InferSchema } from '../validation/standard-schema.ts';

export type MaybePromise<T> = T | Promise<T>;
export type MaybeArray<T> = T | T[];

export type Prettify<T> = {
  [K in keyof T]: T[K];
} & {};

export type UnionToIntersection<U> = (
  U extends any ? (k: U) => void : never
) extends (k: infer I) => void
  ? I
  : never;

export type MergeObj<A, B> = [keyof B] extends [never]
  ? A
  : [keyof A] extends [never]
    ? B
    : Prettify<Omit<A, keyof B> & B>;

export type HTTPMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'OPTIONS'
  | 'HEAD'
  | 'ALL';

export type HookScope = 'local' | 'scoped' | 'global';

export type BodyParseMode =
  | 'auto'
  | 'json'
  | 'text'
  | 'urlencoded'
  | 'formdata'
  | 'arrayBuffer'
  | 'none';

export type ConflictStrategy = 'error' | 'warn' | 'ignore';

export interface CookieOptions {
  domain?: string;
  expires?: Date;
  httpOnly?: boolean;
  maxAge?: number;
  path?: string;
  sameSite?: 'strict' | 'lax' | 'none' | boolean;
  secure?: boolean;
  priority?: 'low' | 'medium' | 'high';
  partitioned?: boolean;
}

export interface ZeeCookieEntry extends CookieOptions {
  value: string | undefined;
}

export interface CookieHandle<T = string | undefined> {
  value: T;
  set(options: Omit<ZeeCookieEntry, 'value'> & { value?: string }): void;
  remove(options?: Pick<CookieOptions, 'domain' | 'path'>): void;
}

export interface SetContext {
  status: number;
  headers: Record<string, string>;
  cookie: Record<string, ZeeCookieEntry>;
}

/**
 * Extracts route parameter types from template literal path strings.
 * Supports `:param`, `:param?`, and `*` / `*rest` wildcards.
 */
export type ExtractParams<Path extends string> =
  Path extends `${string}/:${infer Param}/${infer Rest}`
    ? (Param extends `${infer Optional}?`
        ? { [K in Optional]?: string }
        : { [K in Param]: string }) &
        ExtractParams<`/${Rest}`>
    : Path extends `${string}/:${infer Param}`
      ? Param extends `${infer Optional}?`
        ? { [K in Optional]?: string }
        : { [K in Param]: string }
      : Path extends `${string}/*${infer Wildcard}`
        ? Wildcard extends ''
          ? { '*': string }
          : { [K in Wildcard]: string }
        : {};

export type StatusFn = <const Code extends number, T>(
  code: Code,
  response: T
) => ZeeStatusResponse<Code, T>;

export type RedirectFn = (url: string, status?: 301 | 302 | 303 | 307 | 308) => Response;

export type TypedStatusFn<ResponseSchema = undefined> =
  [ResponseSchema] extends [undefined]
    ? StatusFn
    : ResponseSchema extends Record<number, AnySchema>
      ? <const Code extends keyof ResponseSchema & number>(
          code: Code,
          response: InferSchema<ResponseSchema[Code]>
        ) => ZeeStatusResponse<Code, InferSchema<ResponseSchema[Code]>>
      : StatusFn;

export type ExpectedRouteReturn<ResponseSchema, Fallback> =
  [ResponseSchema] extends [undefined]
    ? Fallback
    : ResponseSchema extends AnySchema
      ? InferSchema<ResponseSchema> | ZeeStatusResponse<number, unknown> | Response
      : ResponseSchema extends Record<number, AnySchema>
        ?
            | (200 extends keyof ResponseSchema
                ? InferSchema<ResponseSchema[200]>
                : never)
            | {
                [Code in keyof ResponseSchema & number]: ZeeStatusResponse<
                  Code,
                  InferSchema<ResponseSchema[Code]>
                >;
              }[keyof ResponseSchema & number]
            | Response
        : Fallback;

export type ResolveSchemaField<Local, Guard, Default> =
  Local extends AnySchema
    ? InferSchema<Local>
    : Guard extends AnySchema
      ? InferSchema<Guard>
      : Default;

export type ResolveCookieMap<Local, Guard> =
  Local extends AnySchema
    ? {
        [K in keyof InferSchema<Local>]: CookieHandle<
          InferSchema<Local>[K] | undefined
        >;
      } & Record<string, CookieHandle<string | undefined>>
    : Guard extends AnySchema
      ? {
          [K in keyof InferSchema<Guard>]: CookieHandle<
            InferSchema<Guard>[K] | undefined
          >;
        } & Record<string, CookieHandle<string | undefined>>
      : Record<string, CookieHandle<string | undefined>>;

export type MergeResponseSchemas<Local, Guard> =
  [Local] extends [undefined] ? Guard : Local;

export type ZeeContext<
  Params extends Record<string, any> = Record<string, string>,
  Store extends Record<string, unknown> = Record<string, unknown>,
  Decorators extends Record<string, unknown> = Record<string, unknown>,
  Derived extends Record<string, unknown> = Record<string, unknown>,
  Body = unknown,
  Query extends Record<string, any> = Record<string, string | undefined>,
  HeadersMap extends Record<string, any> = Record<string, string | undefined>,
  CookieMap extends Record<string, CookieHandle<any>> = Record<
    string,
    CookieHandle<string | undefined>
  >,
  ResponseSchema = undefined
> = Prettify<
  {
    readonly request: Request;
    readonly path: string;
    readonly route: string;
    readonly url: string;
    params: Params;
    readonly query: Query;
    readonly headers: HeadersMap;
    readonly cookie: CookieMap;
    body: Body;
    readonly set: SetContext;
    readonly store: Store;
    readonly server: ZeeServer | null;
    readonly status: TypedStatusFn<ResponseSchema>;
    readonly redirect: RedirectFn;
    readonly args?: readonly unknown[];
    readonly env?: unknown;
    readonly executionCtx?: unknown;
  } & Decorators &
    Derived
>;

export interface PreContext<
  Store extends Record<string, unknown> = Record<string, unknown>,
  Decorators extends Record<string, unknown> = Record<string, unknown>
> {
  readonly request: Request;
  readonly path: string;
  readonly url: string;
  readonly headers: Record<string, string | undefined>;
  readonly set: SetContext;
  readonly store: Store;
  readonly status: StatusFn;
  readonly redirect: RedirectFn;
}

export type ErrorContext<
  Store extends Record<string, unknown> = Record<string, unknown>,
  Decorators extends Record<string, unknown> = Record<string, unknown>,
  Derived extends Record<string, unknown> = Record<string, unknown>
> = Prettify<
  {
    readonly code: string;
    readonly error: Error | ZeeError;
    readonly request: Request;
    readonly path: string;
    readonly route: string;
    readonly set: SetContext;
    readonly store: Store;
    readonly status: StatusFn;
    readonly redirect: RedirectFn;
  } & Decorators &
    Derived
>;

export type RouteHandler<
  Ctx = ZeeContext,
  Result = unknown
> = (ctx: Ctx) => MaybePromise<Result>;

export type RequestHook<Ctx = PreContext> = (
  ctx: Ctx
) => MaybePromise<unknown>;

export type ParseHook<Ctx = ZeeContext> = (
  ctx: Ctx,
  contentType: string
) => MaybePromise<unknown>;

export type TransformHook<Ctx = ZeeContext> = (
  ctx: Ctx
) => MaybePromise<void>;

export type BeforeHandleHook<Ctx = ZeeContext> = (
  ctx: Ctx
) => MaybePromise<unknown>;

export type AfterHandleHook<Ctx = ZeeContext> = (
  ctx: Ctx & { responseValue: unknown }
) => MaybePromise<unknown>;

export type MapResponseHook<Ctx = ZeeContext> = (
  ctx: Ctx & { responseValue: unknown }
) => MaybePromise<Response | undefined>;

export type ErrorHook<Ctx = ErrorContext> = (
  ctx: Ctx
) => MaybePromise<unknown>;

export type AfterResponseHook<Ctx = ZeeContext> = (
  ctx: Ctx & { response: Response; responseValue?: unknown }
) => MaybePromise<void>;

export type DeriveHook<Ctx = ZeeContext, Out extends Record<string, unknown> = Record<string, unknown>> = (
  ctx: Ctx
) => MaybePromise<Out>;

export type ResolveHook<Ctx = ZeeContext, Out extends Record<string, unknown> = Record<string, unknown>> = (
  ctx: Ctx
) => MaybePromise<Out | ZeeStatusResponse<number, unknown> | Response>;

export type TraceEventName =
  | 'request'
  | 'parse'
  | 'transform'
  | 'beforeHandle'
  | 'handle'
  | 'afterHandle'
  | 'mapResponse'
  | 'error'
  | 'afterResponse';

export interface TraceRecord {
  event: TraceEventName;
  route: string;
  durationMs: number;
}

export type TraceHook = (record: TraceRecord) => void;

export interface HookContainer<Fn extends Function = Function> {
  fn: Fn;
  scope: HookScope;
  pluginKey?: string;
}

export interface LifeCycleStore {
  request: HookContainer<RequestHook<any>>[];
  parse: HookContainer<ParseHook<any>>[];
  transform: HookContainer<TransformHook<any>>[];
  derive: HookContainer<DeriveHook<any, any>>[];
  beforeHandle: HookContainer<BeforeHandleHook<any>>[];
  resolve: HookContainer<ResolveHook<any, any>>[];
  afterHandle: HookContainer<AfterHandleHook<any>>[];
  mapResponse: HookContainer<MapResponseHook<any>>[];
  error: HookContainer<ErrorHook<any>>[];
  afterResponse: HookContainer<AfterResponseHook<any>>[];
  trace: HookContainer<TraceHook>[];
}

export interface GuardSchemaState {
  body?: AnySchema | undefined;
  query?: AnySchema | undefined;
  params?: AnySchema | undefined;
  headers?: AnySchema | undefined;
  cookie?: AnySchema | undefined;
  response?: AnySchema | Record<number, AnySchema> | undefined;
}

type HookZeeContext<
  Params extends Record<string, any>,
  Store extends Record<string, unknown>,
  Decorators extends Record<string, unknown>,
  Derived extends Record<string, unknown>,
  BodySchema extends AnySchema | undefined,
  QuerySchema extends AnySchema | undefined,
  ParamsSchema extends AnySchema | undefined,
  HeadersSchema extends AnySchema | undefined,
  CookieSchema extends AnySchema | undefined,
  ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined
> = ZeeContext<
  NoInfer<ParamsSchema extends AnySchema ? InferSchema<ParamsSchema> : Params>,
  Store,
  Decorators,
  Derived,
  NoInfer<BodySchema extends AnySchema ? InferSchema<BodySchema> : unknown>,
  NoInfer<
    QuerySchema extends AnySchema
      ? InferSchema<QuerySchema>
      : Record<string, string | string[] | undefined>
  >,
  NoInfer<
    HeadersSchema extends AnySchema
      ? InferSchema<HeadersSchema>
      : Record<string, string | undefined>
  >,
  NoInfer<ResolveCookieMap<CookieSchema, undefined>>,
  NoInfer<ResponseSchema>
>;

export interface RouteHookOptions<
  Params extends Record<string, any> = Record<string, string>,
  Store extends Record<string, unknown> = Record<string, unknown>,
  Decorators extends Record<string, unknown> = Record<string, unknown>,
  Derived extends Record<string, unknown> = Record<string, unknown>,
  BodySchema extends AnySchema | undefined = AnySchema | undefined,
  QuerySchema extends AnySchema | undefined = AnySchema | undefined,
  ParamsSchema extends AnySchema | undefined = AnySchema | undefined,
  HeadersSchema extends AnySchema | undefined = AnySchema | undefined,
  CookieSchema extends AnySchema | undefined = AnySchema | undefined,
  ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined =
    | AnySchema
    | Record<number, AnySchema>
    | undefined
> {
  parse?: BodyParseMode;
  maxBodySize?: number;
  detail?: Record<string, unknown>;
  body?: BodySchema;
  query?: QuerySchema;
  params?: ParamsSchema;
  headers?: HeadersSchema;
  cookie?: CookieSchema;
  response?: ResponseSchema;
  onParse?: MaybeArray<
    ParseHook<
      HookZeeContext<
        Params,
        Store,
        Decorators,
        Derived,
        BodySchema,
        QuerySchema,
        ParamsSchema,
        HeadersSchema,
        CookieSchema,
        ResponseSchema
      >
    >
  >;
  onTransform?: MaybeArray<
    TransformHook<
      HookZeeContext<
        Params,
        Store,
        Decorators,
        Derived,
        BodySchema,
        QuerySchema,
        ParamsSchema,
        HeadersSchema,
        CookieSchema,
        ResponseSchema
      >
    >
  >;
  onBeforeHandle?: MaybeArray<
    BeforeHandleHook<
      HookZeeContext<
        Params,
        Store,
        Decorators,
        Derived,
        BodySchema,
        QuerySchema,
        ParamsSchema,
        HeadersSchema,
        CookieSchema,
        ResponseSchema
      >
    >
  >;
  onAfterHandle?: MaybeArray<
    AfterHandleHook<
      HookZeeContext<
        Params,
        Store,
        Decorators,
        Derived,
        BodySchema,
        QuerySchema,
        ParamsSchema,
        HeadersSchema,
        CookieSchema,
        ResponseSchema
      >
    >
  >;
  onMapResponse?: MaybeArray<
    MapResponseHook<
      HookZeeContext<
        Params,
        Store,
        Decorators,
        Derived,
        BodySchema,
        QuerySchema,
        ParamsSchema,
        HeadersSchema,
        CookieSchema,
        ResponseSchema
      >
    >
  >;
  onError?: MaybeArray<ErrorHook<ErrorContext<Store, Decorators, Derived>>>;
  onAfterResponse?: MaybeArray<
    AfterResponseHook<
      HookZeeContext<
        Params,
        Store,
        Decorators,
        Derived,
        BodySchema,
        QuerySchema,
        ParamsSchema,
        HeadersSchema,
        CookieSchema,
        ResponseSchema
      >
    >
  >;
}

export interface InternalRouteOptions {
  parse?: BodyParseMode;
  maxBodySize?: number;
  detail?: Record<string, unknown>;
  body?: AnySchema;
  query?: AnySchema;
  params?: AnySchema;
  headers?: AnySchema;
  cookie?: AnySchema;
  response?: AnySchema | Record<number, AnySchema>;
  onParse?: MaybeArray<ParseHook<any>>;
  onTransform?: MaybeArray<TransformHook<any>>;
  onBeforeHandle?: MaybeArray<BeforeHandleHook<any>>;
  onAfterHandle?: MaybeArray<AfterHandleHook<any>>;
  onMapResponse?: MaybeArray<MapResponseHook<any>>;
  onError?: MaybeArray<ErrorHook<any>>;
  onAfterResponse?: MaybeArray<AfterResponseHook<any>>;
  [key: string]: unknown;
}

export interface RouteMetadata {
  method: HTTPMethod;
  path: string;
  detail?: Record<string, unknown>;
  schemas?: {
    body?: AnySchema;
    query?: AnySchema;
    params?: AnySchema;
    headers?: AnySchema;
    cookie?: AnySchema;
    response?: AnySchema | Record<number, AnySchema>;
  };
}

export type AppLifecycleHook<
  Store extends Record<string, unknown> = Record<string, unknown>,
  Decorators extends Record<string, unknown> = Record<string, unknown>
> = (ctx: {
  server: ZeeServer;
  store: Store;
} & Decorators) => MaybePromise<void>;

export interface AppLifecycleHookContainer {
  fn: AppLifecycleHook<any, any>;
  pluginKey?: string;
}

export interface MacroHookConfig<Ctx = ZeeContext> {
  order?: number;
  parse?: MaybeArray<ParseHook<Ctx>>;
  onParse?: MaybeArray<ParseHook<Ctx>>;
  transform?: MaybeArray<TransformHook<Ctx>>;
  onTransform?: MaybeArray<TransformHook<Ctx>>;
  derive?: MaybeArray<DeriveHook<Ctx, Record<string, unknown>>>;
  beforeHandle?: MaybeArray<BeforeHandleHook<Ctx>>;
  onBeforeHandle?: MaybeArray<BeforeHandleHook<Ctx>>;
  resolve?: MaybeArray<ResolveHook<Ctx, Record<string, unknown>>>;
  afterHandle?: MaybeArray<AfterHandleHook<Ctx>>;
  onAfterHandle?: MaybeArray<AfterHandleHook<Ctx>>;
  mapResponse?: MaybeArray<MapResponseHook<Ctx>>;
  onMapResponse?: MaybeArray<MapResponseHook<Ctx>>;
  error?: MaybeArray<ErrorHook<ErrorContext>>;
  onError?: MaybeArray<ErrorHook<ErrorContext>>;
  afterResponse?: MaybeArray<AfterResponseHook<Ctx>>;
  onAfterResponse?: MaybeArray<AfterResponseHook<Ctx>>;
  detail?: Record<string, unknown>;
  body?: AnySchema;
  query?: AnySchema;
  params?: AnySchema;
  headers?: AnySchema;
  cookie?: AnySchema;
  response?: AnySchema | Record<number, AnySchema>;
}

export type MacroDefinition<Ctx = ZeeContext> =
  | MacroHookConfig<Ctx>
  | ((arg: any) => MacroHookConfig<Ctx>);

export type MacroOptionValue<Def> = Def extends (arg: infer Arg) => any
  ? Arg
  : boolean;

export type MacroOptionsInput<Macros extends Record<string, any>> = {
  [K in keyof Macros]?: MacroOptionValue<Macros[K]>;
};

type ExtractMacroResolveFromObj<Obj> = Obj extends {
  resolve: (...args: any[]) => MaybePromise<infer R>;
}
  ? Exclude<Awaited<R>, Response | ZeeStatusResponse<any, any>> extends infer Clean
    ? Clean extends Record<string, unknown>
      ? Clean
      : {}
    : {}
  : {};

type ExtractMacroDeriveFromObj<Obj> = Obj extends {
  derive: (...args: any[]) => MaybePromise<infer R>;
}
  ? Awaited<R> extends Record<string, unknown>
    ? Awaited<R>
    : {}
  : {};

type ExtractMacroContext<Def> = Def extends (...args: any[]) => infer Out
  ? ExtractMacroResolveFromObj<Out> & ExtractMacroDeriveFromObj<Out>
  : ExtractMacroResolveFromObj<Def> & ExtractMacroDeriveFromObj<Def>;

export type ActiveMacroResolve<
  Macros extends Record<string, any>,
  Selection extends Record<string, unknown>
> = [keyof Selection & keyof Macros] extends [never]
  ? {}
  : UnionToIntersection<
      {
        [K in keyof Selection & keyof Macros]: [
          Exclude<Selection[K], false | undefined>
        ] extends [never]
          ? {}
          : ExtractMacroContext<Macros[K]>;
      }[keyof Selection & keyof Macros]
    > extends infer R
    ? R extends Record<string, unknown>
      ? R
      : {}
    : {};

export interface SingletonState {
  decorator: Record<string, unknown>;
  store: Record<string, unknown>;
  macro: Record<string, any>;
}

export interface ScopedContextBucket {
  derive: Record<string, unknown>;
  resolve: Record<string, unknown>;
}

export interface AppContextScopes {
  local: ScopedContextBucket;
  scoped: ScopedContextBucket;
  global: ScopedContextBucket;
}

export type ActiveDerived<Scopes extends AppContextScopes> = Prettify<
  Scopes['global']['derive'] &
    Scopes['scoped']['derive'] &
    Scopes['local']['derive'] &
    Scopes['global']['resolve'] &
    Scopes['scoped']['resolve'] &
    Scopes['local']['resolve']
>;

export interface ZeeConfig<Prefix extends string = ''> {
  name?: string;
  seed?: unknown;
  prefix?: Prefix;
  adapter?: RuntimeAdapter;
  strictPath?: boolean;
  onConflict?: ConflictStrategy;
  maxBodySize?: number;
  cookie?: CookieOptions;
  defaultHeaders?: Record<string, string>;
  production?: boolean;
}

export interface RouteContractEntry<
  Body = unknown,
  Query = unknown,
  Params = unknown,
  Headers = unknown,
  Cookie = unknown,
  ResponseMap extends Record<number, unknown> = Record<number, unknown>
> {
  body: Body;
  query: Query;
  params: Params;
  headers: Headers;
  cookie: Cookie;
  response: ResponseMap;
}
