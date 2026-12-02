import { ParseError, PayloadTooLargeError } from './error.ts';
import type { BodyParseMode, MaybePromise } from './types.ts';

function decodeComponentFast(value: string): string {
  const hasPlus = value.indexOf('+') !== -1;
  const hasPct = value.indexOf('%') !== -1;
  if (!hasPlus && !hasPct) return value;
  const normalized = hasPlus ? value.replace(/\+/g, ' ') : value;
  if (!hasPct) return normalized;
  try {
    return decodeURIComponent(normalized);
  } catch {
    return normalized;
  }
}

/**
 * High-speed query string parser.
 * Avoids URLSearchParams allocations; preserves repeated keys as arrays.
 */
export function parseQueryFromUrl(
  rawUrl: string,
  queryIndex: number
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = Object.create(null);
  if (queryIndex === -1 || queryIndex + 1 >= rawUrl.length) return out;

  const hashIndex = rawUrl.indexOf('#', queryIndex + 1);
  const endLimit = hashIndex === -1 ? rawUrl.length : hashIndex;
  let start = queryIndex + 1;

  while (start < endLimit) {
    let amp = rawUrl.indexOf('&', start);
    if (amp === -1 || amp > endLimit) amp = endLimit;

    if (amp > start) {
      const eq = rawUrl.indexOf('=', start);
      let key: string;
      let val: string;
      if (eq !== -1 && eq < amp) {
        key = decodeComponentFast(rawUrl.slice(start, eq));
        val = decodeComponentFast(rawUrl.slice(eq + 1, amp));
      } else {
        key = decodeComponentFast(rawUrl.slice(start, amp));
        val = '';
      }

      if (key.length > 0 && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
        const existing = out[key];
        if (existing === undefined) {
          out[key] = val;
        } else if (Array.isArray(existing)) {
          existing.push(val);
        } else {
          out[key] = [existing, val];
        }
      }
    }

    start = amp + 1;
  }

  return out;
}

export function parseHeadersToRecord(
  headers: Headers
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = Object.create(null);
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower !== '__proto__' && lower !== 'constructor' && lower !== 'prototype') {
      out[lower] = value;
    }
  });
  return out;
}

export async function readBodyBytesWithLimit(
  request: Request,
  maxBodySize: number
): Promise<Uint8Array> {
  const declaredLen = request.headers.get('content-length');
  if (declaredLen !== null) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBodySize) {
      throw new PayloadTooLargeError(maxBodySize);
    }
  }

  const bodyStream = request.body;
  if (!bodyStream) return new Uint8Array(0);

  const reader = bodyStream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      total += value.byteLength;
      if (total > maxBodySize) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError(maxBodySize);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;

  const merged = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const hasBuffer = typeof Buffer !== 'undefined';
const isBunRuntime =
  typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

function assertTextWithinLimit(text: string, maxBodySize: number): void {
  if (text.length > maxBodySize) {
    throw new PayloadTooLargeError(maxBodySize);
  }
  if (text.length * 3 > maxBodySize) {
    const byteLen = hasBuffer
      ? Buffer.byteLength(text, 'utf8')
      : textEncoder.encode(text).byteLength;
    if (byteLen > maxBodySize) {
      throw new PayloadTooLargeError(maxBodySize);
    }
  }
}

