import type {
  ListenCallback,
  ListenOptions,
  RuntimeAdapter,
  ZeeServer,
  ZeeWebSocketBridge,
} from '../adapters/types.ts';
import type { ZeeStatusResponse } from './error.ts';
import type { AnySchema, InferSchema } from '../validation/standard-schema.ts';
import type { NodeDirectRequestOptions } from './context.ts';
import {
  collectBunServeRoutes,
  collectBunStaticRoutes,
  compileGeneralHandler,
  compileNodeDispatcher,
  compileRoutePipeline,
  type BunServeRoutesMap,
  type BunStaticRoutesMap,
  type NodeDispatcher,
  type PipelineCompileConfig,
  type RouteDefinition,
} from './lifecycle.ts';
import type { NodeIncomingMessageLike } from './parse.ts';
import type { NodeServerResponseLike } from './response.ts';
import { computePluginKey, isZeePlugin, type ZeePlugin } from './plugin.ts';
import { HybridRouter, normalizeRoutePath } from './router.ts';
import type {
  ActiveDerived,
  ActiveMacroResolve,
  AfterHandleHook,
  AfterResponseHook,
  AppContextScopes,
  AppLifecycleHook,
  AppLifecycleHookContainer,
  BeforeHandleHook,
  DeriveHook,
  ErrorContext,
  ErrorHook,
  ExpectedRouteReturn,
  ExtractParams,
  GuardSchemaState,
  HookContainer,
  HookScope,
  HTTPMethod,
  InternalRouteOptions,
  LifeCycleStore,
  MacroHookConfig,
  MacroOptionsInput,
  MapResponseHook,
  MaybePromise,
  MergeObj,
  MergeResponseSchemas,
  ParseHook,
  PreContext,
  Prettify,
  RequestHook,
  ResolveCookieMap,
  ResolveHook,
  ResolveSchemaField,
  RouteContractEntry,
  RouteHandler,
  RouteHookOptions,
  RouteMetadata,
  SingletonState,
  TraceHook,
  TransformHook,
  ZeeConfig,
  ZeeContext,
} from './types.ts';

const DEFAULT_MAX_BODY_SIZE = 1024 * 1024; // 1 MiB

function joinPrefix(prefix: string, path: string): string {
  const cleanPath = normalizeRoutePath(path);
  if (!prefix || prefix === '/') return cleanPath;
  const cleanPrefix = normalizeRoutePath(prefix);
  if (cleanPrefix === '/') return cleanPath;
  if (cleanPath === '/') return cleanPrefix;
  return cleanPrefix + cleanPath;
}

function createEmptyLifeCycle(): LifeCycleStore {
  return {
    request: [],
    parse: [],
    transform: [],
    derive: [],
    beforeHandle: [],
    resolve: [],
    afterHandle: [],
    mapResponse: [],
    error: [],
    afterResponse: [],
    trace: [],
  };
}

function isProductionEnv(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const g = globalThis as { process?: { env?: Record<string, string | undefined> } };
  return g.process?.env?.NODE_ENV === 'production';
}

const HOOK_STAGES: (keyof LifeCycleStore)[] = [
  'request',
  'parse',
  'transform',
  'derive',
  'beforeHandle',
  'resolve',
  'afterHandle',
  'mapResponse',
  'error',
  'afterResponse',
  'trace',
];

type PrefixRouteKeys<
  Prefix extends string,
  R extends Record<string, unknown>
> = Prefix extends '' | '/'
  ? R
  : [keyof R] extends [never]
    ? R
    : {
        [K in keyof R as K extends `${infer M} ${infer P}`
          ? P extends '/'
            ? `${M} ${Prefix}`
            : `${M} ${Prefix}${P}`
          : K]: R[K];
      };

type AppendDerivedScope<
  Scopes extends AppContextScopes,
  Scope extends HookScope,
  Kind extends 'derive' | 'resolve',
  Out extends Record<string, unknown>
> = Scope extends 'global'
  ? {
      local: Scopes['local'];
      scoped: Scopes['scoped'];
      global: {
        derive: Kind extends 'derive'
          ? MergeObj<Scopes['global']['derive'], Out>
          : Scopes['global']['derive'];
        resolve: Kind extends 'resolve'
          ? MergeObj<Scopes['global']['resolve'], Out>
          : Scopes['global']['resolve'];
      };
    }
  : Scope extends 'scoped'
    ? {
        local: Scopes['local'];
        scoped: {
          derive: Kind extends 'derive'
            ? MergeObj<Scopes['scoped']['derive'], Out>
            : Scopes['scoped']['derive'];
          resolve: Kind extends 'resolve'
            ? MergeObj<Scopes['scoped']['resolve'], Out>
            : Scopes['scoped']['resolve'];
        };
        global: Scopes['global'];
      }
    : {
        local: {
          derive: Kind extends 'derive'
            ? MergeObj<Scopes['local']['derive'], Out>
            : Scopes['local']['derive'];
          resolve: Kind extends 'resolve'
            ? MergeObj<Scopes['local']['resolve'], Out>
            : Scopes['local']['resolve'];
        };
        scoped: Scopes['scoped'];
        global: Scopes['global'];
      };

export type UnwrapPlugin<P> = P extends Promise<infer Inner>
  ? UnwrapPlugin<Inner>
  : P extends { default: infer Def }
    ? UnwrapPlugin<Def>
    : P extends ZeePlugin<infer Out>
      ? Out
      : P extends (...args: any[]) => infer Ret
        ? UnwrapPlugin<Awaited<Ret>>
        : P extends Zee<any, any, any, any, any, any>
          ? P
          : never;

export type MergePluginIntoZee<
  Prefix extends string,
  Singleton extends SingletonState,
  Scopes extends AppContextScopes,
  Routes extends Record<string, unknown>,
  GuardSchema extends GuardSchemaState,
  PluginApp,
  RouteContracts extends Record<string, RouteContractEntry> = {}
> = PluginApp extends Zee<
  any,
  infer PSingleton,
  infer PScopes,
  infer PRoutes,
  any,
  infer PRouteContracts
>
  ? Zee<
      Prefix,
      {
        decorator: MergeObj<Singleton['decorator'], PSingleton['decorator']>;
        store: MergeObj<Singleton['store'], PSingleton['store']>;
        macro: MergeObj<Singleton['macro'], PSingleton['macro']>;
      },
      {
        local: {
          derive: MergeObj<Scopes['local']['derive'], PScopes['scoped']['derive']>;
          resolve: MergeObj<Scopes['local']['resolve'], PScopes['scoped']['resolve']>;
        };
        scoped: Scopes['scoped'];
        global: {
          derive: MergeObj<Scopes['global']['derive'], PScopes['global']['derive']>;
          resolve: MergeObj<Scopes['global']['resolve'], PScopes['global']['resolve']>;
        };
      },
      MergeObj<Routes, PrefixRouteKeys<Prefix, PRoutes>>,
      GuardSchema,
      MergeObj<
        RouteContracts,
        PrefixRouteKeys<Prefix, PRouteContracts> extends Record<string, RouteContractEntry>
          ? PrefixRouteKeys<Prefix, PRouteContracts>
          : Record<string, RouteContractEntry>
      >
    >
  : Zee<Prefix, Singleton, Scopes, Routes, GuardSchema, RouteContracts>;

export type ZeePluginInput<
  Singleton extends SingletonState = SingletonState,
  Scopes extends AppContextScopes = AppContextScopes,
  OutZee extends Zee<any, any, any, any, any, any> = Zee<any, any, any, any, any, any>
> =
  | OutZee
  | ZeePlugin<OutZee>
  | ((app: Zee<'', Singleton, Scopes, {}, {}, {}>) => MaybePromise<OutZee>)
  | Promise<OutZee | ZeePlugin<OutZee> | { default: OutZee | ZeePlugin<OutZee> }>;

export type InferZeeRouteContracts<App> =
  App extends Zee<any, any, any, any, any, infer RouteContracts>
    ? RouteContracts
    : {};

type JoinRoutePath<Prefix extends string, Path extends string> =
  Prefix extends '' | '/'
    ? Path extends ''
      ? '/'
      : Path
    : Path extends '' | '/'
      ? Prefix
      : `${Prefix}${Path}`;

type ExtractStatusMapFromReturn<R> = {
  [Item in Awaited<R> as Item extends ZeeStatusResponse<infer Code, any>
    ? Code
    : never]: Item extends ZeeStatusResponse<any, infer Body> ? Body : never;
};

type ExtractOkReturnBody<R> = Exclude<
  Awaited<R>,
  ZeeStatusResponse<any, any> | Response
>;

type BuildResponseMapFromReturn<R> =
  ([ExtractOkReturnBody<R>] extends [never]
    ? {}
    : { 200: ExtractOkReturnBody<R> }) &
    ExtractStatusMapFromReturn<R> extends infer M
    ? [keyof M] extends [never]
      ? { 200: unknown }
      : Prettify<M>
    : { 200: unknown };

type BuildRouteResponseMap<ResponseSchema, GuardResponseSchema, Res> =
  MergeResponseSchemas<ResponseSchema, GuardResponseSchema> extends infer Eff
    ? [Eff] extends [undefined]
      ? BuildResponseMapFromReturn<Res>
      : Eff extends AnySchema
        ? { 200: InferSchema<Eff> }
        : Eff extends Record<number, AnySchema>
          ? {
              [Code in keyof Eff & number]: InferSchema<Eff[Code]>;
            }
          : BuildResponseMapFromReturn<Res>
    : BuildResponseMapFromReturn<Res>;

type MergeRouteContracts<
  A extends Record<string, RouteContractEntry>,
  B extends Record<string, RouteContractEntry>
> = MergeObj<A, B> extends infer R extends Record<string, RouteContractEntry>
  ? R
  : Record<string, RouteContractEntry>;

type BuildRouteContract<
  Prefix extends string,
  Path extends string,
  GuardSchema extends GuardSchemaState,
  BodySchema,
  QuerySchema,
  ParamsSchema,
  HeadersSchema,
  CookieSchema,
  ResponseSchema,
  Res
