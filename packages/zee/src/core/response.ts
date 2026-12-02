import { serializeSetCookie } from './cookies.ts';
import { ZeeStatusResponse } from './error.ts';
import type { CookieOptions, SetContext } from './types.ts';

const HEADER_CRLF_RE = /[\r\n\0]/;
const isBunRuntime =
  typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

const TEXT_HEADERS = new Headers({ 'content-type': 'text/plain; charset=utf-8' });
const JSON_HEADERS = new Headers({ 'content-type': 'application/json; charset=utf-8' });
const BINARY_HEADERS = new Headers({ 'content-type': 'application/octet-stream' });

const STATIC_TEXT_200: ResponseInit = { status: 200, headers: TEXT_HEADERS };
const STATIC_JSON_200: ResponseInit = { status: 200, headers: JSON_HEADERS };
const STATIC_BINARY_200: ResponseInit = { status: 200, headers: BINARY_HEADERS };
const STATIC_204: ResponseInit = { status: 204 };

export const CLEAN_SET: SetContext = Object.freeze({
  status: 200,
  headers: Object.freeze({}) as Record<string, string>,
  cookie: Object.freeze({}) as SetContext['cookie'],
});

export type ResponseFormatter<T = unknown> = (
  body: T
) => BodyInit | null | undefined;

export function createResponse<T = unknown>(
  contentType: string,
  formatter?: ResponseFormatter<T>
): (body?: T | Response, init?: ResponseInit) => Response {
  const defaultInit: ResponseInit = {
    status: 200,
    headers: new Headers({ 'content-type': contentType }),
  };

  return (body?: T | Response, init?: ResponseInit): Response => {
    if (body instanceof Response && init === undefined) {
      return body;
    }

    const formatted =
      body instanceof Response
        ? body.body
        : formatter !== undefined
          ? formatter(body as T)
          : (body as BodyInit | null | undefined);

    if (init === undefined) {
      return new Response(formatted ?? null, defaultInit);
    }

    const headers = new Headers(
      body instanceof Response ? body.headers : undefined
    );
    if (init.headers !== undefined) {
      const extra = new Headers(init.headers);
      extra.forEach((value, key) => {
        headers.set(key, value);
      });
    }
    if (!headers.has('content-type')) {
      headers.set('content-type', contentType);
    }

    return new Response(formatted ?? null, {
      ...init,
      status: init.status ?? (body instanceof Response ? body.status : 200),
      headers,
    });
  };
}

export interface NodeRawPayload {
  status: number;
  body: string | Uint8Array | null;
  contentType?: string;
  hasCustomHeaders: boolean;
}

let nodeResponseCacheEnabled = false;
const nodeRawCache = new WeakMap<Response, NodeRawPayload>();

export function enableNodeResponseCache(): void {
  nodeResponseCacheEnabled = true;
}

export function takeNodeRawPayload(res: Response): NodeRawPayload | undefined {
  return nodeRawCache.get(res);
}

export function makeStaticJsonResponse(jsonStr: string): Response {
  const res = new Response(jsonStr, STATIC_JSON_200);
  if (nodeResponseCacheEnabled) {
    nodeRawCache.set(res, {
      status: 200,
      body: jsonStr,
      contentType: 'application/json; charset=utf-8',
      hasCustomHeaders: false,
    });
  }
  return res;
}

export function makeJsonResponse(
  jsonStr: string,
  set: SetContext,
  cookieDefaults?: CookieOptions
): Response {
  const cleanSet =
    set === CLEAN_SET ||
    (!hasOwnProperties(set.headers) && !hasOwnProperties(set.cookie));
  const statusCode = set.status;
  if (cleanSet && statusCode === 200) {
    return makeStaticJsonResponse(jsonStr);
  }
  const res = cleanSet
    ? new Response(jsonStr, { status: statusCode, headers: JSON_HEADERS })
    : new Response(jsonStr, {
        status: statusCode,
        headers: buildHeaders(set, 'application/json; charset=utf-8', cookieDefaults),
      });
  if (nodeResponseCacheEnabled) {
    nodeRawCache.set(res, {
      status: statusCode,
      body: jsonStr,
      contentType: 'application/json; charset=utf-8',
      hasCustomHeaders: !cleanSet,
    });
  }
  return res;
}

function hasOwnProperties(obj: Record<string, unknown>): boolean {
  for (const _ in obj) return true;
  return false;
}