export function parseRequestBody(
  request: Request,
  mode: BodyParseMode,
  maxBodySize: number
): MaybePromise<unknown> {
  if (mode === 'none') return undefined;

  const method = request.method;
  if (method === 'GET' || method === 'HEAD') return undefined;

  const rawContentType = request.headers.get('content-type') ?? '';
  const semi = rawContentType.indexOf(';');
  const mediaType = (semi === -1 ? rawContentType : rawContentType.slice(0, semi))
    .trim()
    .toLowerCase();

  let effectiveMode = mode;
  if (effectiveMode === 'auto') {
    if (
      mediaType === 'application/json' ||
      mediaType.endsWith('+json')
    ) {
      effectiveMode = 'json';
    } else if (mediaType === 'application/x-www-form-urlencoded') {
      effectiveMode = 'urlencoded';
    } else if (mediaType === 'multipart/form-data') {
      effectiveMode = 'formdata';
    } else if (mediaType.startsWith('text/')) {
      effectiveMode = 'text';
    } else if (mediaType === 'application/octet-stream') {
      effectiveMode = 'arrayBuffer';
    } else if (mediaType === '') {
      return undefined;
    } else {
      effectiveMode = 'text';
    }
  }

  const declaredLen = request.headers.get('content-length');
  let parsedLen = -1;
  if (declaredLen !== null) {
    parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBodySize) {
      throw new PayloadTooLargeError(maxBodySize);
    }
    if (parsedLen === 0 && effectiveMode !== 'text' && effectiveMode !== 'arrayBuffer') {
      return undefined;
    }
  }

  if (effectiveMode === 'formdata') {
    return readBodyBytesWithLimit(request, maxBodySize)
      .then((bytes) => {
        const bufCopy = new Uint8Array(bytes.byteLength);
        bufCopy.set(bytes);
        return new Response(bufCopy, {
          headers: rawContentType ? { 'content-type': rawContentType } : undefined,
        }).formData();
      })
      .then((fd) => {
        const obj: Record<string, unknown> = Object.create(null);
        fd.forEach((value, key) => {
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') return;
          const existing = obj[key];
          if (existing === undefined) obj[key] = value;
          else if (Array.isArray(existing)) existing.push(value);
          else obj[key] = [existing, value];
        });
        return obj;
      })
      .catch((err) => {
        if (err instanceof PayloadTooLargeError) throw err;
        throw new ParseError('Invalid multipart/form-data body', err);
      });
  }

  if (effectiveMode === 'arrayBuffer') {
    return readBodyBytesWithLimit(request, maxBodySize).then((bytes) => {
      if (bytes.byteLength === 0) return bytes.buffer;
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    });
  }

  // Fast path: use native request.text() / request.json() when not chunked transfer-encoding
  const transferEncoding = request.headers.get('transfer-encoding');
  if (!transferEncoding || !transferEncoding.toLowerCase().includes('chunked')) {
    if (
      isBunRuntime &&
      effectiveMode === 'json' &&
      parsedLen > 0 &&
      Number.isFinite(parsedLen)
    ) {
      return request.json().catch((err) => {
        throw new ParseError('Invalid JSON body', err);
      });
    }
    return request.text().then((text) => {
      if (text.length === 0) {
        return effectiveMode === 'text' ? '' : undefined;
      }
      assertTextWithinLimit(text, maxBodySize);
      if (effectiveMode === 'text') return text;
      if (effectiveMode === 'json') {
        try {
          return JSON.parse(text);
        } catch (err) {
          throw new ParseError('Invalid JSON body', err);
        }
      }
      if (effectiveMode === 'urlencoded') {
        return parseQueryFromUrl('?' + text, 0);
      }
      return text;
    });
  }

  return readBodyBytesWithLimit(request, maxBodySize).then((bytes) => {
    if (bytes.byteLength === 0) {
      return effectiveMode === 'text' ? '' : undefined;
    }
    const text = textDecoder.decode(bytes);
    if (effectiveMode === 'text') return text;
    if (effectiveMode === 'json') {
      try {
        return JSON.parse(text);
      } catch (err) {
        throw new ParseError('Invalid JSON body', err);
      }
    }
    if (effectiveMode === 'urlencoded') {
      return parseQueryFromUrl('?' + text, 0);
    }
    return text;
  });
}

export interface NodeIncomingMessageLike {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  rawHeaders: string[];
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  destroy?(error?: Error): unknown;
}

const EMPTY_BYTES = new Uint8Array(0);

export function rawNodeHeadersToRecord(
  headers: Record<string, string | string[] | undefined>
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = Object.create(null);
  for (const key in headers) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    const val = headers[key];
    if (typeof val === 'string') {
      out[key] = val;
    } else if (Array.isArray(val)) {
      out[key] = val.join(', ');
    }
  }
  return out;
}

export function incomingToWebRequest(
  req: NodeIncomingMessageLike,
  url: string,
  preReadBody?: Uint8Array | null
): Request {
  const headers = new Headers();
  const rawHeaders = req.rawHeaders;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    headers.append(rawHeaders[i]!, rawHeaders[i + 1]!);
  }

  const method = req.method || 'GET';
  if (
    method === 'GET' ||
    method === 'HEAD' ||
    req.headers['content-length'] === '0'
  ) {
    return new Request(url, { method, headers });
  }

  if (preReadBody !== undefined && preReadBody !== null) {
    if (preReadBody.byteLength === 0) {
      return new Request(url, { method, headers });
    }
    const copy = new Uint8Array(preReadBody.byteLength);
    copy.set(preReadBody);
    const init: RequestInit & { duplex: 'half' } = {
      method,
      headers,
      body: copy,
      duplex: 'half',
    };
    return new Request(url, init);
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const onData = (chunk: Uint8Array) => {
        if (closed) return;
        controller.enqueue(
          chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
        );
      };
      const onEnd = () => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.close();
      };
      const onError = (err: Error) => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.error(err);
      };
      const onClose = () => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          controller.close();
        } catch {
          // Ignore already closed stream
        }
      };
      const cleanup = () => {
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        req.off('aborted', onClose);
      };

      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
      req.on('aborted', onClose);
    },
    cancel() {
      req.destroy?.();
    },
  });

  const init: RequestInit & { duplex: 'half' } = {
    method,
    headers,
    body,
    duplex: 'half',
  };
  return new Request(url, init);
}