> = RouteContractEntry<
  ResolveSchemaField<BodySchema, GuardSchema['body'], unknown>,
  ResolveSchemaField<QuerySchema, GuardSchema['query'], undefined>,
  ResolveSchemaField<
    ParamsSchema,
    GuardSchema['params'],
    ExtractParams<JoinRoutePath<Prefix, Path>>
  >,
  ResolveSchemaField<HeadersSchema, GuardSchema['headers'], undefined>,
  ResolveSchemaField<CookieSchema, GuardSchema['cookie'], undefined>,
  BuildRouteResponseMap<ResponseSchema, GuardSchema['response'], Res> extends Record<
    number,
    unknown
  >
    ? BuildRouteResponseMap<ResponseSchema, GuardSchema['response'], Res>
    : Record<number, unknown>
>;

type RouteCtx<
  Prefix extends string,
  Path extends string,
  Singleton extends SingletonState,
  Scopes extends AppContextScopes,
  GuardSchema extends GuardSchemaState,
  BodySchema,
  QuerySchema,
  ParamsSchema,
  HeadersSchema,
  CookieSchema,
  ResponseSchema,
  MacroSelection extends Record<string, unknown> = {}
> = ZeeContext<
  NoInfer<
    ResolveSchemaField<
      ParamsSchema,
      GuardSchema['params'],
      ExtractParams<`${Prefix}${Path}`>
    >
  >,
  Singleton['store'],
  Singleton['decorator'],
  Prettify<
    ActiveDerived<Scopes> &
      NoInfer<ActiveMacroResolve<Singleton['macro'], MacroSelection>>
  >,
  NoInfer<ResolveSchemaField<BodySchema, GuardSchema['body'], unknown>>,
  NoInfer<
    ResolveSchemaField<
      QuerySchema,
      GuardSchema['query'],
      Record<string, string | string[] | undefined>
    >
  >,
  NoInfer<
    ResolveSchemaField<
      HeadersSchema,
      GuardSchema['headers'],
      Record<string, string | undefined>
    >
  >,
  NoInfer<ResolveCookieMap<CookieSchema, GuardSchema['cookie']>>,
  NoInfer<MergeResponseSchemas<ResponseSchema, GuardSchema['response']>>
>;

type CheckRouteResponse<
  ResponseSchema,
  GuardResponseSchema,
  Res
> = unknown extends Res
  ? unknown
  : MergeResponseSchemas<ResponseSchema, GuardResponseSchema> extends infer Eff
    ? [Eff] extends [undefined]
      ? unknown
      : Awaited<Res> extends ExpectedRouteReturn<Eff, Awaited<Res>>
        ? unknown
        : { response: never }
    : unknown;

type RouteOptionsArg<
  Prefix extends string,
  Path extends string,
  Singleton extends SingletonState,
  Scopes extends AppContextScopes,
  BodySchema extends AnySchema | undefined,
  QuerySchema extends AnySchema | undefined,
  ParamsSchema extends AnySchema | undefined,
  HeadersSchema extends AnySchema | undefined,
  CookieSchema extends AnySchema | undefined,
  ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined,
  MacroSelection extends MacroOptionsInput<Singleton['macro']>
> = RouteHookOptions<
  ExtractParams<`${Prefix}${Path}`>,
  Singleton['store'],
  Singleton['decorator'],
  ActiveDerived<Scopes>,
  BodySchema,
  QuerySchema,
  ParamsSchema,
  HeadersSchema,
  CookieSchema,
  ResponseSchema
> &
  ([keyof Singleton['macro']] extends [never]
    ? {}
    : MacroOptionsInput<Singleton['macro']> & MacroSelection);

export type ZeeLifecyclePhase =
  | 'created'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped';

export class Zee<
  const Prefix extends string = '',
  Singleton extends SingletonState = {
    decorator: {};
    store: {};
    macro: {};
  },
  Scopes extends AppContextScopes = {
    local: { derive: {}; resolve: {} };
    scoped: { derive: {}; resolve: {} };
    global: { derive: {}; resolve: {} };
  },
  Routes extends Record<string, unknown> = {},
  GuardSchema extends GuardSchemaState = {},
  RouteContracts extends Record<string, RouteContractEntry> = {}