function buildHeaders(
  set: SetContext,
  defaultContentType?: string,
  cookieDefaults?: CookieOptions
): Headers {
  const headers = new Headers();

  for (const key in set.headers) {
    const val = set.headers[key];
    if (val === undefined) continue;
    if (HEADER_CRLF_RE.test(key) || HEADER_CRLF_RE.test(val)) {
      throw new Error(`Invalid control characters in response header "${key}"`);
    }
    headers.set(key, val);
  }

  if (defaultContentType && !headers.has('content-type')) {
    headers.set('content-type', defaultContentType);
  }

  for (const name in set.cookie) {
    const entry = set.cookie[name];
    if (!entry) continue;
    headers.append('set-cookie', serializeSetCookie(name, entry, cookieDefaults));
  }

  return headers;
}

function mergeResponseHeaders(
  res: Response,
  set: SetContext,
  cookieDefaults?: CookieOptions
): Response {
  const hasHeaders = hasOwnProperties(set.headers);
  const hasCookies = hasOwnProperties(set.cookie);
  const statusChanged = set.status !== 200 && res.status === 200;

  if (!hasHeaders && !hasCookies && !statusChanged) {
    return res;
  }

  const headers = new Headers(res.headers);
  if (hasHeaders) {
    for (const key in set.headers) {
      const val = set.headers[key];
      if (val === undefined) continue;
      if (HEADER_CRLF_RE.test(key) || HEADER_CRLF_RE.test(val)) {
        throw new Error(`Invalid control characters in response header "${key}"`);
      }
      if (!headers.has(key)) headers.set(key, val);
    }
  }

  if (hasCookies) {
    for (const name in set.cookie) {
      const entry = set.cookie[name];
      if (!entry) continue;
      headers.append('set-cookie', serializeSetCookie(name, entry, cookieDefaults));
    }
  }

  return new Response(res.body, {
    status: statusChanged ? set.status : res.status,
    statusText: res.statusText,
    headers,
  });
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function'
  );
}

const textEncoder = new TextEncoder();

export function asyncIterableToStream(iterable: AsyncIterable<unknown>): ReadableStream<Uint8Array> {
  const iterator = iterable[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) {
        controller.close();
        return;
      }
      const chunk = next.value;
      if (chunk instanceof Uint8Array) {
        controller.enqueue(chunk);
      } else if (typeof chunk === 'string') {
        controller.enqueue(textEncoder.encode(chunk));
      } else if (chunk !== undefined && chunk !== null) {
        controller.enqueue(textEncoder.encode(JSON.stringify(chunk)));
      }
    },
    async cancel() {
      if (typeof iterator.return === 'function') {
        await iterator.return();
      }
    },
  });
}

export interface SSEEvent {
  data: unknown;
  event?: string;
  id?: string;
  retry?: number;
}

export function formatSSE(input: string | SSEEvent): string {
  if (typeof input === 'string') {
    return `data: ${input.replace(/\n/g, '\ndata: ')}\n\n`;
  }
  let out = '';
  if (input.id !== undefined) out += `id: ${String(input.id).replace(/[\r\n]/g, '')}\n`;
  if (input.event !== undefined) out += `event: ${input.event.replace(/[\r\n]/g, '')}\n`;
  if (input.retry !== undefined) out += `retry: ${Math.floor(input.retry)}\n`;
  const payload =
    typeof input.data === 'string' ? input.data : JSON.stringify(input.data);
  out += `data: ${payload.replace(/\n/g, '\ndata: ')}\n\n`;
  return out;
}

export async function* sse(
  source: AsyncIterable<string | SSEEvent> | (() => AsyncIterable<string | SSEEvent>)
): AsyncGenerator<string, void, unknown> {
  const iterable = typeof source === 'function' ? source() : source;
  for await (const item of iterable) {
    yield formatSSE(item);
  }
}

export function mapBunCleanResponse(
  rawValue: unknown,
  cookieDefaults?: CookieOptions
): Response {
  if (rawValue !== null && typeof rawValue === 'object') {
    const ctor = rawValue.constructor;
    if (
      (ctor === Object || ctor === Array) &&
      (rawValue as { [Symbol.asyncIterator]?: unknown })[
        Symbol.asyncIterator
      ] === undefined
    ) {
      return Response.json(rawValue);
    }
  }
  return mapResponseValue(rawValue, CLEAN_SET, cookieDefaults);
}

