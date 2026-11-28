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
  if (declaredLen !== null) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBodySize) {
      throw new PayloadTooLargeError(maxBodySize);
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

  // Fast path: use native request.text() when not chunked transfer-encoding
  const transferEncoding = request.headers.get('transfer-encoding');
  if (!transferEncoding || !transferEncoding.toLowerCase().includes('chunked')) {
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
