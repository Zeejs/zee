import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import {
  Zee,
  ZeeStatusResponse,
  mapResponseValue,
  type HookScope,
  type ZeeContext,
} from '@zee-js/zee';

export type CompressionEncoding = 'br' | 'gzip' | 'deflate';

export interface CompressionZlibOptions {
  level?: number;
  memLevel?: number;
  windowBits?: number;
  strategy?: number;
  chunkSize?: number;
}

export interface CompressionBrotliOptions {
  /** Brotli quality level (0-11, default: 4 for fast dynamic HTTP responses) */
  quality?: number;
  /** Brotli encoding mode (default: 'generic') */
  mode?: 'generic' | 'text' | 'font';
}

export interface CompressionFilterContext {
  readonly request: Request;
  readonly response: Response;
  readonly contentType: string;
}

export interface CompressionOptions {
  /** Preferred compression encoding order (default: ['br', 'gzip', 'deflate']) */
  encodings?: CompressionEncoding[];
  /** Minimum uncompressed byte length for buffered bodies (default: 1024) */
  threshold?: number;
  /** Custom predicate; return false to skip compressing the response */
  filter?: (ctx: CompressionFilterContext) => boolean | Promise<boolean>;
  /** Additional MIME types, wildcards (`'application/*'`), or RegExps to treat as compressible */
  compressibleTypes?: Array<string | RegExp>;
  /** Compression options passed to `node:zlib` for gzip/deflate */
  zlibOptions?: CompressionZlibOptions;
  /** Compression options passed to `node:zlib` for Brotli (`br`) */
  brotliOptions?: CompressionBrotliOptions;
  /** Compress streaming `ReadableStream` response bodies (default: true) */
  stream?: boolean;
  /** Hook scope (default: 'global') */
  scope?: HookScope;
  /** Optional deduplication seed */
  seed?: unknown;
}

const DEFAULT_ENCODINGS: readonly CompressionEncoding[] = ['br', 'gzip', 'deflate'];
const DEFAULT_THRESHOLD = 1024;
const DEFAULT_BROTLI_QUALITY = 4;

const COMPRESSIBLE_EXACT_TYPES = new Set([
  'application/json',
  'application/ld+json',
  'application/problem+json',
  'application/manifest+json',
  'application/graphql',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'application/xml',
  'application/xhtml+xml',
  'application/x-www-form-urlencoded',
  'application/wasm',
  'application/vnd.ms-fontobject',
  'image/svg+xml',
  'font/ttf',
  'font/otf',
]);

const NO_TRANSFORM_RE = /(?:^|,)\s*no-transform\s*(?:,|$)/i;

/**
 * Negotiates the best supported encoding from an HTTP `Accept-Encoding` header
 * according to RFC 9110 q-values and server preference order.
 */
export function negotiateEncoding(
  acceptEncoding: string | null | undefined,
  preferred: readonly CompressionEncoding[] = DEFAULT_ENCODINGS
): CompressionEncoding | null {
  if (!acceptEncoding || preferred.length === 0) return null;

  const explicitQ = new Map<string, number>();
  let wildcardQ: number | undefined;

  const parts = acceptEncoding.split(',');
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i]!.trim();
    if (!raw) continue;

    const semi = raw.indexOf(';');
    const coding = (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
    if (!coding) continue;

    let q = 1;
    if (semi !== -1) {
      const params = raw.slice(semi + 1).split(';');
      let validQ = true;
      for (let p = 0; p < params.length; p++) {
        const kv = params[p]!.trim();
        const eq = kv.indexOf('=');
        if (eq === -1) continue;
        const k = kv.slice(0, eq).trim().toLowerCase();
        if (k === 'q') {
          const parsed = Number(kv.slice(eq + 1).trim());
          if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
            validQ = false;
          } else {
            q = parsed;
          }
          break;
        }
      }
      if (!validQ) continue;
    }

    if (coding === '*') {
      wildcardQ = q;
    } else {
      const prev = explicitQ.get(coding);
      if (prev === undefined || q > prev) {
        explicitQ.set(coding, q);
      }
    }
  }

  let bestEncoding: CompressionEncoding | null = null;
  let bestQ = 0;

  for (let i = 0; i < preferred.length; i++) {
    const enc = preferred[i]!;
    const q = explicitQ.has(enc) ? explicitQ.get(enc)! : wildcardQ;
    if (q !== undefined && q > bestQ) {
      bestQ = q;
      bestEncoding = enc;
    }
  }

  return bestEncoding;
}