export function mapResponseValue(
  rawValue: unknown,
  set: SetContext,
  cookieDefaults?: CookieOptions
): Response {
  if (
    isBunRuntime &&
    set === CLEAN_SET &&
    rawValue !== null &&
    typeof rawValue === 'object'
  ) {
    const ctor = rawValue.constructor;
    if (
      (ctor === Object || ctor === Array) &&
      (rawValue as { [Symbol.asyncIterator]?: unknown })[
        Symbol.asyncIterator
      ] === undefined
    ) {
      return Response.json(rawValue);
    }
  }

  let value = rawValue;
  let statusCode = set.status;

  if (value instanceof ZeeStatusResponse) {
    statusCode = value.code;
    if (set !== CLEAN_SET) {
      set.status = value.code;
    }
    value = value.response;
  }

  if (value instanceof Response) {
    return set === CLEAN_SET
      ? value
      : mergeResponseHeaders(value, set, cookieDefaults);
  }

  const cleanSet =
    set === CLEAN_SET ||
    (!hasOwnProperties(set.headers) && !hasOwnProperties(set.cookie));

  if (value === undefined || value === null) {
    const finalStatus = statusCode === 200 ? 204 : statusCode;
    const res = cleanSet
      ? new Response(null, finalStatus === 204 ? STATIC_204 : { status: finalStatus })
      : new Response(null, {
          status: finalStatus,
          headers: buildHeaders(set, undefined, cookieDefaults),
        });
    if (nodeResponseCacheEnabled) {
      nodeRawCache.set(res, {
        status: finalStatus,
        body: null,
        hasCustomHeaders: !cleanSet,
      });
    }
    return res;
  }

  if (typeof value === 'string') {
    const res = cleanSet
      ? new Response(
          value,
          statusCode === 200
            ? STATIC_TEXT_200
            : { status: statusCode, headers: TEXT_HEADERS }
        )
      : new Response(value, {
          status: statusCode,
          headers: buildHeaders(set, 'text/plain; charset=utf-8', cookieDefaults),
        });
    if (nodeResponseCacheEnabled) {
      nodeRawCache.set(res, {
        status: statusCode,
        body: value,
        contentType: 'text/plain; charset=utf-8',
        hasCustomHeaders: !cleanSet,
      });
    }
    return res;
  }

  if (
    typeof value === 'object' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    if (typeof value === 'object' && value !== null) {
      const ctor = value.constructor;
      if (
        (ctor === Object || ctor === Array) &&
        !(Symbol.asyncIterator in value)
      ) {
        if (isBunRuntime && cleanSet) {
          return statusCode === 200
            ? Response.json(value)
            : Response.json(value, { status: statusCode });
        }
        const jsonStr = JSON.stringify(value);
        const res = cleanSet
          ? new Response(
              jsonStr,
              statusCode === 200
                ? STATIC_JSON_200
                : { status: statusCode, headers: JSON_HEADERS }
            )
          : new Response(jsonStr, {
              status: statusCode,
              headers: buildHeaders(set, 'application/json; charset=utf-8', cookieDefaults),
            });
        if (nodeResponseCacheEnabled) {
          nodeRawCache.set(res, {
            status: statusCode,
            body: jsonStr,
            contentType: 'application/json; charset=utf-8',
            hasCustomHeaders: !cleanSet,
          });
        }
        return res;
      }
    }

    if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
      const body = value instanceof Uint8Array ? (value as unknown as BodyInit) : value;
      const res = cleanSet
        ? new Response(
            body,
            statusCode === 200
              ? STATIC_BINARY_200
              : { status: statusCode, headers: BINARY_HEADERS }
          )
        : new Response(body, {
            status: statusCode,
            headers: buildHeaders(set, 'application/octet-stream', cookieDefaults),
          });
      if (nodeResponseCacheEnabled) {
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
        nodeRawCache.set(res, {
          status: statusCode,
          body: bytes,
          contentType: 'application/octet-stream',
          hasCustomHeaders: !cleanSet,
        });
      }
      return res;
    }

    if (typeof Blob !== 'undefined' && value instanceof Blob) {
      return new Response(value, {
        status: statusCode,
        headers: buildHeaders(
          set,
          value.type || 'application/octet-stream',
          cookieDefaults
        ),
      });
    }

    if (typeof ReadableStream !== 'undefined' && value instanceof ReadableStream) {
      return new Response(value, {
        status: statusCode,
        headers: buildHeaders(set, 'application/octet-stream', cookieDefaults),
      });
    }

    if (isAsyncIterable(value)) {
      const stream = asyncIterableToStream(value);
      let hasContentType = false;
      for (const k in set.headers) {
        if (k.toLowerCase() === 'content-type') {
          hasContentType = true;
          break;
        }
      }
      return new Response(stream, {
        status: statusCode,
        headers: buildHeaders(
          set,
          hasContentType ? undefined : 'text/event-stream; charset=utf-8',
          cookieDefaults
        ),
      });
    }

    const jsonStr = JSON.stringify(value);
    const res = cleanSet
      ? new Response(
          jsonStr,
          statusCode === 200
            ? STATIC_JSON_200
            : { status: statusCode, headers: JSON_HEADERS }
        )
      : new Response(jsonStr, {
          status: statusCode,
          headers: buildHeaders(set, 'application/json; charset=utf-8', cookieDefaults),
        });
    if (nodeResponseCacheEnabled) {
      nodeRawCache.set(res, {
        status: statusCode,
        body: jsonStr,
        contentType: 'application/json; charset=utf-8',
        hasCustomHeaders: !cleanSet,
      });
    }
    return res;
  }

  const textStr = String(value);
  const res = cleanSet
    ? new Response(
        textStr,
        statusCode === 200
          ? STATIC_TEXT_200
          : { status: statusCode, headers: TEXT_HEADERS }
      )
    : new Response(textStr, {
        status: statusCode,
        headers: buildHeaders(set, 'text/plain; charset=utf-8', cookieDefaults),
      });
  if (nodeResponseCacheEnabled) {
    nodeRawCache.set(res, {
      status: statusCode,
      body: textStr,
      contentType: 'text/plain; charset=utf-8',
      hasCustomHeaders: !cleanSet,
    });
  }
  return res;
}