> {
  declare readonly '~routeContracts'?: RouteContracts;
  readonly config: ZeeConfig<Prefix>;
  server: ZeeServer | null = null;
  private _lifecyclePhase: ZeeLifecyclePhase = 'created';
  protected readonly ownPluginKey: string | undefined;
  protected readonly registeredPlugins = new Set<string>();
  protected readonly storeState: Record<string, unknown> = {};
  protected readonly storeKeys = new Map<string, string | undefined>();
  protected readonly decorators: Record<string, unknown> = {};
  protected readonly decoratorKeys = new Map<string, string | undefined>();
  protected readonly models: Record<string, AnySchema> = {};
  protected readonly modelKeys = new Map<string, string | undefined>();
  protected readonly macros: Record<string, any> = {};
  protected readonly macroKeys = new Map<string, string | undefined>();
  protected readonly customErrors = new Map<Function, string>();
  protected readonly customErrorKeys = new Map<Function, string | undefined>();
  protected readonly startHooks: AppLifecycleHookContainer[] = [];
  protected readonly stopHooks: AppLifecycleHookContainer[] = [];
  protected readonly hooks: LifeCycleStore = createEmptyLifeCycle();
  protected readonly router: HybridRouter<RouteDefinition>;
  protected readonly routeHistory: RouteDefinition[] = [];
  protected readonly pendingInits: Array<() => Promise<void>> = [];
  protected guardHooks: Partial<LifeCycleStore> | null = null;
  protected guardOptions: InternalRouteOptions | null = null;
  protected readonly wsRouteHistory: RouteDefinition[] = [];
  protected wsBridge: (ZeeWebSocketBridge & { bindApp?: (app: unknown) => void }) | null = null;
  protected readonly hostReceivers: Array<(host: Zee<any, any, any, any, any>) => void> = [];
  protected compiledHandler: ((
    request: Request,
    extraArgs?: readonly unknown[]
  ) => MaybePromise<Response>) | null = null;
  protected compiledNodeHandler: NodeDispatcher | null = null;
  protected bunStaticRoutes: BunStaticRoutesMap | undefined = undefined;
  protected bunServeRoutes: BunServeRoutesMap | undefined = undefined;
  readonly fetch: (request: Request, ...args: unknown[]) => MaybePromise<Response>;

  constructor(config: ZeeConfig<Prefix> = {} as ZeeConfig<Prefix>) {
    this.config = config;
    this.ownPluginKey = computePluginKey(config.name, config.seed);
    this.router = new HybridRouter<RouteDefinition>({
      strictPath: config.strictPath ?? false,
      onConflict: config.onConflict ?? 'error',
    });

    const self = this;
    this.fetch = function (request: Request): MaybePromise<Response> {
      let extraArgs: unknown[] | undefined;
      if (arguments.length > 1) {
        extraArgs = new Array<unknown>(arguments.length - 1);
        for (let i = 1; i < arguments.length; i++) {
          extraArgs[i - 1] = arguments[i];
        }
      }
      if (self.pendingInits.length > 0) {
        return self.ready().then(() => {
          if (!self.compiledHandler) {
            self.compile();
          }
          return self.compiledHandler!(request, extraArgs);
        });
      }
      if (!self.compiledHandler) {
        self.compile();
      }
      return self.compiledHandler!(request, extraArgs);
    };
  }

  get lifecyclePhase(): ZeeLifecyclePhase {
    return this._lifecyclePhase;
  }

  get store(): Singleton['store'] {
    return this.storeState;
  }

  get decorator(): Singleton['decorator'] {
    return this.decorators;
  }

  get modelDefinitions(): Readonly<Record<string, AnySchema>> {
    return this.models;
  }

  get routes(): RouteMetadata[] {
    return this.routeHistory.map((r) => {
      const hasSchemas =
        r.options.body ||
        r.options.query ||
        r.options.params ||
        r.options.headers ||
        r.options.cookie ||
        r.options.response;
      return {
        method: r.method as HTTPMethod,
        path: r.path,
        detail: r.options.detail,
        schemas: hasSchemas
          ? {
              body: r.options.body,
              query: r.options.query,
              params: r.options.params,
              headers: r.options.headers,
              cookie: r.options.cookie,
              response: r.options.response,
            }
          : undefined,
      };
    });
  }

  getWebSocketBridge(): ZeeWebSocketBridge | null {
    return this.wsBridge;
  }

  onMount(fn: (host: Zee<any, any, any, any, any>) => void): this {
    this.hostReceivers.push(fn);
    return this;
  }

  setWebSocketBridge(
    bridge: (ZeeWebSocketBridge & { bindApp?: (app: unknown) => void }) | null
  ): this {
    this.wsBridge = bridge;
    if (bridge?.bindApp) {
      bridge.bindApp(this);
    }
    return this;
  }

  getInternalRouter(): HybridRouter<RouteDefinition> {
    return this.router;
  }

  getPipelineConfig(): PipelineCompileConfig {
    return {
      store: this.storeState,
      decorators: this.decorators,
      defaultHeaders: this.config.defaultHeaders,
      cookieDefaults: this.config.cookie,
      maxBodySize: this.config.maxBodySize ?? DEFAULT_MAX_BODY_SIZE,
      isProduction: isProductionEnv(this.config.production),
      strictPath: this.config.strictPath ?? false,
      onConflict: this.config.onConflict ?? 'error',
      customErrors: this.customErrors,
      appHooks: this.hooks,
      getServer: () => this.server,
    };
  }

  registerWsRoute(
    path: string,
    handler: unknown,
    options: InternalRouteOptions = {}
  ): this {
    this.invalidate();
    const fullPath = joinPrefix(this.config.prefix ?? '', path);
    const expanded = expandMacrosFromOptions(options, this.macros, this.ownPluginKey);
    const mergedHooks: Partial<LifeCycleStore> = {};
    for (const stage of HOOK_STAGES) {
      const fromGuard = this.guardHooks?.[stage] ?? [];
      const fromMacro = expanded.hooks[stage] ?? [];
      if (fromGuard.length > 0 || fromMacro.length > 0) {
        (mergedHooks[stage] as HookContainer<any>[]) = [...fromGuard, ...fromMacro];
      }
    }
    const mergedOptions: InternalRouteOptions = {
      ...(this.guardOptions ?? {}),
      ...(expanded.options ?? {}),
      ...options,
      query: options.query ?? expanded.options.query ?? this.guardOptions?.query,
      params: options.params ?? expanded.options.params ?? this.guardOptions?.params,
      headers: options.headers ?? expanded.options.headers ?? this.guardOptions?.headers,
      cookie: options.cookie ?? expanded.options.cookie ?? this.guardOptions?.cookie,
    };
    const def: RouteDefinition = {
      method: 'WS',
      path: fullPath,
      handler,
      hooks: mergedHooks,
      options: mergedOptions,
      pluginKey: this.ownPluginKey,
    };
    this.router.add('WS', fullPath, def);
    this.wsRouteHistory.push(def);
    return this;
  }

  private invalidate(): void {
    this.compiledHandler = null;
    this.compiledNodeHandler = null;
    this.bunStaticRoutes = undefined;
    this.bunServeRoutes = undefined;
  }

  private registerRoute<
    const Method extends HTTPMethod,
    Path extends string,
    BodySchema extends AnySchema | undefined = undefined,
    QuerySchema extends AnySchema | undefined = undefined,
    ParamsSchema extends AnySchema | undefined = undefined,
    HeadersSchema extends AnySchema | undefined = undefined,
    CookieSchema extends AnySchema | undefined = undefined,
    ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined = undefined,
    MacroSelection extends MacroOptionsInput<Singleton['macro']> = {},
    Res = unknown
  >(
    method: Method,
    path: Path,
    handler:
      | RouteHandler<
          RouteCtx<
            Prefix,
            Path,
            Singleton,
            Scopes,
            GuardSchema,
            BodySchema,
            QuerySchema,
            ParamsSchema,
            HeadersSchema,
            CookieSchema,
            ResponseSchema,
            MacroSelection
          >,
          Res
        >
      | Exclude<Res, Function>,
    options: RouteOptionsArg<
      Prefix,
      Path,
      Singleton,
      Scopes,
      BodySchema,
      QuerySchema,
      ParamsSchema,
      HeadersSchema,
      CookieSchema,
      ResponseSchema,
      MacroSelection
    > & CheckRouteResponse<ResponseSchema, GuardSchema['response'], NoInfer<Res>> = {} as any
  ): Zee<
    Prefix,
    Singleton,
    Scopes,
    MergeObj<Routes, Record<`${MethodPrefix<Method>} ${Prefix}${Path}`, Res>>,
    GuardSchema,
    MergeRouteContracts<
      RouteContracts,
      Record<
        `${MethodPrefix<Method>} ${JoinRoutePath<Prefix, Path>}`,
        BuildRouteContract<
          Prefix,
          Path,
          GuardSchema,
          BodySchema,
          QuerySchema,
          ParamsSchema,
          HeadersSchema,
          CookieSchema,
          ResponseSchema,
          Res
        >
      >
    >
  > {
    this.invalidate();
    const fullPath = joinPrefix(this.config.prefix ?? '', path);
    const rawOpts = options as InternalRouteOptions;
    const expanded = expandMacrosFromOptions(rawOpts, this.macros, this.ownPluginKey);

    const mergedHooks: Partial<LifeCycleStore> = {};
    for (const stage of HOOK_STAGES) {
      const fromGuard = this.guardHooks?.[stage] ?? [];
      const fromMacro = expanded.hooks[stage] ?? [];
      if (fromGuard.length > 0 || fromMacro.length > 0) {
        (mergedHooks[stage] as HookContainer<any>[]) = [...fromGuard, ...fromMacro];
      }
    }

    const mergedOptions: InternalRouteOptions = {
      ...(this.guardOptions ?? {}),
      ...(expanded.options ?? {}),
      ...rawOpts,
      body: rawOpts.body ?? expanded.options.body ?? this.guardOptions?.body,
      query: rawOpts.query ?? expanded.options.query ?? this.guardOptions?.query,
      params: rawOpts.params ?? expanded.options.params ?? this.guardOptions?.params,
      headers: rawOpts.headers ?? expanded.options.headers ?? this.guardOptions?.headers,
      cookie: rawOpts.cookie ?? expanded.options.cookie ?? this.guardOptions?.cookie,
      response: rawOpts.response ?? expanded.options.response ?? this.guardOptions?.response,
      detail:
        this.guardOptions?.detail || expanded.options.detail || rawOpts.detail
          ? {
              ...(this.guardOptions?.detail ?? {}),
              ...(expanded.options.detail ?? {}),
              ...(rawOpts.detail ?? {}),
            }
          : undefined,
    };

    const def: RouteDefinition = {
      method,
      path: fullPath,
      handler,
      hooks: mergedHooks,
      options: mergedOptions,
      pluginKey: this.ownPluginKey,
    };

    this.router.add(method, fullPath, def);
    this.routeHistory.push(def);
    return this as unknown as any;
  }

  get<
    const Path extends string,
    BodySchema extends AnySchema | undefined = undefined,
    QuerySchema extends AnySchema | undefined = undefined,
    ParamsSchema extends AnySchema | undefined = undefined,
    HeadersSchema extends AnySchema | undefined = undefined,
    CookieSchema extends AnySchema | undefined = undefined,
    ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined = undefined,
    MacroSelection extends MacroOptionsInput<Singleton['macro']> = {},
    Res = unknown
  >(
    path: Path,
    handler:
      | RouteHandler<
          RouteCtx<Prefix, Path, Singleton, Scopes, GuardSchema, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection>,
          Res
        >
      | Exclude<Res, Function>,
    options?: RouteOptionsArg<Prefix, Path, Singleton, Scopes, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection> & CheckRouteResponse<ResponseSchema, GuardSchema['response'], NoInfer<Res>>
  ) {
    return this.registerRoute<
      'GET',
      Path,
      BodySchema,
      QuerySchema,
      ParamsSchema,
      HeadersSchema,
      CookieSchema,
      ResponseSchema,
      MacroSelection,
      Res
    >('GET', path, handler as any, options as any);
  }

  post<
    const Path extends string,
    BodySchema extends AnySchema | undefined = undefined,
    QuerySchema extends AnySchema | undefined = undefined,
    ParamsSchema extends AnySchema | undefined = undefined,
    HeadersSchema extends AnySchema | undefined = undefined,
    CookieSchema extends AnySchema | undefined = undefined,
    ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined = undefined,
    MacroSelection extends MacroOptionsInput<Singleton['macro']> = {},
    Res = unknown
  >(
    path: Path,
    handler:
      | RouteHandler<
          RouteCtx<Prefix, Path, Singleton, Scopes, GuardSchema, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection>,
          Res
        >
      | Exclude<Res, Function>,
    options?: RouteOptionsArg<Prefix, Path, Singleton, Scopes, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection> & CheckRouteResponse<ResponseSchema, GuardSchema['response'], NoInfer<Res>>
  ) {
    return this.registerRoute<
      'POST',
      Path,
      BodySchema,
      QuerySchema,
      ParamsSchema,
      HeadersSchema,
      CookieSchema,
      ResponseSchema,
      MacroSelection,
      Res
    >('POST', path, handler as any, options as any);
  }

  put<
    const Path extends string,
    BodySchema extends AnySchema | undefined = undefined,
    QuerySchema extends AnySchema | undefined = undefined,
    ParamsSchema extends AnySchema | undefined = undefined,
    HeadersSchema extends AnySchema | undefined = undefined,
    CookieSchema extends AnySchema | undefined = undefined,
    ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined = undefined,
    MacroSelection extends MacroOptionsInput<Singleton['macro']> = {},
    Res = unknown
  >(
    path: Path,
    handler:
      | RouteHandler<
          RouteCtx<Prefix, Path, Singleton, Scopes, GuardSchema, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection>,
          Res
        >
      | Exclude<Res, Function>,
    options?: RouteOptionsArg<Prefix, Path, Singleton, Scopes, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection> & CheckRouteResponse<ResponseSchema, GuardSchema['response'], NoInfer<Res>>
  ) {
    return this.registerRoute<
      'PUT',
      Path,
      BodySchema,
      QuerySchema,
      ParamsSchema,
      HeadersSchema,
      CookieSchema,
      ResponseSchema,
      MacroSelection,
      Res
    >('PUT', path, handler as any, options as any);
  }

  patch<
    const Path extends string,
    BodySchema extends AnySchema | undefined = undefined,
    QuerySchema extends AnySchema | undefined = undefined,
    ParamsSchema extends AnySchema | undefined = undefined,
    HeadersSchema extends AnySchema | undefined = undefined,
    CookieSchema extends AnySchema | undefined = undefined,
    ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined = undefined,
    MacroSelection extends MacroOptionsInput<Singleton['macro']> = {},
    Res = unknown
  >(
    path: Path,
    handler:
      | RouteHandler<
          RouteCtx<Prefix, Path, Singleton, Scopes, GuardSchema, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection>,
          Res
        >
      | Exclude<Res, Function>,
    options?: RouteOptionsArg<Prefix, Path, Singleton, Scopes, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection> & CheckRouteResponse<ResponseSchema, GuardSchema['response'], NoInfer<Res>>
  ) {
    return this.registerRoute<
      'PATCH',
      Path,
      BodySchema,
      QuerySchema,
      ParamsSchema,
      HeadersSchema,
      CookieSchema,
      ResponseSchema,
      MacroSelection,
      Res
    >('PATCH', path, handler as any, options as any);
  }

  delete<
    const Path extends string,
    BodySchema extends AnySchema | undefined = undefined,
    QuerySchema extends AnySchema | undefined = undefined,
    ParamsSchema extends AnySchema | undefined = undefined,
    HeadersSchema extends AnySchema | undefined = undefined,
    CookieSchema extends AnySchema | undefined = undefined,
    ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined = undefined,
    MacroSelection extends MacroOptionsInput<Singleton['macro']> = {},
    Res = unknown
  >(
    path: Path,
    handler:
      | RouteHandler<
          RouteCtx<Prefix, Path, Singleton, Scopes, GuardSchema, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection>,
          Res
        >
      | Exclude<Res, Function>,
    options?: RouteOptionsArg<Prefix, Path, Singleton, Scopes, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection> & CheckRouteResponse<ResponseSchema, GuardSchema['response'], NoInfer<Res>>
  ) {
    return this.registerRoute<
      'DELETE',
      Path,
      BodySchema,
      QuerySchema,
      ParamsSchema,
      HeadersSchema,
      CookieSchema,
      ResponseSchema,
      MacroSelection,
      Res
    >('DELETE', path, handler as any, options as any);
  }

  options<
    const Path extends string,
    BodySchema extends AnySchema | undefined = undefined,
    QuerySchema extends AnySchema | undefined = undefined,
    ParamsSchema extends AnySchema | undefined = undefined,
    HeadersSchema extends AnySchema | undefined = undefined,
    CookieSchema extends AnySchema | undefined = undefined,
    ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined = undefined,
    MacroSelection extends MacroOptionsInput<Singleton['macro']> = {},
    Res = unknown
  >(
    path: Path,
    handler:
      | RouteHandler<
          RouteCtx<Prefix, Path, Singleton, Scopes, GuardSchema, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection>,
          Res
        >
      | Exclude<Res, Function>,
    options?: RouteOptionsArg<Prefix, Path, Singleton, Scopes, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection> & CheckRouteResponse<ResponseSchema, GuardSchema['response'], NoInfer<Res>>
  ) {
    return this.registerRoute<
      'OPTIONS',
      Path,
      BodySchema,
      QuerySchema,
      ParamsSchema,
      HeadersSchema,
      CookieSchema,
      ResponseSchema,
      MacroSelection,
      Res
    >('OPTIONS', path, handler as any, options as any);
  }

  head<
    const Path extends string,
    BodySchema extends AnySchema | undefined = undefined,
    QuerySchema extends AnySchema | undefined = undefined,
    ParamsSchema extends AnySchema | undefined = undefined,
    HeadersSchema extends AnySchema | undefined = undefined,
    CookieSchema extends AnySchema | undefined = undefined,
    ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined = undefined,
    MacroSelection extends MacroOptionsInput<Singleton['macro']> = {},
    Res = unknown
  >(
    path: Path,
    handler:
      | RouteHandler<
          RouteCtx<Prefix, Path, Singleton, Scopes, GuardSchema, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection>,
          Res
        >
      | Exclude<Res, Function>,
    options?: RouteOptionsArg<Prefix, Path, Singleton, Scopes, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection> & CheckRouteResponse<ResponseSchema, GuardSchema['response'], NoInfer<Res>>
  ) {
    return this.registerRoute<
      'HEAD',
      Path,
      BodySchema,
      QuerySchema,
      ParamsSchema,
      HeadersSchema,
      CookieSchema,
      ResponseSchema,
      MacroSelection,
      Res
    >('HEAD', path, handler as any, options as any);
  }

  all<
    const Path extends string,
    BodySchema extends AnySchema | undefined = undefined,
    QuerySchema extends AnySchema | undefined = undefined,
    ParamsSchema extends AnySchema | undefined = undefined,
    HeadersSchema extends AnySchema | undefined = undefined,
    CookieSchema extends AnySchema | undefined = undefined,
    ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined = undefined,
    MacroSelection extends MacroOptionsInput<Singleton['macro']> = {},
    Res = unknown
  >(
    path: Path,
    handler:
      | RouteHandler<
          RouteCtx<Prefix, Path, Singleton, Scopes, GuardSchema, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection>,
          Res
        >
      | Exclude<Res, Function>,
    options?: RouteOptionsArg<Prefix, Path, Singleton, Scopes, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection> & CheckRouteResponse<ResponseSchema, GuardSchema['response'], NoInfer<Res>>
  ) {
    return this.registerRoute<
      'ALL',
      Path,
      BodySchema,
      QuerySchema,
      ParamsSchema,
      HeadersSchema,
      CookieSchema,
      ResponseSchema,
      MacroSelection,
      Res
    >('ALL', path, handler as any, options as any);
  }

  route<
    const Method extends HTTPMethod,
    const Path extends string,
    BodySchema extends AnySchema | undefined = undefined,
    QuerySchema extends AnySchema | undefined = undefined,
    ParamsSchema extends AnySchema | undefined = undefined,
    HeadersSchema extends AnySchema | undefined = undefined,
    CookieSchema extends AnySchema | undefined = undefined,
    ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined = undefined,
    MacroSelection extends MacroOptionsInput<Singleton['macro']> = {},
    Res = unknown
  >(
    method: Method,
    path: Path,
    handler:
      | RouteHandler<
          RouteCtx<Prefix, Path, Singleton, Scopes, GuardSchema, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection>,
          Res
        >
      | Exclude<Res, Function>,
    options?: RouteOptionsArg<Prefix, Path, Singleton, Scopes, BodySchema, QuerySchema, ParamsSchema, HeadersSchema, CookieSchema, ResponseSchema, MacroSelection> & CheckRouteResponse<ResponseSchema, GuardSchema['response'], NoInfer<Res>>
  ) {
    return this.registerRoute<
      Method,
      Path,
      BodySchema,
      QuerySchema,
      ParamsSchema,
      HeadersSchema,
      CookieSchema,
      ResponseSchema,
      MacroSelection,
      Res
    >(method, path, handler as any, options as any);
  }

  use<OutZee extends Zee<any, any, any, any, any, any>>(
    plugin: (app: Zee<'', Singleton, Scopes, {}, {}, {}>) => MaybePromise<OutZee>
  ): MergePluginIntoZee<
    Prefix,
    Singleton,
    Scopes,
    Routes,
    GuardSchema,
    OutZee,
    RouteContracts
  >;
  use<const PluginInput extends ZeePluginInput<Singleton, Scopes, any>>(
    plugin: PluginInput
  ): MergePluginIntoZee<
    Prefix,
    Singleton,
    Scopes,
    Routes,
    GuardSchema,
    UnwrapPlugin<PluginInput>,
    RouteContracts
  >;
  use<const PluginInput extends ZeePluginInput<Singleton, Scopes, any>>(
    plugin: PluginInput
  ): MergePluginIntoZee<
    Prefix,
    Singleton,
    Scopes,
    Routes,
    GuardSchema,
    UnwrapPlugin<PluginInput>,
    RouteContracts
  > {
    this.invalidate();

    const enqueue = (task: () => Promise<void>) => {
      this.pendingInits.push(task);
    };

    const mergeChild = (child: Zee<any, any, any, any, any>) => {
      if (child.pendingInits.length > 0) {
        enqueue(async () => {
          await child.ready();
          mergeZeeInstance(this, child);
        });
        return;
      }
      if (this.pendingInits.length > 0) {
        enqueue(async () => {
          mergeZeeInstance(this, child);
        });
        return;
      }
      mergeZeeInstance(this, child);
    };

    const resolveDynamic = async (raw: unknown): Promise<void> => {
      let resolved = raw instanceof Promise ? await raw : raw;
      if (
        resolved &&
        typeof resolved === 'object' &&
        'default' in resolved &&
        (resolved as { default?: unknown }).default !== undefined
      ) {
        resolved = (resolved as { default: unknown }).default;
      }

      if (resolved instanceof Zee) {
        await resolved.ready();
        mergeZeeInstance(this, resolved);
        return;
      }

      if (isZeePlugin(resolved)) {
        const pluginKey = computePluginKey(resolved.name, resolved.seed);
        if (pluginKey && this.registeredPlugins.has(pluginKey)) {
          return;
        }
        const subApp = new Zee({
          name: resolved.name,
          seed: resolved.seed,
          prefix: resolved.prefix ?? '',
          strictPath: this.config.strictPath,
          onConflict: this.config.onConflict,
          maxBodySize: this.config.maxBodySize,
          production: this.config.production,
        });
        if (resolved.onStart) subApp.onStart(resolved.onStart);
        if (resolved.onStop) subApp.onStop(resolved.onStop);
        const out = await resolved.setup(subApp as any);
        const target = out instanceof Zee ? out : subApp;
        await target.ready();
        mergeZeeInstance(this, target);
        return;
      }

      if (typeof resolved === 'function') {
        const subApp = createCallbackSubApp(this);
        const out = await (resolved as (a: Zee<any, any, any, any, any>) => MaybePromise<unknown>)(
          subApp
        );
        const target = out instanceof Zee ? out : subApp;
        await target.ready();
        mergeZeeInstance(this, target);
      }
    };

    if (plugin instanceof Zee) {
      mergeChild(plugin);
      return this as unknown as any;
    }

    if (plugin instanceof Promise) {
      enqueue(() => resolveDynamic(plugin));
      return this as unknown as any;
    }

    if (isZeePlugin(plugin)) {
      const pluginKey = computePluginKey(plugin.name, plugin.seed);
      if (pluginKey && this.registeredPlugins.has(pluginKey)) {
        return this as unknown as any;
      }
      if (this.pendingInits.length > 0) {
        enqueue(() => resolveDynamic(plugin));
        return this as unknown as any;
      }
      const subApp = new Zee({
        name: plugin.name,
        seed: plugin.seed,
        prefix: plugin.prefix ?? '',
        strictPath: this.config.strictPath,
        onConflict: this.config.onConflict,
        maxBodySize: this.config.maxBodySize,
        production: this.config.production,
      });
      if (plugin.onStart) subApp.onStart(plugin.onStart);
      if (plugin.onStop) subApp.onStop(plugin.onStop);
      const out = plugin.setup(subApp as any);
      if (out instanceof Promise) {
        enqueue(async () => {
          const awaited = await out;
          const target = awaited instanceof Zee ? awaited : subApp;
          await target.ready();
          mergeZeeInstance(this, target);
        });
      } else {
        const target = out instanceof Zee ? out : subApp;
        mergeChild(target);
      }
      return this as unknown as any;
    }

    if (typeof plugin === 'function') {
      if (this.pendingInits.length > 0) {
        enqueue(() => resolveDynamic(plugin));
        return this as unknown as any;
      }
      const subApp = createCallbackSubApp(this);
      const out = plugin(subApp as any);
      if (out instanceof Promise) {
        enqueue(async () => {
          const awaited = await out;
          const target = awaited instanceof Zee ? awaited : subApp;
          await target.ready();
          mergeZeeInstance(this, target);
        });
      } else {
        const target = out instanceof Zee ? out : subApp;
        mergeChild(target);
      }
      return this as unknown as any;
    }

    return this as unknown as any;
  }

  async ready(): Promise<this> {
    while (this.pendingInits.length > 0) {
      const task = this.pendingInits.shift()!;
      await task();
    }
    return this;
  }

  group<
    GroupPrefix extends string,
    ChildRoutes extends Record<string, unknown>,
    ChildContracts extends Record<string, RouteContractEntry> = {}
  >(
    prefix: GroupPrefix,
    fn: (
      app: Zee<`${Prefix}${GroupPrefix}`, Singleton, Scopes, {}, GuardSchema, {}>
    ) => Zee<any, any, any, ChildRoutes, any, ChildContracts>
  ): Zee<
    Prefix,
    Singleton,
    Scopes,
    MergeObj<Routes, ChildRoutes>,
    GuardSchema,
    MergeObj<RouteContracts, ChildContracts>
  > {
    this.invalidate();
    const child = new Zee<`${Prefix}${GroupPrefix}`, Singleton, Scopes, {}, GuardSchema, {}>({
      ...this.config,
      name: undefined,
      seed: undefined,
      prefix: joinPrefix(this.config.prefix ?? '', prefix) as `${Prefix}${GroupPrefix}`,
    });

    Object.assign(child.storeState, this.storeState);
    Object.assign(child.decorators, this.decorators);
    Object.assign(child.macros, this.macros);
    Object.assign(child.models, this.models);
    this.customErrors.forEach((code, ctor) => child.customErrors.set(ctor, code));
    this.registeredPlugins.forEach((k) => child.registeredPlugins.add(k));
    child.guardHooks = this.guardHooks;
    child.guardOptions = this.guardOptions;

    const configured = fn(child) as unknown as Zee<any, any, any, ChildRoutes>;

    const absorbGroup = (grp: Zee<any, any, any, any, any>) => {
      grp.customErrors.forEach((code, ctor) => {
        this.customErrors.set(ctor, code);
        this.customErrorKeys.set(ctor, grp.customErrorKeys.get(ctor));
      });
      for (const [k, schema] of Object.entries(grp.models)) {
        this.models[k] = schema;
      }
      for (let i = 0; i < grp.startHooks.length; i++) {
        const h = grp.startHooks[i]!;
        if (h.pluginKey && this.registeredPlugins.has(h.pluginKey)) continue;
        this.startHooks.push(h);
      }
      for (let i = 0; i < grp.stopHooks.length; i++) {
        const h = grp.stopHooks[i]!;
        if (h.pluginKey && this.registeredPlugins.has(h.pluginKey)) continue;
        this.stopHooks.push(h);
      }

      for (let i = 0; i < grp.routeHistory.length; i++) {
        const def = grp.routeHistory[i]!;
        const routeCopy: RouteDefinition = {
          method: def.method,
          path: def.path,
          handler: def.handler,
          options: def.options,
          pluginKey: def.pluginKey,
          hooks: {
            parse: [...grp.hooks.parse, ...(def.hooks.parse ?? [])],
            transform: [...grp.hooks.transform, ...(def.hooks.transform ?? [])],
            derive: [...grp.hooks.derive, ...(def.hooks.derive ?? [])],
            beforeHandle: [
              ...grp.hooks.beforeHandle,
              ...(def.hooks.beforeHandle ?? []),
            ],
            resolve: [...grp.hooks.resolve, ...(def.hooks.resolve ?? [])],
            afterHandle: [
              ...grp.hooks.afterHandle,
              ...(def.hooks.afterHandle ?? []),
            ],
            mapResponse: [
              ...grp.hooks.mapResponse,
              ...(def.hooks.mapResponse ?? []),
            ],
            error: [...grp.hooks.error, ...(def.hooks.error ?? [])],
            afterResponse: [
              ...grp.hooks.afterResponse,
              ...(def.hooks.afterResponse ?? []),
            ],
            trace: [...grp.hooks.trace, ...(def.hooks.trace ?? [])],
          },
        };
        this.router.add(routeCopy.method as HTTPMethod, routeCopy.path, routeCopy);
        this.routeHistory.push(routeCopy);
      }

      for (let i = 0; i < grp.wsRouteHistory.length; i++) {
        const def = grp.wsRouteHistory[i]!;
        const wsCopy: RouteDefinition = {
          method: 'WS',
          path: def.path,
          handler: def.handler,
          options: def.options,
          pluginKey: def.pluginKey,
          hooks: {
            parse: [...grp.hooks.parse, ...(def.hooks.parse ?? [])],
            transform: [...grp.hooks.transform, ...(def.hooks.transform ?? [])],
            derive: [...grp.hooks.derive, ...(def.hooks.derive ?? [])],
            beforeHandle: [
              ...grp.hooks.beforeHandle,
              ...(def.hooks.beforeHandle ?? []),
            ],
            resolve: [...grp.hooks.resolve, ...(def.hooks.resolve ?? [])],
            afterHandle: [
              ...grp.hooks.afterHandle,
              ...(def.hooks.afterHandle ?? []),
            ],
            mapResponse: [
              ...grp.hooks.mapResponse,
              ...(def.hooks.mapResponse ?? []),
            ],
            error: [...grp.hooks.error, ...(def.hooks.error ?? [])],
            afterResponse: [
              ...grp.hooks.afterResponse,
              ...(def.hooks.afterResponse ?? []),
            ],
            trace: [...grp.hooks.trace, ...(def.hooks.trace ?? [])],
          },
        };
        this.router.add('WS', wsCopy.path, wsCopy);
        this.wsRouteHistory.push(wsCopy);
      }

      if (grp.wsBridge && !this.wsBridge) {
        this.wsBridge = grp.wsBridge;
        this.wsBridge.bindApp?.(this);
      }
      for (let i = 0; i < grp.hostReceivers.length; i++) {
        const receiver = grp.hostReceivers[i]!;
        receiver(this);
        this.hostReceivers.push(receiver);
      }
    };

    if (configured.pendingInits.length > 0) {
      this.pendingInits.push(async () => {
        await configured.ready();
        absorbGroup(configured);
      });
    } else if (this.pendingInits.length > 0) {
      this.pendingInits.push(async () => {
        absorbGroup(configured);
      });
    } else {
      absorbGroup(configured);
    }

    return this as unknown as Zee<
      Prefix,
      Singleton,
      Scopes,
      MergeObj<Routes, ChildRoutes>,
      GuardSchema,
      MergeObj<RouteContracts, ChildContracts>
    >;
  }

  guard<
    BodySchema extends AnySchema | undefined = undefined,
    QuerySchema extends AnySchema | undefined = undefined,
    ParamsSchema extends AnySchema | undefined = undefined,
    HeadersSchema extends AnySchema | undefined = undefined,
    CookieSchema extends AnySchema | undefined = undefined,
    ResponseSchema extends AnySchema | Record<number, AnySchema> | undefined = undefined,
    MacroSelection extends MacroOptionsInput<Singleton['macro']> = {},
    ChildRoutes extends Record<string, unknown> = {},
    ChildContracts extends Record<string, RouteContractEntry> = {}
  >(
    options: RouteOptionsArg<
      Prefix,
      '',
      Singleton,
      Scopes,
      BodySchema,
      QuerySchema,
      ParamsSchema,
      HeadersSchema,
      CookieSchema,
      ResponseSchema,
      MacroSelection
    >,
    fn: (
      app: Zee<
        Prefix,
        Singleton,
        {
          local: {
            derive: Scopes['local']['derive'];
            resolve: MergeObj<
              Scopes['local']['resolve'],
              ActiveMacroResolve<Singleton['macro'], MacroSelection>
            >;
          };
          scoped: Scopes['scoped'];
          global: Scopes['global'];
        },
        {},
        {
          body: [BodySchema] extends [undefined] ? GuardSchema['body'] : BodySchema;
          query: [QuerySchema] extends [undefined] ? GuardSchema['query'] : QuerySchema;
          params: [ParamsSchema] extends [undefined] ? GuardSchema['params'] : ParamsSchema;
          headers: [HeadersSchema] extends [undefined] ? GuardSchema['headers'] : HeadersSchema;
          cookie: [CookieSchema] extends [undefined] ? GuardSchema['cookie'] : CookieSchema;
          response: [ResponseSchema] extends [undefined] ? GuardSchema['response'] : ResponseSchema;
        },
        {}
      >
    ) => Zee<any, any, any, ChildRoutes, any, ChildContracts>
  ): Zee<
    Prefix,
    Singleton,
    Scopes,
    MergeObj<Routes, ChildRoutes>,
    GuardSchema,
    MergeObj<RouteContracts, ChildContracts>
  > {
    this.invalidate();
    const child = new Zee<Prefix, Singleton, any, {}, any, {}>({
      ...this.config,
      name: undefined,
      seed: undefined,
    });
    Object.assign(child.storeState, this.storeState);
    Object.assign(child.decorators, this.decorators);
    Object.assign(child.macros, this.macros);
    Object.assign(child.models, this.models);
    this.customErrors.forEach((code, ctor) => child.customErrors.set(ctor, code));
    this.registeredPlugins.forEach((k) => child.registeredPlugins.add(k));

    const rawOpts = options as InternalRouteOptions;
    const expanded = expandMacrosFromOptions(rawOpts, this.macros, this.ownPluginKey);

    child.guardHooks = {
      parse: [
        ...(this.guardHooks?.parse ?? []),
        ...(expanded.hooks.parse ?? []),
        ...toHookContainers(rawOpts.onParse, this.ownPluginKey),
      ],
      transform: [
        ...(this.guardHooks?.transform ?? []),
        ...(expanded.hooks.transform ?? []),
        ...toHookContainers(rawOpts.onTransform, this.ownPluginKey),
      ],
      derive: [
        ...(this.guardHooks?.derive ?? []),
        ...(expanded.hooks.derive ?? []),
      ],
      beforeHandle: [
        ...(this.guardHooks?.beforeHandle ?? []),
        ...(expanded.hooks.beforeHandle ?? []),
        ...toHookContainers(rawOpts.onBeforeHandle, this.ownPluginKey),
      ],
      resolve: [
        ...(this.guardHooks?.resolve ?? []),
        ...(expanded.hooks.resolve ?? []),
      ],
      afterHandle: [
        ...(this.guardHooks?.afterHandle ?? []),
        ...(expanded.hooks.afterHandle ?? []),
        ...toHookContainers(rawOpts.onAfterHandle, this.ownPluginKey),
      ],
      mapResponse: [
        ...(this.guardHooks?.mapResponse ?? []),
        ...(expanded.hooks.mapResponse ?? []),
        ...toHookContainers(rawOpts.onMapResponse, this.ownPluginKey),
      ],
      error: [
        ...(this.guardHooks?.error ?? []),
        ...(expanded.hooks.error ?? []),
        ...toHookContainers(rawOpts.onError, this.ownPluginKey),
      ],
      afterResponse: [
        ...(this.guardHooks?.afterResponse ?? []),
        ...(expanded.hooks.afterResponse ?? []),
        ...toHookContainers(rawOpts.onAfterResponse, this.ownPluginKey),
      ],
      trace: [...(this.guardHooks?.trace ?? [])],
    };
    child.guardOptions = {
      parse: rawOpts.parse ?? expanded.options.parse ?? this.guardOptions?.parse,
      maxBodySize:
        rawOpts.maxBodySize ??
        expanded.options.maxBodySize ??
        this.guardOptions?.maxBodySize,
      detail: rawOpts.detail ?? expanded.options.detail ?? this.guardOptions?.detail,
      body: rawOpts.body ?? expanded.options.body ?? this.guardOptions?.body,
      query: rawOpts.query ?? expanded.options.query ?? this.guardOptions?.query,
      params: rawOpts.params ?? expanded.options.params ?? this.guardOptions?.params,
      headers: rawOpts.headers ?? expanded.options.headers ?? this.guardOptions?.headers,
      cookie: rawOpts.cookie ?? expanded.options.cookie ?? this.guardOptions?.cookie,
      response:
        rawOpts.response ?? expanded.options.response ?? this.guardOptions?.response,
    };

    const configured = fn(child) as unknown as Zee<any, any, any, ChildRoutes>;

    const absorbGuard = (g: Zee<any, any, any, any, any>) => {
      g.customErrors.forEach((code, ctor) => {
        this.customErrors.set(ctor, code);
        this.customErrorKeys.set(ctor, g.customErrorKeys.get(ctor));
      });
      for (const [k, schema] of Object.entries(g.models)) {
        this.models[k] = schema;
      }
      for (let i = 0; i < g.startHooks.length; i++) {
        const h = g.startHooks[i]!;
        if (h.pluginKey && this.registeredPlugins.has(h.pluginKey)) continue;
        this.startHooks.push(h);
      }
      for (let i = 0; i < g.stopHooks.length; i++) {
        const h = g.stopHooks[i]!;
        if (h.pluginKey && this.registeredPlugins.has(h.pluginKey)) continue;
        this.stopHooks.push(h);
      }
      for (let i = 0; i < g.routeHistory.length; i++) {
        const def = g.routeHistory[i]!;
        this.router.add(def.method as HTTPMethod, def.path, def);
        this.routeHistory.push(def);
      }
      for (let i = 0; i < g.wsRouteHistory.length; i++) {
        const def = g.wsRouteHistory[i]!;
        this.router.add('WS', def.path, def);
        this.wsRouteHistory.push(def);
      }
      if (g.wsBridge && !this.wsBridge) {
        this.wsBridge = g.wsBridge;
        this.wsBridge.bindApp?.(this);
      }
      for (let i = 0; i < g.hostReceivers.length; i++) {
        const receiver = g.hostReceivers[i]!;
        receiver(this);
        this.hostReceivers.push(receiver);
      }
    };

    if (configured.pendingInits.length > 0) {
      this.pendingInits.push(async () => {
        await configured.ready();
        absorbGuard(configured);
      });
    } else if (this.pendingInits.length > 0) {
      this.pendingInits.push(async () => {
        absorbGuard(configured);
      });
    } else {
      absorbGuard(configured);
    }

    return this as unknown as Zee<
      Prefix,
      Singleton,
      Scopes,
      MergeObj<Routes, ChildRoutes>,
      GuardSchema,
      MergeObj<RouteContracts, ChildContracts>
    >;
  }

  onRequest(
    fn: RequestHook<PreContext<Singleton['store'], Singleton['decorator']>>,
    options?: { scope?: HookScope }
  ): this {
    this.invalidate();
    this.hooks.request.push({
      fn,
      scope: options?.scope ?? 'local',
      pluginKey: this.ownPluginKey,
    });
    return this;
  }

  onParse(
    fn: ParseHook<
      ZeeContext<
        Record<string, string>,
        Singleton['store'],
        Singleton['decorator'],
        ActiveDerived<Scopes>
      >
    >,
    options?: { scope?: HookScope }
  ): this {
    this.invalidate();
    this.hooks.parse.push({
      fn,
      scope: options?.scope ?? 'local',
      pluginKey: this.ownPluginKey,
    });
    return this;
  }

  onTransform(
    fn: TransformHook<
      ZeeContext<
        Record<string, string>,
        Singleton['store'],
        Singleton['decorator'],
        ActiveDerived<Scopes>
      >
    >,
    options?: { scope?: HookScope }
  ): this {
    this.invalidate();
    this.hooks.transform.push({
      fn,
      scope: options?.scope ?? 'local',
      pluginKey: this.ownPluginKey,
    });
    return this;
  }

  onBeforeHandle(
    fn: BeforeHandleHook<
      ZeeContext<
        Record<string, string>,
        Singleton['store'],
        Singleton['decorator'],
        ActiveDerived<Scopes>
      >
    >,
    options?: { scope?: HookScope }
  ): this {
    this.invalidate();
    this.hooks.beforeHandle.push({
      fn,
      scope: options?.scope ?? 'local',
      pluginKey: this.ownPluginKey,
    });
    return this;
  }

  onAfterHandle(
    fn: AfterHandleHook<
      ZeeContext<
        Record<string, string>,
        Singleton['store'],
        Singleton['decorator'],
        ActiveDerived<Scopes>
      >
    >,
    options?: { scope?: HookScope }
  ): this {
    this.invalidate();
    this.hooks.afterHandle.push({
      fn,
      scope: options?.scope ?? 'local',
      pluginKey: this.ownPluginKey,
    });
    return this;
  }

  onMapResponse(
    fn: MapResponseHook<
      ZeeContext<
        Record<string, string>,
        Singleton['store'],
        Singleton['decorator'],
        ActiveDerived<Scopes>
      >
    >,
    options?: { scope?: HookScope }
  ): this {
    this.invalidate();
    this.hooks.mapResponse.push({
      fn,
      scope: options?.scope ?? 'local',
      pluginKey: this.ownPluginKey,
    });
    return this;
  }

  onError(
    fn: ErrorHook<
      ErrorContext<
        Singleton['store'],
        Singleton['decorator'],
        ActiveDerived<Scopes>
      >
    >,
    options?: { scope?: HookScope }
  ): this {
    this.invalidate();
    this.hooks.error.push({
      fn,
      scope: options?.scope ?? 'local',
      pluginKey: this.ownPluginKey,
    });
    return this;
  }

  onAfterResponse(
    fn: AfterResponseHook<
      ZeeContext<
        Record<string, string>,
        Singleton['store'],
        Singleton['decorator'],
        ActiveDerived<Scopes>
      >
    >,
    options?: { scope?: HookScope }
  ): this {
    this.invalidate();
    this.hooks.afterResponse.push({
      fn,
      scope: options?.scope ?? 'local',
      pluginKey: this.ownPluginKey,
    });
    return this;
  }

  trace(fn: TraceHook, options?: { scope?: HookScope }): this {
    this.invalidate();
    this.hooks.trace.push({
      fn,
      scope: options?.scope ?? 'local',
      pluginKey: this.ownPluginKey,
    });
    return this;
  }

  decorate<Key extends string, Value>(
    key: Key,
    value: Value
  ): Zee<
    Prefix,
    {
      decorator: MergeObj<Singleton['decorator'], Record<Key, Value>>;
      store: Singleton['store'];
      macro: Singleton['macro'];
    },
    Scopes,
    Routes,
    GuardSchema,
    RouteContracts
  > {
    this.invalidate();
    this.decorators[key] = value;
    this.decoratorKeys.set(key, this.ownPluginKey);
    return this as unknown as any;
  }

  state<Key extends string, Value>(
    key: Key,
    value: Value
  ): Zee<
    Prefix,
    {
      decorator: Singleton['decorator'];
      store: MergeObj<Singleton['store'], Record<Key, Value>>;
      macro: Singleton['macro'];
    },
    Scopes,
    Routes,
    GuardSchema,
    RouteContracts
  > {
    this.invalidate();
    this.storeState[key] = value;
    this.storeKeys.set(key, this.ownPluginKey);
    return this as unknown as any;
  }

  macro<
    NewMacros extends Record<
      string,
      | MacroHookConfig<
          ZeeContext<
            Record<string, string>,
            Singleton['store'],
            Singleton['decorator'],
            ActiveDerived<Scopes>
          >
        >
      | ((arg: any) => MacroHookConfig<
          ZeeContext<
            Record<string, string>,
            Singleton['store'],
            Singleton['decorator'],
            ActiveDerived<Scopes>
          >
        >)
    >
  >(
    definitions: NewMacros
  ): Zee<
    Prefix,
    {
      decorator: Singleton['decorator'];
      store: Singleton['store'];
      macro: MergeObj<Singleton['macro'], NewMacros>;
    },
    Scopes,
    Routes,
    GuardSchema,
    RouteContracts
  > {
    this.invalidate();
    for (const [name, def] of Object.entries(definitions)) {
      this.macros[name] = def;
      this.macroKeys.set(name, this.ownPluginKey);
    }
    return this as unknown as any;
  }

  derive<
    Out extends Record<string, unknown>,
    const Scope extends HookScope = 'local'
  >(
    fn: DeriveHook<
      ZeeContext<
        Record<string, string>,
        Singleton['store'],
        Singleton['decorator'],
        ActiveDerived<Scopes>
      >,
      Out
    >,
    options?: { scope?: Scope }
  ): Zee<
    Prefix,
    Singleton,
    AppendDerivedScope<Scopes, Scope, 'derive', Out>,
    Routes,
    GuardSchema,
    RouteContracts
  > {
    this.invalidate();
    this.hooks.derive.push({
      fn,
      scope: options?.scope ?? 'local',
      pluginKey: this.ownPluginKey,
    });
    return this as unknown as any;
  }

  resolve<
    Out extends Record<string, unknown>,
    const Scope extends HookScope = 'local'
  >(
    fn: ResolveHook<
      ZeeContext<
        Record<string, string>,
        Singleton['store'],
        Singleton['decorator'],
        ActiveDerived<Scopes>
      >,
      Out
    >,
    options?: { scope?: Scope }
  ): Zee<
    Prefix,
    Singleton,
    AppendDerivedScope<Scopes, Scope, 'resolve', Out>,
    Routes,
    GuardSchema,
    RouteContracts
  > {
    this.invalidate();
    this.hooks.resolve.push({
      fn,
      scope: options?.scope ?? 'local',
      pluginKey: this.ownPluginKey,
    });
    return this as unknown as any;
  }

  model(definitions: Record<string, AnySchema>): this {
    for (const [name, schema] of Object.entries(definitions)) {
      this.models[name] = schema;
      this.modelKeys.set(name, this.ownPluginKey);
    }
    return this;
  }

  error(
    definitions: Record<string, new (...args: any[]) => Error>
  ): this {
    this.invalidate();
    for (const [code, ctor] of Object.entries(definitions)) {
      this.customErrors.set(ctor, code);
      this.customErrorKeys.set(ctor, this.ownPluginKey);
    }
    return this;
  }

  onStart(
    fn: AppLifecycleHook<Singleton['store'], Singleton['decorator']>
  ): this {
    this.startHooks.push({ fn, pluginKey: this.ownPluginKey });
    return this;
  }

  onStop(
    fn: AppLifecycleHook<Singleton['store'], Singleton['decorator']>
  ): this {
    this.stopHooks.push({ fn, pluginKey: this.ownPluginKey });
    return this;
  }

  async runStartHooks(server: ZeeServer): Promise<void> {
    this._lifecyclePhase = 'starting';
    if (this.startHooks.length > 0) {
      const ctx = {
        ...this.decorators,
        store: this.storeState,
        server,
      };
      for (let i = 0; i < this.startHooks.length; i++) {
        await this.startHooks[i]!.fn(ctx);
      }
    }
    this._lifecyclePhase = 'running';
  }

  async runStopHooks(server: ZeeServer): Promise<void> {
    this._lifecyclePhase = 'stopping';
    if (this.stopHooks.length === 0) return;
    const ctx = {
      ...this.decorators,
      store: this.storeState,
      server,
    };
    for (let i = this.stopHooks.length - 1; i >= 0; i--) {
      await this.stopHooks[i]!.fn(ctx);
    }
  }

  compile(): this {
    if (this.pendingInits.length > 0) {
      throw new Error(
        'Cannot compile synchronously while async plugins are pending. Call "await app.ready()" first.'
      );
    }
    const compileConfig: PipelineCompileConfig = {
      store: this.storeState,
      decorators: this.decorators,
      defaultHeaders: this.config.defaultHeaders,
      cookieDefaults: this.config.cookie,
      maxBodySize: this.config.maxBodySize ?? DEFAULT_MAX_BODY_SIZE,
      isProduction: isProductionEnv(this.config.production),
      strictPath: this.config.strictPath ?? false,
      onConflict: this.config.onConflict ?? 'error',
      customErrors: this.customErrors,
      appHooks: this.hooks,
      getServer: () => this.server,
    };

    for (let i = 0; i < this.routeHistory.length; i++) {
      const routeDef = this.routeHistory[i]!;
      routeDef.compiled = compileRoutePipeline(routeDef, compileConfig);
    }

    this.compiledHandler = compileGeneralHandler(this.router, compileConfig);
    this.bunStaticRoutes = collectBunStaticRoutes(
      this.router,
      compileConfig,
      this.wsRouteHistory
    );
    this.bunServeRoutes = collectBunServeRoutes(
      this.router,
      this.routeHistory,
      compileConfig,
      this.wsRouteHistory
    );
    this.compiledNodeHandler =
      typeof (globalThis as { Bun?: unknown }).Bun === 'undefined'
        ? compileNodeDispatcher(this.router, compileConfig)
        : null;
    return this;
  }

  getBunStaticRoutes(): BunStaticRoutesMap | undefined {
    if (!this.compiledHandler) {
      this.compile();
    }
    return this.bunStaticRoutes;
  }

  getBunServeRoutes(): BunServeRoutesMap | undefined {
    if (!this.compiledHandler) {
      this.compile();
    }
    return this.bunServeRoutes;
  }

  tryHandleNodeDirect(
    rawReq: unknown,
    rawRes: unknown,
    options?: NodeDirectRequestOptions
  ): boolean {
    if (!this.compiledNodeHandler) return false;
    return this.compiledNodeHandler(
      rawReq as NodeIncomingMessageLike,
      rawRes as NodeServerResponseLike,
      options
    );
  }

  async listen(
    options: number | string | ListenOptions = 3000,
    callback?: ListenCallback
  ): Promise<ZeeServer> {
    if (this.server) {
      throw new Error(
        'Server is already listening. Call app.stop() before listening again.'
      );
    }

    await this.ready();

    let resolvedOptions: ListenOptions;
    if (typeof options === 'number') {
      resolvedOptions = { port: options };
    } else if (typeof options === 'string') {
      if (!/^\d+$/.test(options)) {
        throw new Error(`Invalid port "${options}". Expected a numeric port.`);
      }
      resolvedOptions = { port: Number(options) };
    } else {
      resolvedOptions = options;
    }

    let adapter: RuntimeAdapter;
    if (this.config.adapter) {
      adapter = this.config.adapter;
    } else if (typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined') {
      const { bunAdapter } = await import('../adapters/bun.ts');
      adapter = bunAdapter();
    } else {
      const { nodeAdapter } = await import('../adapters/node.ts');
      adapter = nodeAdapter();
    }

    this._lifecyclePhase = 'starting';
    let server: ZeeServer;
    try {
      server = await adapter.serve(this, resolvedOptions);
      this.server = server;
      if (this._lifecyclePhase === 'starting') {
        this._lifecyclePhase = 'running';
      }
    } catch (err) {
      this._lifecyclePhase = 'stopped';
      throw err;
    }
    if (callback) {
      callback(server);
    }
    return server;
  }

  async stop(closeActiveConnections = false): Promise<void> {
    if (!this.server) return;
    this._lifecyclePhase = 'stopping';
    const active = this.server;
    this.server = null;
    try {
      await active.stop(closeActiveConnections);
    } finally {
      this._lifecyclePhase = 'stopped';
    }
  }
}

