import type { MaybePromise, Zee } from '@zee-js/zee';
import type {
  ClientConfig,
  ClientHttpErrorShape,
  ClientQueryValue,
  ClientUrlOptions,
  SSEClientEvent,
  ZeeClient,
} from './types.ts';

export class ClientHttpError<Status extends number = number, Value = unknown>
  extends Error
  implements ClientHttpErrorShape<Status, Value>
{
  readonly status: Status;
  readonly value: Value;
  readonly headers: Headers;
  readonly response: Response;

  constructor(
    status: Status,
    value: Value,
    response: Response,
    message?: string
  ) {
    const derived =
      message ??
      (typeof value === 'object' &&
      value !== null &&
      'error' in value &&
      typeof (value as { error: unknown }).error === 'string'
        ? (value as { error: string }).error
        : typeof value === 'object' &&
            value !== null &&
            'message' in value &&
            typeof (value as { message: unknown }).message === 'string'
          ? (value as { message: string }).message
          : `HTTP ${status}${response.statusText ? ` ${response.statusText}` : ''}`);
    super(derived);
    this.name = 'ClientHttpError';
    this.status = status;
    this.value = value;
    this.headers = response.headers;
    this.response = response;
  }
}

export const ZeeClientError = ClientHttpError;

const HTTP_METHOD_NAMES = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
]);

function isZeeAppLike(
  input: unknown
): input is Zee<any, any, any, any, any, any> {
  return (
    typeof input === 'object' &&
    input !== null &&
    typeof (input as { fetch?: unknown }).fetch === 'function'
  );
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

function normalizeBaseUrl(base: string): string {
  if (!base || base === '/') return '';
  return base.endsWith('/') ? base.slice(0, -1) : base;
}

function encodePathSegments(segments: readonly string[]): string {
  if (segments.length === 0) return '/';
  const out: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === '') continue;
    if (seg.includes('/')) {
      const sub = seg.split('/');
      for (let j = 0; j < sub.length; j++) {
        if (sub[j] !== '') out.push(encodeURIComponent(sub[j]!));
      }
    } else {
      out.push(encodeURIComponent(seg));
    }
  }
  return out.length === 0 ? '/' : `/${out.join('/')}`;
}

function appendQueryParams(
  search: URLSearchParams,
  query: Record<string, ClientQueryValue> | undefined
): void {
  if (!query) return;
  for (const [key, raw] of Object.entries(query)) {
    if (raw === undefined) continue;
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (item === undefined) continue;
        search.append(
          key,
          item instanceof Date ? item.toISOString() : String(item)
        );
      }
    } else if (raw instanceof Date) {
      search.set(key, raw.toISOString());
    } else if (raw === null) {
      search.set(key, '');
    } else {
      search.set(key, String(raw));
    }
  }
}

function buildRequestUrl(
  baseUrl: string,
  segments: readonly string[],
  query?: Record<string, ClientQueryValue>
): string {
  const path = encodePathSegments(segments);
  const search = new URLSearchParams();
  appendQueryParams(search, query);
  const qs = search.toString();
  const suffix = qs ? `${path}?${qs}` : path;
  if (!baseUrl) return suffix;
  if (baseUrl.startsWith('http://') || baseUrl.startsWith('https://')) {
    return `${baseUrl}${suffix}`;
  }
  return `${baseUrl}${suffix}`;
}

function interpolateRouteTemplate(
  template: string,
  params?: Record<string, unknown>
): string[] {
  const clean = template.startsWith('/') ? template.slice(1) : template;
  if (!clean) return [];
  const rawSegs = clean.split('/');
  const out: string[] = [];
  for (let i = 0; i < rawSegs.length; i++) {
    const seg = rawSegs[i]!;
    if (!seg) continue;
    if (seg.startsWith(':')) {
      const isOpt = seg.endsWith('?');
      const key = isOpt ? seg.slice(1, -1) : seg.slice(1);
      const val = params?.[key];
      if (val === undefined || val === null) {
        if (!isOpt) {
          out.push(seg);
        }
      } else {
        out.push(String(val));
      }
    } else if (seg.startsWith('*')) {
      const key = seg.length > 1 ? seg.slice(1) : '*';
      const val = params?.[key] ?? params?.['*'];
      if (val !== undefined && val !== null) {
        out.push(String(val));
      }
    } else {
      out.push(seg);
    }
  }
  return out;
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

function parseSseData(raw: string): unknown {
  if (raw === '') return '';
  const trimmed = raw.trim();
  if (
    trimmed === 'true' ||
    trimmed === 'false' ||
    trimmed === 'null' ||
    trimmed.startsWith('{') ||
    trimmed.startsWith('[') ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

async function* parseSseStream(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<SSEClientEvent, void, unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName: string | undefined;
  let eventId: string | undefined;
  let eventRetry: number | undefined;
  let dataLines: string[] = [];

  const flushEvent = (): SSEClientEvent | null => {
    if (
      dataLines.length === 0 &&
      eventName === undefined &&
      eventId === undefined &&
      eventRetry === undefined
    ) {
      return null;
    }
    const rawData = dataLines.join('\n');
    const out: SSEClientEvent = {
      data: parseSseData(rawData),
    };
    if (eventName !== undefined) out.event = eventName;
    if (eventId !== undefined) out.id = eventId;
    if (eventRetry !== undefined) out.retry = eventRetry;
    eventName = undefined;
    eventId = undefined;
    eventRetry = undefined;
    dataLines = [];
    return out;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        let line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);

        if (line === '') {
          const ev = flushEvent();
          if (ev !== null) yield ev;
          continue;
        }
        if (line.startsWith(':')) continue;

        const colonIdx = line.indexOf(':');
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let val = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
        if (val.startsWith(' ')) val = val.slice(1);

        if (field === 'data') {
          dataLines.push(val);
        } else if (field === 'event') {
          eventName = val;
        } else if (field === 'id') {
          eventId = val;
        } else if (field === 'retry') {
          const n = Number(val);
          if (Number.isFinite(n)) eventRetry = n;
        }
      }
    }
    const trailing = flushEvent();
    if (trailing !== null) yield trailing;
  } finally {
    reader.releaseLock();
  }
}