export interface NodeServerResponseLike {
  statusCode: number;
  readonly headersSent: boolean;
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
  writeHead?(...args: any[]): unknown;
  setHeader(name: string, value: string | number | readonly string[]): void;
  hasHeader?(name: string): boolean;
  write(chunk: Uint8Array | string): boolean;
  end(chunk?: Uint8Array | string): void;
  once(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}

const hasNodeBuffer = typeof Buffer !== 'undefined';

function applyNodeSetHeaders(
  res: NodeServerResponseLike,
  set: SetContext,
  defaultContentType: string | undefined,
  cookieDefaults?: CookieOptions
): { hasContentLength: boolean } {
  if (set === CLEAN_SET) {
    if (defaultContentType !== undefined) {
      res.setHeader('content-type', defaultContentType);
    }
    return { hasContentLength: false };
  }

  let hasContentType = false;
  let hasContentLength = false;

  for (const key in set.headers) {
    const val = set.headers[key];
    if (val === undefined) continue;
    if (HEADER_CRLF_RE.test(key) || HEADER_CRLF_RE.test(val)) {
      throw new Error(`Invalid control characters in response header "${key}"`);
    }
    const lower = key.toLowerCase();
    if (lower === 'content-type') hasContentType = true;
    else if (lower === 'content-length') hasContentLength = true;
    res.setHeader(key, val);
  }

  if (defaultContentType !== undefined && !hasContentType) {
    res.setHeader('content-type', defaultContentType);
  }

  let cookies: string[] | undefined;
  for (const name in set.cookie) {
    const entry = set.cookie[name];
    if (!entry) continue;
    const serialized = serializeSetCookie(name, entry, cookieDefaults);
    if (cookies === undefined) cookies = [serialized];
    else cookies.push(serialized);
  }
  if (cookies !== undefined) {
    res.setHeader('set-cookie', cookies);
  }

  return { hasContentLength };
}

export async function streamWebBodyToNode(
  body: ReadableStream<Uint8Array>,
  res: NodeServerResponseLike
): Promise<void> {
  const reader = body.getReader();
  const onClose = () => {
    void reader.cancel().catch(() => {});
  };
  res.once('close', onClose);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.destroyed || res.writableEnded) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value && value.byteLength > 0) {
        const canContinue = res.write(value);
        if (!canContinue) {
          await new Promise<void>((resolve) => {
            const onDrain = () => {
              res.off('close', onDrain);
              resolve();
            };
            res.once('drain', onDrain);
            res.once('close', onDrain);
          });
        }
      }
    }
    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  } finally {
    res.off('close', onClose);
    reader.releaseLock();
  }
}

