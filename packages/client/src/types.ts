import type {
  InferZeeRouteContracts,
  MaybePromise,
  Prettify,
  RouteContractEntry,
  Zee,
} from '@zee-js/zee';

export type ClientQueryPrimitive = string | number | boolean | Date | null | undefined;
export type ClientQueryValue = ClientQueryPrimitive | readonly ClientQueryPrimitive[];

export interface SSEClientEvent<Data = unknown> {
  event?: string;
  data: Data;
  id?: string;
  retry?: number;
}

export interface ClientConfig {
  /** Custom fetch implementation (defaults to globalThis.fetch or app.fetch). */
  fetcher?: typeof fetch;
  /** Default headers object, Headers, or async/sync factory evaluated on each request. */
  headers?: HeadersInit | (() => MaybePromise<HeadersInit | undefined>);
  /** Fetch credentials mode ('include' | 'same-origin' | 'omit'). */
  credentials?: RequestCredentials;
  /**
   * Maintains an in-memory Set-Cookie jar across requests.
   * Defaults to true when passed an in-process Zee app instance, false for URL bases.
   */
  cookieJar?: boolean;
  /** When true, throws ClientHttpError on non-2xx/3xx responses instead of returning { error }. */
  throwHttpError?: boolean;
  /** Hook invoked before dispatching the HTTP request. Can modify and return RequestInit. */
  onRequest?: (url: string, init: RequestInit) => MaybePromise<RequestInit | void>;
  /** Hook invoked after receiving the Response. Can inspect or replace the Response. */
  onResponse?: (response: Response) => MaybePromise<Response | void>;
}

export interface ClientHttpErrorShape<Status extends number = number, Value = unknown> {
  readonly name: string;
  readonly message: string;
  readonly status: Status;
  readonly value: Value;
  readonly headers: Headers;
  readonly response: Response;
}

export type SuccessStatusCode = 200 | 201 | 202 | 203 | 204 | 205 | 206 | 207 | 208 | 226;

type NormalizeSuccessPayload<T> =
  T extends AsyncIterable<any> ? AsyncGenerator<SSEClientEvent, void, unknown> : T;

type SuccessStatuses<M extends Record<number, unknown>> = Extract<
  keyof M & number,
  SuccessStatusCode
>;

type ErrorStatuses<M extends Record<number, unknown>> = Exclude<
  keyof M & number,
  SuccessStatusCode
>;

type ExtractSuccessData<M extends Record<number, unknown>> =
  [SuccessStatuses<M>] extends [never]
    ? unknown
    : NormalizeSuccessPayload<M[SuccessStatuses<M>]>;

type ExtractSuccessStatus<M extends Record<number, unknown>> =
  [SuccessStatuses<M>] extends [never] ? 200 : SuccessStatuses<M>;

type BuildErrorUnion<M extends Record<number, unknown>> =
  [ErrorStatuses<M>] extends [never]
    ? ClientHttpErrorShape<number, unknown>
    : {
        [Code in ErrorStatuses<M>]: ClientHttpErrorShape<Code, M[Code]>;
      }[ErrorStatuses<M>];

type ExtractErrorStatus<M extends Record<number, unknown>> =
  [ErrorStatuses<M>] extends [never] ? number : ErrorStatuses<M>;

export type ClientResponse<ResponseMap extends Record<number, unknown>> =
  | {
      readonly data: ExtractSuccessData<ResponseMap>;
      readonly error: null;
      readonly status: ExtractSuccessStatus<ResponseMap>;
      readonly ok: true;
      readonly headers: Headers;
      readonly response: Response;
    }
  | {
      readonly data: null;
      readonly error: BuildErrorUnion<ResponseMap>;
      readonly status: ExtractErrorStatus<ResponseMap>;
      readonly ok: false;
      readonly headers: Headers;
      readonly response: Response;
    };

type IsOptionalObject<T> = [T] extends [undefined]
  ? true
  : [T] extends [void]
    ? true
    : unknown extends T
      ? true
      : {} extends T
        ? true
        : false;

type NormalizeQueryField<Q> = [Q] extends [undefined]
  ? Record<string, ClientQueryValue> | undefined
  : Q;

type NormalizeHeadersField<H> = [H] extends [undefined]
  ? Record<string, string | undefined> | Headers
  : Partial<Record<keyof H & string, string>> & Record<string, string | undefined>;

type NormalizeCookieField<C> = [C] extends [undefined]
  ? Record<string, string | undefined>
  : Partial<Record<keyof C & string, string>> & Record<string, string | undefined>;

export type ClientCallOptions<
  C extends RouteContractEntry = RouteContractEntry
> = {
  headers?: NormalizeHeadersField<C['headers']>;
  cookies?: NormalizeCookieField<C['cookie']>;
  fetch?: Omit<RequestInit, 'method' | 'body' | 'headers'>;
} & (IsOptionalObject<C['query']> extends true
  ? { query?: NormalizeQueryField<C['query']> }
  : { query: NormalizeQueryField<C['query']> });

type HasRequiredCallOptions<C extends RouteContractEntry> =
  IsOptionalObject<C['query']> extends false ? true : false;

