import { serializeSetCookie } from './cookies.ts';
import { ZeeStatusResponse } from './error.ts';
import type { CookieOptions, SetContext } from './types.ts';

const HEADER_CRLF_RE = /[\r\n\0]/;

const TEXT_HEADERS = new Headers({ 'content-type': 'text/plain; charset=utf-8' });
const JSON_HEADERS = new Headers({ 'content-type': 'application/json; charset=utf-8' });
const BINARY_HEADERS = new Headers({ 'content-type': 'application/octet-stream' });

const STATIC_TEXT_200: ResponseInit = { status: 200, headers: TEXT_HEADERS };
const STATIC_JSON_200: ResponseInit = { status: 200, headers: JSON_HEADERS };
const STATIC_BINARY_200: ResponseInit = { status: 200, headers: BINARY_HEADERS };
const STATIC_204: ResponseInit = { status: 204 };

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

export function mapResponseValue(
  rawValue: unknown,
  set: SetContext,
  cookieDefaults?: CookieOptions
): Response {
  let value = rawValue;
  let statusCode = set.status;

  if (value instanceof ZeeStatusResponse) {
    statusCode = value.code;
    set.status = value.code;
    value = value.response;
  }

  if (value instanceof Response) {
    return mergeResponseHeaders(value, set, cookieDefaults);
  }

  const cleanSet =
    !hasOwnProperties(set.headers) && !hasOwnProperties(set.cookie);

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