export function writeWebResponseDirectToNode(
  webRes: Response,
  reqMethod: string,
  res: NodeServerResponseLike
): Promise<void> | void {
  if (res.destroyed || res.writableEnded) return;

  const cached = takeNodeRawPayload(webRes);
  if (cached !== undefined) {
    res.statusCode = cached.status;
    if (!cached.hasCustomHeaders) {
      if (cached.contentType !== undefined) {
        res.setHeader('content-type', cached.contentType);
      }
    } else {
      const setCookies =
        typeof webRes.headers.getSetCookie === 'function'
          ? webRes.headers.getSetCookie()
          : [];
      if (setCookies.length > 0) {
        res.setHeader('set-cookie', setCookies);
      }
      webRes.headers.forEach((value, key) => {
        if (key === 'set-cookie') return;
        res.setHeader(key, value);
      });
    }

    if (
      cached.body === null ||
      reqMethod === 'HEAD' ||
      cached.status === 204 ||
      cached.status === 304
    ) {
      res.end();
      return;
    }

    res.end(cached.body);
    return;
  }

  res.statusCode = webRes.status;

  const setCookies =
    typeof webRes.headers.getSetCookie === 'function'
      ? webRes.headers.getSetCookie()
      : [];

  if (setCookies.length > 0) {
    res.setHeader('set-cookie', setCookies);
  }

  webRes.headers.forEach((value, key) => {
    if (key === 'set-cookie') return;
    res.setHeader(key, value);
  });

  if (
    !webRes.body ||
    reqMethod === 'HEAD' ||
    webRes.status === 204 ||
    webRes.status === 304
  ) {
    if (webRes.body) {
      void webRes.body.cancel().catch(() => {});
    }
    res.end();
    return;
  }

  return streamWebBodyToNode(webRes.body, res);
}

export function writeNodeCleanText(
  value: string,
  reqMethod: string,
  res: NodeServerResponseLike
): void {
  if (res.destroyed || res.writableEnded) return;
  res.statusCode = 200;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  if (reqMethod === 'HEAD') {
    if (hasNodeBuffer) {
      res.setHeader('content-length', Buffer.byteLength(value, 'utf8'));
    }
    res.end();
  } else {
    res.end(value);
  }
}

export function writeNodeCleanJson(
  value: unknown,
  reqMethod: string,
  res: NodeServerResponseLike
): void {
  if (res.destroyed || res.writableEnded) return;
  const jsonStr = JSON.stringify(value);
  res.statusCode = 200;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  if (reqMethod === 'HEAD') {
    if (hasNodeBuffer) {
      res.setHeader('content-length', Buffer.byteLength(jsonStr, 'utf8'));
    }
    res.end();
  } else {
    res.end(jsonStr);
  }
}

export function writeNodePreSerializedJson(
  jsonStr: string,
  set: SetContext,
  reqMethod: string,
  res: NodeServerResponseLike,
  cookieDefaults?: CookieOptions
): void {
  if (res.destroyed || res.writableEnded) return;
  const statusCode = set.status;

  if (set === CLEAN_SET && statusCode === 200) {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    if (reqMethod === 'HEAD') {
      if (hasNodeBuffer) {
        res.setHeader('content-length', Buffer.byteLength(jsonStr, 'utf8'));
      }
      res.end();
    } else {
      res.end(jsonStr);
    }
    return;
  }

  res.statusCode = statusCode;

  const { hasContentLength } = applyNodeSetHeaders(
    res,
    set,
    'application/json; charset=utf-8',
    cookieDefaults
  );

  if (statusCode === 204 || statusCode === 304) {
    res.end();
    return;
  }

  if (!hasContentLength && hasNodeBuffer) {
    res.setHeader('content-length', Buffer.byteLength(jsonStr, 'utf8'));
  }

  if (reqMethod === 'HEAD') {
    res.end();
    return;
  }

  res.end(jsonStr);
}