/**
 * Checks whether a MIME `Content-Type` header should be compressed.
 */
export function isCompressibleContentType(
  contentType: string | null | undefined,
  extraTypes?: Array<string | RegExp>
): boolean {
  if (!contentType) return false;
  const semi = contentType.indexOf(';');
  const mime = (semi === -1 ? contentType : contentType.slice(0, semi))
    .trim()
    .toLowerCase();
  if (!mime) return false;

  if (mime === 'text/event-stream') {
    return false;
  }

  if (extraTypes && extraTypes.length > 0) {
    for (let i = 0; i < extraTypes.length; i++) {
      const rule = extraTypes[i]!;
      if (typeof rule === 'string') {
        const target = rule.toLowerCase().trim();
        if (target === mime) return true;
        if (target.endsWith('/*')) {
          const prefix = target.slice(0, -1);
          if (mime.startsWith(prefix)) return true;
        }
      } else {
        rule.lastIndex = 0;
        if (rule.test(mime)) return true;
      }
    }
  }

  if (mime.startsWith('text/')) return true;
  if (COMPRESSIBLE_EXACT_TYPES.has(mime)) return true;
  if (mime.endsWith('+json') || mime.endsWith('+xml')) return true;

  return false;
}

function appendVaryAcceptEncoding(headers: Headers): void {
  const existing = headers.get('vary');
  if (!existing) {
    headers.set('vary', 'Accept-Encoding');
    return;
  }
  const tokens = existing.split(',');
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!.trim().toLowerCase();
    if (tok === 'accept-encoding' || tok === '*') return;
  }
  headers.set('vary', `${existing}, Accept-Encoding`);
}

function weakenStrongEtag(headers: Headers): void {
  const etag = headers.get('etag');
  if (!etag) return;
  if (etag.startsWith('"')) {
    headers.set('etag', `W/${etag}`);
  }
}

function buildBrotliOptions(
  opts: CompressionBrotliOptions | undefined
): zlib.BrotliOptions {
  const params: Record<number, number> = {
    [zlib.constants.BROTLI_PARAM_QUALITY]:
      opts?.quality ?? DEFAULT_BROTLI_QUALITY,
  };
  if (opts?.mode === 'text') {
    params[zlib.constants.BROTLI_PARAM_MODE] = zlib.constants.BROTLI_MODE_TEXT;
  } else if (opts?.mode === 'font') {
    params[zlib.constants.BROTLI_PARAM_MODE] = zlib.constants.BROTLI_MODE_FONT;
  } else if (opts?.mode === 'generic') {
    params[zlib.constants.BROTLI_PARAM_MODE] =
      zlib.constants.BROTLI_MODE_GENERIC;
  }
  return { params };
}

function compressBuffer(
  bytes: Uint8Array,
  encoding: CompressionEncoding,
  zlibOpts: CompressionZlibOptions | undefined,
  brotliOpts: zlib.BrotliOptions
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const cb = (err: Error | null, result: Buffer) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(new Uint8Array(result.buffer, result.byteOffset, result.byteLength));
    };
    if (encoding === 'br') {
      zlib.brotliCompress(bytes, brotliOpts, cb);
    } else if (encoding === 'gzip') {
      zlib.gzip(bytes, zlibOpts ?? {}, cb);
    } else {
      zlib.deflate(bytes, zlibOpts ?? {}, cb);
    }
  });
}