export function readNodeBodyBytesWithLimit(
  req: NodeIncomingMessageLike,
  maxBodySize: number
): Promise<Uint8Array> {
  const declaredLen = req.headers['content-length'];
  if (typeof declaredLen === 'string') {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBodySize) {
      return Promise.reject(new PayloadTooLargeError(maxBodySize));
    }
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    let firstChunk: Uint8Array | null = null;
    let chunks: Uint8Array[] | null = null;
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const onData = (chunk: Uint8Array) => {
      if (settled || !chunk || chunk.byteLength === 0) return;
      total += chunk.byteLength;
      if (total > maxBodySize) {
        settled = true;
        cleanup();
        reject(new PayloadTooLargeError(maxBodySize));
        return;
      }
      if (firstChunk === null) {
        firstChunk = chunk;
      } else if (chunks === null) {
        chunks = [firstChunk, chunk];
      } else {
        chunks.push(chunk);
      }
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (firstChunk === null) {
        resolve(EMPTY_BYTES);
        return;
      }
      if (chunks === null) {
        resolve(firstChunk);
        return;
      }
      if (hasBuffer) {
        resolve(Buffer.concat(chunks, total));
        return;
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (let i = 0; i < chunks.length; i++) {
        const c = chunks[i]!;
        merged.set(c, offset);
        offset += c.byteLength;
      }
      resolve(merged);
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ParseError('Request aborted before body completed'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

export function parseNodeIncomingBody(
  req: NodeIncomingMessageLike,
  mode: BodyParseMode,
  maxBodySize: number,
  onRawBytes?: (bytes: Uint8Array) => void,
  rawTarget?: { _rawBodyBytes: Uint8Array | null }
): MaybePromise<unknown> {
  if (mode === 'none') return undefined;

  const method = req.method || 'GET';
  if (method === 'GET' || method === 'HEAD') return undefined;

  const ctHeader = req.headers['content-type'];
  const rawContentType =
    typeof ctHeader === 'string'
      ? ctHeader
      : Array.isArray(ctHeader)
        ? (ctHeader[0] ?? '')
        : '';
  const semi = rawContentType.indexOf(';');
  const mediaType = (semi === -1 ? rawContentType : rawContentType.slice(0, semi))
    .trim()
    .toLowerCase();

  let effectiveMode = mode;
  if (effectiveMode === 'auto') {
    if (mediaType === 'application/json' || mediaType.endsWith('+json')) {
      effectiveMode = 'json';
    } else if (mediaType === 'application/x-www-form-urlencoded') {
      effectiveMode = 'urlencoded';
    } else if (mediaType === 'multipart/form-data') {
      effectiveMode = 'formdata';
    } else if (mediaType.startsWith('text/')) {
      effectiveMode = 'text';
    } else if (mediaType === 'application/octet-stream') {
      effectiveMode = 'arrayBuffer';
    } else if (mediaType === '') {
      return undefined;
    } else {
      effectiveMode = 'text';
    }
  }

  const declaredLen = req.headers['content-length'];
  if (typeof declaredLen === 'string') {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBodySize) {
      throw new PayloadTooLargeError(maxBodySize);
    }
  }

  return readNodeBodyBytesWithLimit(req, maxBodySize).then((bytes) => {
    if (rawTarget !== undefined) {
      rawTarget._rawBodyBytes = bytes;
    } else if (onRawBytes !== undefined) {
      onRawBytes(bytes);
    }

    if (effectiveMode === 'formdata') {
      const bufCopy = new Uint8Array(bytes.byteLength);
      bufCopy.set(bytes);
      return new Response(bufCopy, {
        headers: rawContentType ? { 'content-type': rawContentType } : undefined,
      })
        .formData()
        .then((fd) => {
          const obj: Record<string, unknown> = Object.create(null);
          fd.forEach((value, key) => {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
              return;
            }
            const existing = obj[key];
            if (existing === undefined) obj[key] = value;
            else if (Array.isArray(existing)) existing.push(value);
            else obj[key] = [existing, value];
          });
          return obj;
        })
        .catch((err) => {
          if (err instanceof PayloadTooLargeError) throw err;
          throw new ParseError('Invalid multipart/form-data body', err);
        });
    }

    if (effectiveMode === 'arrayBuffer') {
      if (bytes.byteLength === 0) return new ArrayBuffer(0);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }

    if (bytes.byteLength === 0) {
      return effectiveMode === 'text' ? '' : undefined;
    }

    const text =
      hasBuffer && Buffer.isBuffer(bytes)
        ? bytes.toString('utf8')
        : textDecoder.decode(bytes);

    if (effectiveMode === 'text') return text;
    if (effectiveMode === 'json') {
      try {
        return JSON.parse(text);
      } catch (err) {
        throw new ParseError('Invalid JSON body', err);
      }
    }
    if (effectiveMode === 'urlencoded') {
      return parseQueryFromUrl('?' + text, 0);
    }
    return text;
  });
}