export function writeNodeDirectResponse(
  rawValue: unknown,
  set: SetContext,
  reqMethod: string,
  res: NodeServerResponseLike,
  cookieDefaults?: CookieOptions
): Promise<void> | void {
  if (res.destroyed || res.writableEnded) return;

  let value = rawValue;
  let statusCode = set.status;

  if (
    set === CLEAN_SET &&
    statusCode === 200 &&
    value !== null &&
    typeof value === 'object'
  ) {
    const ctor = value.constructor;
    if (
      (ctor === Object || ctor === Array) &&
      !(Symbol.asyncIterator in value)
    ) {
      writeNodeCleanJson(value, reqMethod, res);
      return;
    }
  }

  if (value instanceof ZeeStatusResponse) {
    statusCode = value.code;
    if (set !== CLEAN_SET) {
      set.status = value.code;
    }
    value = value.response;
  }

  if (value instanceof Response) {
    const merged =
      set === CLEAN_SET
        ? value
        : mergeResponseHeaders(value, set, cookieDefaults);
    return writeWebResponseDirectToNode(merged, reqMethod, res);
  }

  if (value === undefined || value === null) {
    const finalStatus = statusCode === 200 ? 204 : statusCode;
    res.statusCode = finalStatus;
    applyNodeSetHeaders(res, set, undefined, cookieDefaults);
    res.end();
    return;
  }

  if (typeof value === 'string') {
    if (set === CLEAN_SET && statusCode === 200) {
      writeNodeCleanText(value, reqMethod, res);
      return;
    }
    res.statusCode = statusCode;
    const { hasContentLength } = applyNodeSetHeaders(
      res,
      set,
      'text/plain; charset=utf-8',
      cookieDefaults
    );
    if (statusCode === 204 || statusCode === 304) {
      res.end();
      return;
    }
    if (!hasContentLength && hasNodeBuffer) {
      res.setHeader('content-length', Buffer.byteLength(value, 'utf8'));
    }
    if (reqMethod === 'HEAD') {
      res.end();
      return;
    }
    res.end(value);
    return;
  }

  if (
    typeof value === 'object' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      res.statusCode = statusCode;
      const { hasContentLength } = applyNodeSetHeaders(
        res,
        set,
        'application/octet-stream',
        cookieDefaults
      );
      if (statusCode === 204 || statusCode === 304) {
        res.end();
        return;
      }
      if (!hasContentLength) {
        res.setHeader('content-length', bytes.byteLength);
      }
      if (reqMethod === 'HEAD') {
        res.end();
        return;
      }
      res.end(bytes);
      return;
    }

    if (
      (typeof Blob !== 'undefined' && value instanceof Blob) ||
      (typeof ReadableStream !== 'undefined' && value instanceof ReadableStream) ||
      isAsyncIterable(value)
    ) {
      const webRes = mapResponseValue(value, set, cookieDefaults);
      return writeWebResponseDirectToNode(webRes, reqMethod, res);
    }

    if (set === CLEAN_SET && statusCode === 200) {
      writeNodeCleanJson(value, reqMethod, res);
      return;
    }

    const jsonStr = JSON.stringify(value);
    res.statusCode = statusCode;
    const { hasContentLength } = applyNodeSetHeaders(
      res,
      set,
      'application/json; charset=utf-8',
      cookieDefaults
    );
    if (statusCode === 204 || statusCode === 304) {
      res.end();
      return;
    }
    if (!hasContentLength && hasNodeBuffer) {
      res.setHeader('content-length', Buffer.byteLength(jsonStr, 'utf8'));
    }
    if (reqMethod === 'HEAD') {
      res.end();
      return;
    }
    res.end(jsonStr);
    return;
  }

  const textStr = String(value);
  if (set === CLEAN_SET && statusCode === 200) {
    writeNodeCleanText(textStr, reqMethod, res);
    return;
  }
  res.statusCode = statusCode;
  const { hasContentLength } = applyNodeSetHeaders(
    res,
    set,
    'text/plain; charset=utf-8',
    cookieDefaults
  );
  if (statusCode === 204 || statusCode === 304) {
    res.end();
    return;
  }
  if (!hasContentLength && hasNodeBuffer) {
    res.setHeader('content-length', Buffer.byteLength(textStr, 'utf8'));
  }
  if (reqMethod === 'HEAD') {
    res.end();
    return;
  }
  res.end(textStr);
}

export function sendNodeInternalError(res: NodeServerResponseLike): void {
  if (!res.headersSent && !res.destroyed) {
    const body = '{"error":"Internal Server Error","code":"INTERNAL_SERVER_ERROR"}';
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    if (hasNodeBuffer) {
      res.setHeader('content-length', body.length);
    }
    res.end(body);
  } else if (!res.destroyed && !res.writableEnded) {
    res.end();
  }
}