async function parseClientResponseBody(
  method: string,
  response: Response
): Promise<unknown> {
  if (method === 'HEAD' || response.status === 204 || response.status === 304) {
    return null;
  }
  const ct = (response.headers.get('content-type') ?? '').toLowerCase();
  if (ct.includes('text/event-stream') && response.body) {
    return parseSseStream(response.body);
  }
  if (ct.includes('application/json') || ct.includes('+json')) {
    const text = await response.text();
    if (text.length === 0) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  if (
    ct.startsWith('text/') ||
    ct.includes('xml') ||
    ct.includes('javascript') ||
    ct === ''
  ) {
    const text = await response.text();
    if (text.length === 0) return null;
    if (ct === '') {
      const first = text.trimStart()[0];
      if (first === '{' || first === '[') {
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      }
    }
    return text;
  }
  return await response.arrayBuffer();
}

function mergeHeadersInto(target: Headers, source: HeadersInit | undefined): void {
  if (!source) return;
  if (source instanceof Headers) {
    source.forEach((v, k) => target.set(k, v));
    return;
  }
  if (Array.isArray(source)) {
    for (let i = 0; i < source.length; i++) {
      const pair = source[i];
      if (pair) target.set(pair[0], pair[1]);
    }
    return;
  }
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined) target.set(k, String(v));
  }
}

/**
 * Creates a zero-codegen, end-to-end type-safe RPC client for a Zee application.
 *
 * Accepts either a base URL (e.g. `'http://localhost:3000'`) or an in-process `Zee`
 * instance (`createClient(app)`) for direct `app.fetch()` execution.
 */