type NormalizeBodyArg<B> = unknown extends B
  ? unknown
  : [B] extends [undefined]
    ? undefined
    : B;

type IsBodyRequired<B> = unknown extends B
  ? false
  : [B] extends [undefined]
    ? false
    : [B] extends [void]
      ? false
      : {} extends B
        ? false
        : true;

type NoBodyMethodSignature<C extends RouteContractEntry> =
  HasRequiredCallOptions<C> extends true
    ? (options: ClientCallOptions<C>) => Promise<ClientResponse<C['response']>>
    : (options?: ClientCallOptions<C>) => Promise<ClientResponse<C['response']>>;

type BodyMethodSignature<C extends RouteContractEntry> =
  IsBodyRequired<C['body']> extends true
    ? HasRequiredCallOptions<C> extends true
      ? (
          body: NormalizeBodyArg<C['body']>,
          options: ClientCallOptions<C>
        ) => Promise<ClientResponse<C['response']>>
      : (
          body: NormalizeBodyArg<C['body']>,
          options?: ClientCallOptions<C>
        ) => Promise<ClientResponse<C['response']>>
    : HasRequiredCallOptions<C> extends true
      ? (
          body: NormalizeBodyArg<C['body']> | undefined,
          options: ClientCallOptions<C>
        ) => Promise<ClientResponse<C['response']>>
      : (
          body?: NormalizeBodyArg<C['body']>,
          options?: ClientCallOptions<C>
        ) => Promise<ClientResponse<C['response']>>;

type SplitSegments<S extends string> = S extends ''
  ? []
  : S extends `${infer Head}/${infer Tail}`
    ? Head extends ''
      ? SplitSegments<Tail>
      : [Head, ...SplitSegments<Tail>]
    : [S];

type SplitPath<Path extends string> = Path extends '' | '/'
  ? []
  : Path extends `/${infer Rest}`
    ? SplitSegments<Rest>
    : SplitSegments<Path>;

type RouteEntryRecord<Contracts extends Record<string, RouteContractEntry>> = {
  [K in keyof Contracts & string]: K extends `${infer Method} ${infer Path}`
    ? {
        method: Lowercase<Method>;
        segs: SplitPath<Path>;
        contract: Contracts[K];
      }
    : never;
}[keyof Contracts & string];

type IsDynamicSeg<S extends string> = S extends `:${string}` | `*${string}` ? true : false;

type StaticHeads<Entries> = Entries extends {
  segs: [infer Head extends string, ...string[]];
}
  ? IsDynamicSeg<Head> extends true
    ? never
    : Head
  : never;

type ShiftStatic<Entries, Head extends string> = Entries extends {
  method: infer M;
  segs: [Head, ...infer Tail extends string[]];
  contract: infer C;
}
  ? { method: M; segs: Tail; contract: C }
  : never;

type DynamicEntries<Entries> = Entries extends {
  segs: [infer Head extends string, ...string[]];
}
  ? IsDynamicSeg<Head> extends true
    ? Entries
    : never
  : never;

type OptionalTrailingLeafEntries<Entries> = Entries extends {
  method: infer M;
  segs: [`:${string}?`];
  contract: infer C;
}
  ? { method: M; segs: []; contract: C }
  : never;

type LeafEntriesOf<Entries> =
  | Extract<Entries, { segs: [] }>
  | OptionalTrailingLeafEntries<Entries>;

type MatchMethodEntry<LeafEntries, M extends string> = Extract<
  LeafEntries,
  { method: M | 'all' }
>;

type MergeMethodContracts<Matched> = [Matched] extends [never]
  ? never
  : Matched extends { contract: infer C extends RouteContractEntry }
    ? C
    : never;

type MethodFnFor<LeafEntries, M extends string> =
  [MatchMethodEntry<LeafEntries, M>] extends [never]
    ? never
    : MergeMethodContracts<MatchMethodEntry<LeafEntries, M>> extends infer C extends RouteContractEntry
      ? M extends 'get' | 'head'
        ? NoBodyMethodSignature<C>
        : BodyMethodSignature<C>
      : never;

type ClientLeafMethods<LeafEntries> = {
  [M in 'get' | 'head' | 'post' | 'put' | 'patch' | 'delete' | 'options' as [
    MatchMethodEntry<LeafEntries, M>
  ] extends [never]
    ? never
    : M]: MethodFnFor<LeafEntries, M>;
};

type GetParamField<Params, Name extends string> =
  Params extends Record<string, any>
    ? Name extends keyof Params
      ? Params[Name]
      : string
    : string;

type ParamInputValue<V> =
  [V] extends [undefined]
    ? string | number
    : Exclude<V, undefined> extends number
      ? number | `${number}`
      : Exclude<V, undefined> extends boolean
        ? boolean | 'true' | 'false'
        : Exclude<V, undefined> extends string
          ? string extends Exclude<V, undefined>
            ? string | number
            : Exclude<V, undefined>
          : string | number;

