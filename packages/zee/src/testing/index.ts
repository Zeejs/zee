import type { ListenOptions, ZeeServer } from '../adapters/types.ts';
import type { Zee } from '../core/app.ts';
import type { Prettify } from '../core/types.ts';

export type InferZeeRoutes<App> =
  App extends Zee<any, any, any, infer Routes, any> ? Routes : Record<string, unknown>;

type ExtractMethod<Key extends string> = Key extends `${infer M} ${string}` ? M : string;
type ExtractRoutePath<Key extends string> = Key extends `${string} ${infer P}` ? P : Key;

type ExtractRouteParams<Path extends string> =
  Path extends `${string}/:${infer Param}/${infer Rest}`
    ? (Param extends `${infer Opt}?`
        ? { [K in Opt]?: string }
        : { [K in Param]: string }) &
        ExtractRouteParams<`/${Rest}`>
    : Path extends `${string}/:${infer Param}`
      ? Param extends `${infer Opt}?`
        ? { [K in Opt]?: string }
        : { [K in Param]: string }
      : Path extends `${string}/*${infer Wild}`
        ? Wild extends ''
          ? { '*': string }
          : { [K in Wild]: string }
        : Record<string, string>;

export interface TestRequestOptions<
  Params = Record<string, string>,
  Body = unknown,
  Query = Record<string, string | number | boolean | undefined>
> {
  params?: Params;
  query?: Query;
  headers?: Record<string, string> | Headers;
  cookies?: Record<string, string>;
  body?: Body;
}

export interface TestResult<Data = unknown> {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly data: Data;
  readonly error: unknown;
  readonly response: Response;
}

export interface TestClientOptions {
  baseUrl?: string;
  headers?: Record<string, string>;
  cookieJar?: boolean;
}

export interface ZeeTestClient<App extends Zee<any, any, any, any, any>> {
  readonly cookies: Map<string, string>;
  clearCookies(): void;
  request<Data = unknown>(
    method: string,
    path: string,
    options?: TestRequestOptions
  ): Promise<TestResult<Data>>;
  call<const Key extends keyof InferZeeRoutes<App> & string>(
    routeKey: Key,
    options?: TestRequestOptions<
      Prettify<ExtractRouteParams<ExtractRoutePath<Key>>>
    >
  ): Promise<TestResult<InferZeeRoutes<App>[Key]>>;
  get<Data = unknown>(
    path: string,
    options?: Omit<TestRequestOptions, 'body'>
  ): Promise<TestResult<Data>>;
  post<Data = unknown>(
    path: string,
    options?: TestRequestOptions
  ): Promise<TestResult<Data>>;
  put<Data = unknown>(
    path: string,
    options?: TestRequestOptions
  ): Promise<TestResult<Data>>;
  patch<Data = unknown>(
    path: string,
    options?: TestRequestOptions
  ): Promise<TestResult<Data>>;
  delete<Data = unknown>(
    path: string,
    options?: TestRequestOptions
  ): Promise<TestResult<Data>>;
  head(
    path: string,
    options?: Omit<TestRequestOptions, 'body'>
  ): Promise<TestResult<null>>;
  options<Data = unknown>(
    path: string,
    options?: TestRequestOptions
  ): Promise<TestResult<Data>>;
}

function interpolatePath(
  template: string,
  params?: Record<string, string | undefined>
): string {
  if (!params) return template;
  let out = template;
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    const encoded = encodeURIComponent(value);
    if (key === '*') {
      out = out.replace(/\*$/, value);
    } else {
      out = out.replace(new RegExp(`:${key}\\??`, 'g'), encoded);
    }
  }
  // Remove unresolved optional params (/:opt?) cleanly
  out = out.replace(/\/:[^/]+\?/g, '');
  return out || '/';
}

function isBodyInitLike(value: unknown): value is BodyInit {
  return (
    typeof value === 'string' ||
    value instanceof Uint8Array ||
    value instanceof ArrayBuffer ||
    (typeof Blob !== 'undefined' && value instanceof Blob) ||
    (typeof FormData !== 'undefined' && value instanceof FormData) ||
    (typeof URLSearchParams !== 'undefined' && value instanceof URLSearchParams) ||
    (typeof ReadableStream !== 'undefined' && value instanceof ReadableStream)
  );
}

function parseSetCookiePair(headerValue: string): [string, string, boolean] | null {
  const firstSemi = headerValue.indexOf(';');
  const pair = (firstSemi === -1 ? headerValue : headerValue.slice(0, firstSemi)).trim();
  const eq = pair.indexOf('=');
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const rawValue = pair.slice(eq + 1).trim();
  let value = rawValue;
  if (rawValue.includes('%')) {
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      value = rawValue;
    }
  }
  const lower = headerValue.toLowerCase();
  const deleted =
    rawValue === '' ||
    lower.includes('max-age=0') ||
    lower.includes('expires=thu, 01 jan 1970');
  return [name, value, deleted];
}

async function parseResponseBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 304) return null;
  const ct = (response.headers.get('content-type') ?? '').toLowerCase();
  const text = await response.text();
  if (text.length === 0) return null;
  if (ct.includes('application/json') || ct.includes('+json')) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