function compressBodyStream(
  body: ReadableStream<Uint8Array>,
  encoding: CompressionEncoding,
  zlibOpts: CompressionZlibOptions | undefined,
  brotliOpts: zlib.BrotliOptions
): ReadableStream<Uint8Array> {
  if (
    encoding !== 'br' &&
    zlibOpts === undefined &&
    typeof globalThis.CompressionStream === 'function'
  ) {
    return body.pipeThrough(
      new CompressionStream(encoding) as unknown as ReadableWritablePair<
        Uint8Array,
        Uint8Array
      >
    );
  }

  const transform =
    encoding === 'br'
      ? zlib.createBrotliCompress(brotliOpts)
      : encoding === 'gzip'
        ? zlib.createGzip(zlibOpts)
        : zlib.createDeflate(zlibOpts);

  const nodeSource = Readable.fromWeb(
    body as unknown as import('node:stream/web').ReadableStream<Uint8Array>
  );
  nodeSource.on('error', (err) => {
    transform.destroy(err);
  });
  const piped = nodeSource.pipe(transform);
  return Readable.toWeb(piped) as unknown as ReadableStream<Uint8Array>;
}

function isAsyncIterable(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function'
  );
}

function hasHeaderCaseInsensitive(
  headers: Record<string, string | undefined>,
  target: string
): string | undefined {
  if (headers[target] !== undefined) return headers[target];
  for (const key in headers) {
    if (key.toLowerCase() === target) return headers[key];
  }
  return undefined;
}

function deleteHeaderCaseInsensitive(
  headers: Record<string, string | undefined>,
  target: string
): void {
  for (const key in headers) {
    if (key.toLowerCase() === target) {
      delete headers[key];
    }
  }
}

/**
 * HTTP response compression plugin for Zee supporting Brotli (`br`), `gzip`,
 * and `deflate` across Web Fetch, Bun, and Node.js runtimes.
 */