type ParamObjectForEntry<E> = E extends {
  segs: [infer Head extends string, ...string[]];
  contract: infer C extends RouteContractEntry;
}
  ? Head extends `:${infer Name}?`
    ? { [K in Name]?: ParamInputValue<GetParamField<C['params'], Name>> }
    : Head extends `:${infer Name}`
      ? { [K in Name]: ParamInputValue<GetParamField<C['params'], Name>> }
      : Head extends `*${infer Wild}`
        ? Wild extends ''
          ? { '*': string }
          : { [K in Wild]: string }
        : never
  : never;

type SegMatchesParamKey<Head extends string, Key extends PropertyKey> =
  Head extends `:${infer Name}?`
    ? Name extends Key
      ? true
      : false
    : Head extends `:${infer Name}`
      ? Name extends Key
        ? true
        : false
      : Head extends `*${infer Wild}`
        ? (Wild extends '' ? '*' : Wild) extends Key
          ? true
          : false
        : false;

type ShiftDynamicForArg<Dyn, Arg> = Dyn extends {
  method: infer M;
  segs: [infer Head extends string, ...infer Tail extends string[]];
  contract: infer C;
}
  ? SegMatchesParamKey<Head, keyof Arg> extends true
    ? { method: M; segs: Tail; contract: C }
    : never
  : never;

type ShiftAllDynamic<Dyn> = Dyn extends {
  method: infer M;
  segs: [string, ...infer Tail extends string[]];
  contract: infer C;
}
  ? { method: M; segs: Tail; contract: C }
  : never;

type AllDynamicOptional<Dyn> = [
  Exclude<
    Dyn,
    { segs: [`:${string}?`, ...string[]] }
  >
] extends [never]
  ? true
  : false;

type ClientDynamicCallable<Entries> = [DynamicEntries<Entries>] extends [never]
  ? unknown
  : AllDynamicOptional<DynamicEntries<Entries>> extends true
    ? <const P extends ParamObjectForEntry<DynamicEntries<Entries>>>(
        params?: P
      ) => ClientNode<
        [keyof P] extends [never]
          ? ShiftAllDynamic<DynamicEntries<Entries>>
          : ShiftDynamicForArg<DynamicEntries<Entries>, P>
      >
    : <const P extends ParamObjectForEntry<DynamicEntries<Entries>>>(
        params: P
      ) => ClientNode<ShiftDynamicForArg<DynamicEntries<Entries>, P>>;

type ClientStaticChildren<Entries> = {
  [H in StaticHeads<Entries>]: ClientNode<ShiftStatic<Entries, H>>;
};

export interface ClientUrlOptions {
  query?: Record<string, ClientQueryValue>;
}

export interface ClientNodeHelpers {
  /** Returns the resolved URL string for the current path segment. */
  $url(options?: ClientUrlOptions): string;
}

export type ClientNode<Entries> = ClientDynamicCallable<Entries> &
  ClientLeafMethods<LeafEntriesOf<Entries>> &
  ClientStaticChildren<Entries> &
  ClientNodeHelpers;

export type DirectCallOptions<C extends RouteContractEntry> = {
  headers?: NormalizeHeadersField<C['headers']>;
  cookies?: NormalizeCookieField<C['cookie']>;
  fetch?: Omit<RequestInit, 'method' | 'body' | 'headers'>;
} & (IsOptionalObject<C['params']> extends true
  ? {
      params?: {
        [K in keyof C['params']]?: ParamInputValue<C['params'][K]>;
      };
    }
  : {
      params: {
        [K in keyof C['params']]: ParamInputValue<C['params'][K]>;
      };
    }) &
  (IsOptionalObject<C['query']> extends true
    ? { query?: NormalizeQueryField<C['query']> }
    : { query: NormalizeQueryField<C['query']> }) &
  (IsBodyRequired<C['body']> extends true
    ? { body: NormalizeBodyArg<C['body']> }
    : { body?: NormalizeBodyArg<C['body']> });

export interface ZeeClientRootHelpers<App> {
  /** Direct method+path RPC call using Zee route keys (e.g. 'GET /users/:id'). */
  $fetch<const Key extends keyof InferZeeRouteContracts<App> & string>(
    routeKey: Key,
    options?: DirectCallOptions<
      InferZeeRouteContracts<App>[Key] extends RouteContractEntry
        ? InferZeeRouteContracts<App>[Key]
        : RouteContractEntry
    >
  ): Promise<
    ClientResponse<
      InferZeeRouteContracts<App>[Key] extends RouteContractEntry
        ? InferZeeRouteContracts<App>[Key]['response']
        : Record<number, unknown>
    >
  >;
  /** Cookie store populated when `cookieJar: true` is enabled. */
  readonly $cookies: Map<string, string>;
  /** Clears the in-memory cookie jar. */
  $clearCookies(): void;
}

export type ZeeClient<App extends Zee<any, any, any, any, any, any>> = Prettify<
  ClientNode<
    RouteEntryRecord<
      InferZeeRouteContracts<App> extends Record<string, RouteContractEntry>
        ? InferZeeRouteContracts<App>
        : {}
    >
  >
> &
  ZeeClientRootHelpers<App>;