export function createTestClient<App extends Zee<any, any, any, any, any>>(
  app: App,
  clientOptions: TestClientOptions = {}
): ZeeTestClient<App> {
  const baseUrl = clientOptions.baseUrl ?? 'http://localhost';
  const useJar = clientOptions.cookieJar ?? true;
  const cookieStore = new Map<string, string>();
  let readyDone = false;

  const ensureReady = async () => {
    if (!readyDone) {
      await app.ready();
      readyDone = true;
    }
  };

  const dispatch = async <Data = unknown>(
    method: string,
    rawPath: string,
    opts: TestRequestOptions = {}
  ): Promise<TestResult<Data>> => {
    await ensureReady();

    const interpolated = interpolatePath(
      rawPath,
      opts.params as Record<string, string | undefined> | undefined
    );
    const url = new URL(interpolated.startsWith('/') ? interpolated : `/${interpolated}`, baseUrl);

    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined) {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const headers = new Headers(clientOptions.headers);
    if (opts.headers) {
      const extra =
        opts.headers instanceof Headers
          ? opts.headers
          : Object.entries(opts.headers);
      if (extra instanceof Headers) {
        extra.forEach((v, k) => headers.set(k, v));
      } else {
        for (const [k, v] of extra) headers.set(k, v);
      }
    }

    const mergedCookies: string[] = [];
    if (useJar && cookieStore.size > 0) {
      for (const [k, v] of cookieStore.entries()) {
        mergedCookies.push(`${k}=${encodeURIComponent(v)}`);
      }
    }
    if (opts.cookies) {
      for (const [k, v] of Object.entries(opts.cookies)) {
        mergedCookies.push(`${k}=${encodeURIComponent(v)}`);
      }
    }
    if (mergedCookies.length > 0 && !headers.has('cookie')) {
      headers.set('cookie', mergedCookies.join('; '));
    }

    let body: BodyInit | undefined;
    const upperMethod = method.toUpperCase();
    if (opts.body !== undefined && upperMethod !== 'GET' && upperMethod !== 'HEAD') {
      if (isBodyInitLike(opts.body)) {
        body = opts.body;
      } else {
        body = JSON.stringify(opts.body);
        if (!headers.has('content-type')) {
          headers.set('content-type', 'application/json');
        }
      }
    }

    const request = new Request(url.toString(), {
      method: upperMethod,
      headers,
      body,
    });

    const response = await app.fetch(request);

    if (useJar) {
      const setCookies = response.headers.getSetCookie();
      for (const raw of setCookies) {
        const parsed = parseSetCookiePair(raw);
        if (!parsed) continue;
        const [name, val, deleted] = parsed;
        if (deleted) cookieStore.delete(name);
        else cookieStore.set(name, val);
      }
    }

    const parsedBody = upperMethod === 'HEAD' ? null : await parseResponseBody(response);
    const ok = response.status >= 200 && response.status < 400;

    return {
      status: response.status,
      ok,
      headers: response.headers,
      data: (ok ? parsedBody : null) as Data,
      error: ok ? null : parsedBody,
      response,
    };
  };

  return {
    cookies: cookieStore,
    clearCookies() {
      cookieStore.clear();
    },
    request: dispatch,
    call(routeKey, options) {
      const spaceIdx = routeKey.indexOf(' ');
      if (spaceIdx <= 0) {
        return dispatch('GET', routeKey, options as TestRequestOptions) as any;
      }
      const method = routeKey.slice(0, spaceIdx) as ExtractMethod<typeof routeKey>;
      const routePath = routeKey.slice(spaceIdx + 1);
      return dispatch(method, routePath, options as TestRequestOptions) as any;
    },
    get(path, options) {
      return dispatch('GET', path, options);
    },
    post(path, options) {
      return dispatch('POST', path, options);
    },
    put(path, options) {
      return dispatch('PUT', path, options);
    },
    patch(path, options) {
      return dispatch('PATCH', path, options);
    },
    delete(path, options) {
      return dispatch('DELETE', path, options);
    },
    head(path, options) {
      return dispatch<null>('HEAD', path, options);
    },
    options(path, options) {
      return dispatch('OPTIONS', path, options);
    },
  };
}

export const testClient = createTestClient;

export interface ZeeTestServer {
  readonly server: ZeeServer;
  readonly url: URL;
  readonly origin: string;
  readonly wsOrigin: string;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  stop(closeActiveConnections?: boolean): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export async function testServer(
  app: Zee<any, any, any, any, any>,
  options: ListenOptions = {}
): Promise<ZeeTestServer> {
  const srv = await app.listen({
    port: 0,
    hostname: '127.0.0.1',
    ...options,
  });
  const origin = srv.url.origin;
  const wsOrigin = origin.replace(/^http/, 'ws');

  return {
    server: srv,
    url: srv.url,
    origin,
    wsOrigin,
    fetch(path: string, init?: RequestInit) {
      const target = path.startsWith('http://') || path.startsWith('https://')
        ? path
        : `${origin}${path.startsWith('/') ? path : `/${path}`}`;
      return globalThis.fetch(target, init);
    },
    async stop(closeActiveConnections = true) {
      await app.stop(closeActiveConnections);
    },
    async [Symbol.asyncDispose]() {
      await app.stop(true);
    },
  };
}