export function compression<const Scope extends HookScope = 'global'>(
  options: CompressionOptions & { scope?: Scope } = {}
) {
  const scope = (options.scope ?? 'global') as Scope;
  const preferredEncodings =
    options.encodings && options.encodings.length > 0
      ? options.encodings
      : DEFAULT_ENCODINGS;
  const threshold = Math.max(0, options.threshold ?? DEFAULT_THRESHOLD);
  const allowStream = options.stream ?? true;
  const brotliOpts = buildBrotliOptions(options.brotliOptions);
  const zlibOpts = options.zlibOptions;
  const canUseZeroCopyFastCheck = typeof options.filter !== 'function';

  return new Zee({
    name: '@zee-js/compression',
    seed: options.seed ?? {
      encodings: preferredEncodings,
      threshold,
      stream: allowStream,
      zlibOptions: zlibOpts ?? null,
      brotliOptions: options.brotliOptions ?? null,
      compressibleTypes: options.compressibleTypes?.map(String) ?? null,
      scope,
    },
  }).onMapResponse(
    async (
      ctx: ZeeContext<any, any, any, any> & { responseValue: unknown }
    ) => {
      const reqMethod = ctx.request.method;
      if (reqMethod === 'HEAD') return undefined;

      const encoding = negotiateEncoding(
        ctx.request.headers.get('accept-encoding'),
        preferredEncodings
      );
      if (!encoding) return undefined;

      let raw = ctx.responseValue;
      let statusCode = ctx.set.status;
      if (raw instanceof ZeeStatusResponse) {
        statusCode = raw.code;
        raw = raw.response;
      } else if (raw instanceof Response) {
        statusCode = raw.status;
      }

      if (
        statusCode < 200 ||
        statusCode === 204 ||
        statusCode === 205 ||
        statusCode === 304
      ) {
        return undefined;
      }

      if (raw === undefined || raw === null) {
        return undefined;
      }

      // Fast pre-flight skips before materializing a Response when no custom filter exists
      if (canUseZeroCopyFastCheck && !(raw instanceof Response)) {
        const presetEncoding = hasHeaderCaseInsensitive(
          ctx.set.headers,
          'content-encoding'
        );
        if (presetEncoding && presetEncoding.toLowerCase() !== 'identity') {
          return undefined;
        }
        const presetCacheControl = hasHeaderCaseInsensitive(
          ctx.set.headers,
          'cache-control'
        );
        if (presetCacheControl && NO_TRANSFORM_RE.test(presetCacheControl)) {
          return undefined;
        }
        if (isAsyncIterable(raw)) {
          const presetCt =
            hasHeaderCaseInsensitive(ctx.set.headers, 'content-type') ??
            'text/event-stream; charset=utf-8';
          if (!isCompressibleContentType(presetCt, options.compressibleTypes)) {
            return undefined;
          }
          if (!allowStream) return undefined;
        } else if (
          typeof raw === 'string' &&
          raw.length * 3 < threshold
        ) {
          return undefined;
        } else if (
          (raw instanceof Uint8Array || raw instanceof ArrayBuffer) &&
          raw.byteLength < threshold
        ) {
          return undefined;
        }
      }

      const wasResponse = ctx.responseValue instanceof Response;
      const baseRes = wasResponse
        ? (ctx.responseValue as Response)
        : mapResponseValue(ctx.responseValue, ctx.set);

      if (baseRes.body === null) return wasResponse ? baseRes : undefined;
      if (
        baseRes.status < 200 ||
        baseRes.status === 204 ||
        baseRes.status === 205 ||
        baseRes.status === 304
      ) {
        return wasResponse ? baseRes : undefined;
      }

      const existingEncoding = baseRes.headers.get('content-encoding');
      if (
        existingEncoding &&
        existingEncoding.trim().toLowerCase() !== 'identity'
      ) {
        return wasResponse ? baseRes : undefined;
      }

      if (baseRes.headers.has('content-range')) {
        return wasResponse ? baseRes : undefined;
      }

      const cacheControl = baseRes.headers.get('cache-control');
      if (cacheControl && NO_TRANSFORM_RE.test(cacheControl)) {
        return wasResponse ? baseRes : undefined;
      }

      const contentType = baseRes.headers.get('content-type') ?? '';
      if (options.filter) {
        const allow = await options.filter({
          request: ctx.request,
          response: baseRes,
          contentType,
        });
        if (!allow) return wasResponse ? baseRes : undefined;
      } else if (
        !isCompressibleContentType(contentType, options.compressibleTypes)
      ) {
        return wasResponse ? baseRes : undefined;
      }

      const declaredLenHeader = baseRes.headers.get('content-length');
      if (declaredLenHeader !== null) {
        const declaredLen = Number(declaredLenHeader);
        if (Number.isFinite(declaredLen) && declaredLen < threshold) {
          return wasResponse ? baseRes : undefined;
        }
      }

      const isStreamInput =
        raw instanceof ReadableStream ||
        isAsyncIterable(raw) ||
        (wasResponse && declaredLenHeader === null);

      if (isStreamInput) {
        if (!allowStream) return wasResponse ? baseRes : undefined;
        const headers = new Headers(baseRes.headers);
        headers.set('content-encoding', encoding);
        headers.delete('content-length');
        deleteHeaderCaseInsensitive(ctx.set.headers, 'content-length');
        appendVaryAcceptEncoding(headers);
        weakenStrongEtag(headers);

        const compressedStream = compressBodyStream(
          baseRes.body,
          encoding,
          zlibOpts,
          brotliOpts
        );
        return new Response(compressedStream, {
          status: baseRes.status,
          statusText: baseRes.statusText,
          headers,
        });
      }

      const ab = await baseRes.arrayBuffer();
      const rawBytes = new Uint8Array(ab);
      if (rawBytes.byteLength < threshold) {
        const headers = new Headers(baseRes.headers);
        appendVaryAcceptEncoding(headers);
        return new Response(rawBytes, {
          status: baseRes.status,
          statusText: baseRes.statusText,
          headers,
        });
      }

      const compressed = await compressBuffer(
        rawBytes,
        encoding,
        zlibOpts,
        brotliOpts
      );
      const headers = new Headers(baseRes.headers);
      headers.set('content-encoding', encoding);
      headers.set('content-length', String(compressed.byteLength));
      deleteHeaderCaseInsensitive(ctx.set.headers, 'content-length');
      appendVaryAcceptEncoding(headers);
      weakenStrongEtag(headers);

      return new Response(compressed as unknown as BodyInit, {
        status: baseRes.status,
        statusText: baseRes.statusText,
        headers,
      });
    },
    { scope }
  );
}

/** Convenience alias for `compression` */
export const compress = compression;

export default compression;