export function createClient<App extends Zee<any, any, any, any, any, any>>(
  baseOrApp: string | App,
  config: ClientConfig = {}
): ZeeClient<App> {
  const isInProcess = isZeeAppLike(baseOrApp);
  const baseUrl = isInProcess
    ? 'http://localhost'
    : normalizeBaseUrl(typeof baseOrApp === 'string' ? baseOrApp : '');
  const useJar = config.cookieJar ?? isInProcess;
  const cookieStore = new Map<string, string>();
  let readyPromise: MaybePromise<unknown> | null = null;

  const ensureReady = async (): Promise<void> => {
    if (!isInProcess) return;
    if (!readyPromise && typeof (baseOrApp as { ready?: () => MaybePromise<unknown> }).ready === 'function') {
      readyPromise = (baseOrApp as { ready: () => MaybePromise<unknown> }).ready();
    }
    if (readyPromise) await readyPromise;
  };

  const execute = async (
    method: string,
    segments: readonly string[],
    bodyArg: unknown,
    callOpts: Record<string, any> = {}
  ): Promise<any> => {
    await ensureReady();

    const upperMethod = method.toUpperCase();
    const url = buildRequestUrl(baseUrl, segments, callOpts.query);

    const headers = new Headers();
    if (config.headers) {
      const resolvedDefaults =
        typeof config.headers === 'function' ? await config.headers() : config.headers;
      mergeHeadersInto(headers, resolvedDefaults);
    }
    if (callOpts.headers) {
      mergeHeadersInto(headers, callOpts.headers as HeadersInit);
    }

    const cookiePairs: string[] = [];
    if (useJar && cookieStore.size > 0) {
      for (const [k, v] of cookieStore.entries()) {
        cookiePairs.push(`${k}=${encodeURIComponent(v)}`);
      }
    }
    if (callOpts.cookies && typeof callOpts.cookies === 'object') {
      for (const [k, v] of Object.entries(callOpts.cookies)) {
        if (v !== undefined) {
          cookiePairs.push(`${k}=${encodeURIComponent(String(v))}`);
        }
      }
    }
    if (cookiePairs.length > 0 && !headers.has('cookie')) {
      headers.set('cookie', cookiePairs.join('; '));
    }

    let body: BodyInit | undefined;
    if (bodyArg !== undefined && upperMethod !== 'GET' && upperMethod !== 'HEAD') {
      if (isBodyInitLike(bodyArg)) {
        body = bodyArg;
        if (typeof bodyArg === 'string' && !headers.has('content-type')) {
          headers.set('content-type', 'text/plain; charset=utf-8');
        }
      } else {
        body = JSON.stringify(bodyArg);
        if (!headers.has('content-type')) {
          headers.set('content-type', 'application/json');
        }
      }
    }

    let init: RequestInit = {
      ...(callOpts.fetch ?? {}),
      method: upperMethod,
      headers,
      body,
    };
    if (config.credentials !== undefined && init.credentials === undefined) {
      init.credentials = config.credentials;
    }

    if (config.onRequest) {
      const updated = await config.onRequest(url, init);
      if (updated) init = updated;
    }

    const activeFetcher: typeof fetch =
      config.fetcher ??
      (isInProcess
        ? ((input: RequestInfo | URL, reqInit?: RequestInit) =>
            (baseOrApp as Zee<any, any, any, any, any, any>).fetch(
              input instanceof Request ? input : new Request(input, reqInit)
            )) as typeof fetch
        : globalThis.fetch);

    let response = await activeFetcher(url, init);

    if (config.onResponse) {
      const updatedRes = await config.onResponse(response);
      if (updatedRes) response = updatedRes;
    }

    if (useJar && typeof response.headers.getSetCookie === 'function') {
      const setCookies = response.headers.getSetCookie();
      for (let i = 0; i < setCookies.length; i++) {
        const parsed = parseSetCookiePair(setCookies[i]!);
        if (!parsed) continue;
        const [name, val, deleted] = parsed;
        if (deleted) cookieStore.delete(name);
        else cookieStore.set(name, val);
      }
    }

    const ok = response.status >= 200 && response.status < 400;
    const parsedBody = await parseClientResponseBody(upperMethod, response);

    if (!ok) {
      const err = new ClientHttpError(response.status, parsedBody, response);
      if (config.throwHttpError) {
        throw err;
      }
      return {
        data: null,
        error: err,
        status: response.status,
        ok: false,
        headers: response.headers,
        response,
      };
    }

    return {
      data: parsedBody,
      error: null,
      status: response.status,
      ok: true,
      headers: response.headers,
      response,
    };
  };

  const makeProxy = (segments: readonly string[], isRoot: boolean): any => {
    const fnTarget = function (): void {};

    return new Proxy(fnTarget, {
      get(_target, prop) {
        if (typeof prop === 'symbol' || prop === 'then') {
          return undefined;
        }
        if (prop === '$url') {
          return (opts?: ClientUrlOptions) =>
            buildRequestUrl(baseUrl, segments, opts?.query);
        }
        if (isRoot) {
          if (prop === '$cookies') return cookieStore;
          if (prop === '$clearCookies') {
            return () => cookieStore.clear();
          }
          if (prop === '$fetch') {
            return (routeKey: string, opts: Record<string, any> = {}) => {
              const spaceIdx = routeKey.indexOf(' ');
              const method =
                spaceIdx > 0 ? routeKey.slice(0, spaceIdx) : 'GET';
              const template =
                spaceIdx > 0 ? routeKey.slice(spaceIdx + 1) : routeKey;
              const resolvedSegs = interpolateRouteTemplate(template, opts.params);
              return execute(method, resolvedSegs, opts.body, opts);
            };
          }
        }
        if (HTTP_METHOD_NAMES.has(prop)) {
          const upper = prop.toUpperCase();
          if (upper === 'GET' || upper === 'HEAD') {
            return (options?: Record<string, any>) =>
              execute(upper, segments, undefined, options);
          }
          return (body?: unknown, options?: Record<string, any>) =>
            execute(upper, segments, body, options);
        }
        return makeProxy([...segments, prop], false);
      },
      apply(_target, _thisArg, args) {
        const arg = args[0];
        if (arg === undefined || arg === null) {
          return makeProxy(segments, false);
        }
        if (typeof arg === 'object') {
          const values = Object.values(arg as Record<string, unknown>);
          if (values.length === 0 || values[0] === undefined || values[0] === null) {
            return makeProxy(segments, false);
          }
          const nextSegs = [...segments];
          for (let i = 0; i < values.length; i++) {
            const v = values[i];
            if (v !== undefined && v !== null) {
              nextSegs.push(String(v));
            }
          }
          return makeProxy(nextSegs, false);
        }
        return makeProxy([...segments, String(arg)], false);
      },
    });
  };

  return makeProxy([], true) as ZeeClient<App>;
}

export const treaty = createClient;
export const zeeClient = createClient;