type MethodPrefix<M extends HTTPMethod> = M;

function toHookContainers<T extends Function>(
  val: T | T[] | undefined,
  pluginKey?: string
): HookContainer<T>[] {
  if (!val) return [];
  const arr = Array.isArray(val) ? val : [val];
  return arr.map((fn) => ({ fn, scope: 'local', pluginKey }));
}

function expandMacrosFromOptions(
  options: InternalRouteOptions,
  macros: Record<string, any>,
  pluginKey?: string
): { hooks: Partial<LifeCycleStore>; options: InternalRouteOptions } {
  const macroHooks: Partial<LifeCycleStore> = {};
  const macroOpts: InternalRouteOptions = {};

  const matchedConfigs: MacroHookConfig<any>[] = [];
  const macroNames = Object.keys(macros);
  for (let i = 0; i < macroNames.length; i++) {
    const name = macroNames[i]!;
    if (!(name in options)) continue;
    const arg = options[name];
    if (arg === undefined || arg === false) continue;

    const def = macros[name];
    const config: MacroHookConfig<any> =
      typeof def === 'function' ? def(arg) : def;
    if (!config || typeof config !== 'object') continue;
    matchedConfigs.push(config);
  }

  matchedConfigs.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  for (let i = 0; i < matchedConfigs.length; i++) {
    const config = matchedConfigs[i]!;

    const pushStage = (
      stage: keyof LifeCycleStore,
      val: any
    ) => {
      if (!val) return;
      const items = toHookContainers(val, pluginKey);
      const existing = macroHooks[stage] as HookContainer<any>[] | undefined;
      if (!existing) {
        (macroHooks as Record<string, unknown>)[stage] = items;
      } else {
        existing.push(...items);
      }
    };

    pushStage('parse', config.parse ?? config.onParse);
    pushStage('transform', config.transform ?? config.onTransform);
    pushStage('derive', config.derive);
    pushStage('beforeHandle', config.beforeHandle ?? config.onBeforeHandle);
    pushStage('resolve', config.resolve);
    pushStage('afterHandle', config.afterHandle ?? config.onAfterHandle);
    pushStage('mapResponse', config.mapResponse ?? config.onMapResponse);
    pushStage('error', config.error ?? config.onError);
    pushStage('afterResponse', config.afterResponse ?? config.onAfterResponse);

    if (config.body) macroOpts.body = config.body;
    if (config.query) macroOpts.query = config.query;
    if (config.params) macroOpts.params = config.params;
    if (config.headers) macroOpts.headers = config.headers;
    if (config.cookie) macroOpts.cookie = config.cookie;
    if (config.response) macroOpts.response = config.response;
    if (config.detail) {
      macroOpts.detail = { ...(macroOpts.detail ?? {}), ...config.detail };
    }
  }

  return { hooks: macroHooks, options: macroOpts };
}

function createCallbackSubApp(host: Zee<any, any, any, any, any>): Zee<any, any, any, any, any> {
  const sub = new Zee({
    prefix: '',
    strictPath: host.config.strictPath,
    onConflict: host.config.onConflict,
    maxBodySize: host.config.maxBodySize,
    production: host.config.production,
  });
  const s = sub as any;
  const h = host as any;
  Object.assign(s.storeState, h.storeState);
  Object.assign(s.decorators, h.decorators);
  Object.assign(s.macros, h.macros);
  Object.assign(s.models, h.models);
  h.customErrors.forEach((code: string, ctor: Function) =>
    s.customErrors.set(ctor, code)
  );
  h.registeredPlugins.forEach((k: string) =>
    s.registeredPlugins.add(k)
  );
  return sub;
}

function mergeZeeInstance(
  host: Zee<any, any, any, any, any>,
  plugin: Zee<any, any, any, any, any>
): void {
  const p = plugin as any;
  const h = host as any;

  const pluginKey: string | undefined = p.ownPluginKey;
  if (pluginKey && h.registeredPlugins.has(pluginKey)) {
    return;
  }

  const isAlreadySeen = (key?: string): boolean =>
    Boolean(key && h.registeredPlugins.has(key));

  // 1. Decorators, store state, models, macros, custom errors
  for (const [key, val] of Object.entries(p.decorators as Record<string, unknown>)) {
    const itemKey: string | undefined = p.decoratorKeys.get(key);
    if (isAlreadySeen(itemKey)) continue;
    h.decorators[key] = val;
    h.decoratorKeys.set(key, itemKey);
  }

  for (const [key, val] of Object.entries(p.storeState as Record<string, unknown>)) {
    const itemKey: string | undefined = p.storeKeys.get(key);
    if (isAlreadySeen(itemKey)) continue;
    h.storeState[key] = val;
    h.storeKeys.set(key, itemKey);
  }

  for (const [key, schema] of Object.entries(p.models as Record<string, AnySchema>)) {
    const itemKey: string | undefined = p.modelKeys.get(key);
    if (isAlreadySeen(itemKey)) continue;
    h.models[key] = schema;
    h.modelKeys.set(key, itemKey);
  }

  for (const [key, macroDef] of Object.entries(p.macros as Record<string, any>)) {
    const itemKey: string | undefined = p.macroKeys.get(key);
    if (isAlreadySeen(itemKey)) continue;
    h.macros[key] = macroDef;
    h.macroKeys.set(key, itemKey);
  }

  (p.customErrors as Map<Function, string>).forEach((code, ctor) => {
    const itemKey: string | undefined = p.customErrorKeys.get(ctor);
    if (isAlreadySeen(itemKey)) return;
    h.customErrors.set(ctor, code);
    h.customErrorKeys.set(ctor, itemKey);
  });

  // 2. App lifecycle start/stop hooks
  for (let i = 0; i < p.startHooks.length; i++) {
    const container: AppLifecycleHookContainer = p.startHooks[i]!;
    if (isAlreadySeen(container.pluginKey)) continue;
    h.startHooks.push(container);
  }
  for (let i = 0; i < p.stopHooks.length; i++) {
    const container: AppLifecycleHookContainer = p.stopHooks[i]!;
    if (isAlreadySeen(container.pluginKey)) continue;
    h.stopHooks.push(container);
  }

  // 3. Separate plugin hooks by encapsulation scope:
  //    - 'local' -> baked only onto plugin's own routes
  //    - 'scoped' -> promoted one level to host as 'local'
  //    - 'global' -> promoted to host as 'global'
  const pluginLocalHooks: Partial<LifeCycleStore> = {};
  for (const stage of HOOK_STAGES) {
    const list: HookContainer<any>[] = p.hooks[stage];
    const localList: HookContainer<any>[] = [];
    for (let i = 0; i < list.length; i++) {
      const container = list[i]!;
      if (isAlreadySeen(container.pluginKey)) continue;
      if (container.scope === 'global') {
        h.hooks[stage].push({ ...container, scope: 'global' });
      } else if (container.scope === 'scoped') {
        h.hooks[stage].push({ ...container, scope: 'local' });
      } else {
        localList.push(container);
      }
    }
    if (localList.length > 0) {
      (pluginLocalHooks[stage] as HookContainer<any>[]) = localList;
    }
  }

  // 4. Mount plugin routes into host (applying host prefix, guard, and plugin-local hooks)
  const hostPrefix: string = h.config.prefix ?? '';
  const hostGuardHooks: Partial<LifeCycleStore> | null = h.guardHooks;
  const hostGuardOptions: InternalRouteOptions | null = h.guardOptions;

  for (let i = 0; i < p.routeHistory.length; i++) {
    const def: RouteDefinition = p.routeHistory[i]!;
    if (isAlreadySeen(def.pluginKey)) continue;

    const fullPath = joinPrefix(hostPrefix, def.path);
    const mergedHooks: Partial<LifeCycleStore> = {};
    for (const stage of HOOK_STAGES) {
      const gList = hostGuardHooks?.[stage] ?? [];
      const pList = pluginLocalHooks[stage] ?? [];
      const dList = def.hooks[stage] ?? [];
      if (gList.length > 0 || pList.length > 0 || dList.length > 0) {
        (mergedHooks[stage] as HookContainer<any>[]) = [
          ...gList,
          ...pList,
          ...dList,
        ];
      }
    }

    const mergedOptions: InternalRouteOptions = hostGuardOptions
      ? {
          ...hostGuardOptions,
          ...def.options,
          body: def.options.body ?? hostGuardOptions.body,
          query: def.options.query ?? hostGuardOptions.query,
          params: def.options.params ?? hostGuardOptions.params,
          headers: def.options.headers ?? hostGuardOptions.headers,
          cookie: def.options.cookie ?? hostGuardOptions.cookie,
          response: def.options.response ?? hostGuardOptions.response,
          detail:
            hostGuardOptions.detail || def.options.detail
              ? { ...(hostGuardOptions.detail ?? {}), ...(def.options.detail ?? {}) }
              : undefined,
        }
      : { ...def.options };

    const routeCopy: RouteDefinition = {
      method: def.method,
      path: fullPath,
      handler: def.handler,
      hooks: mergedHooks,
      options: mergedOptions,
      pluginKey: def.pluginKey,
    };

    h.router.add(routeCopy.method as HTTPMethod, routeCopy.path, routeCopy);
    h.routeHistory.push(routeCopy);
  }

  for (let i = 0; i < p.wsRouteHistory.length; i++) {
    const def: RouteDefinition = p.wsRouteHistory[i]!;
    if (isAlreadySeen(def.pluginKey)) continue;

    const fullPath = joinPrefix(hostPrefix, def.path);
    const mergedHooks: Partial<LifeCycleStore> = {};
    for (const stage of HOOK_STAGES) {
      const gList = hostGuardHooks?.[stage] ?? [];
      const pList = pluginLocalHooks[stage] ?? [];
      const dList = def.hooks[stage] ?? [];
      if (gList.length > 0 || pList.length > 0 || dList.length > 0) {
        (mergedHooks[stage] as HookContainer<any>[]) = [
          ...gList,
          ...pList,
          ...dList,
        ];
      }
    }
    const mergedOptions: InternalRouteOptions = hostGuardOptions
      ? {
          ...hostGuardOptions,
          ...def.options,
          query: def.options.query ?? hostGuardOptions.query,
          params: def.options.params ?? hostGuardOptions.params,
          headers: def.options.headers ?? hostGuardOptions.headers,
          cookie: def.options.cookie ?? hostGuardOptions.cookie,
        }
      : { ...def.options };

    const wsCopy: RouteDefinition = {
      method: 'WS',
      path: fullPath,
      handler: def.handler,
      hooks: mergedHooks,
      options: mergedOptions,
      pluginKey: def.pluginKey,
    };

    h.router.add('WS', wsCopy.path, wsCopy);
    h.wsRouteHistory.push(wsCopy);
  }

  if (p.wsBridge && !h.wsBridge) {
    h.wsBridge = p.wsBridge;
    h.wsBridge.bindApp?.(host);
  }

  for (let i = 0; i < p.hostReceivers.length; i++) {
    const fn = p.hostReceivers[i]!;
    fn(host);
    h.hostReceivers.push(fn);
  }

  // 5. Record plugin checksums for future deduplication (direct + diamond dependencies)
  if (pluginKey) {
    h.registeredPlugins.add(pluginKey);
  }
  (p.registeredPlugins as Set<string>).forEach((k) => h.registeredPlugins.add(k));
}
