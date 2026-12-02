import { Zee, ZeeError, type HookScope, type ZeeContext } from '@zee-js/zee';

const CONTROL_CHAR_RE = /[\r\n\0]/;

function assertSafeHeader(name: string, value: string): string {
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid control characters in security header "${name}"`);
  }
  return value;
}

export class RateLimitError extends ZeeError {
  readonly retryAfterSec: number;

  constructor(retryAfterSec: number, message = 'Too Many Requests') {
    super(message, { status: 429, code: 'RATE_LIMITED', expose: true });
    this.name = 'RateLimitError';
    this.retryAfterSec = retryAfterSec;
  }
}

export class CsrfError extends ZeeError {
  constructor(message = 'Invalid or missing CSRF token') {
    super(message, { status: 403, code: 'CSRF_FORBIDDEN', expose: true });
    this.name = 'CsrfError';
  }
}

/* -------------------------------------------------------------------------- */
/* 1. Security Headers Plugin                                                  */
/* -------------------------------------------------------------------------- */

export type CspDirectives = Record<string, string | string[]>;

export interface SecurityHeadersOptions {
  contentSecurityPolicy?: string | CspDirectives | false;
  strictTransportSecurity?:
    | boolean
    | { maxAge?: number; includeSubDomains?: boolean; preload?: boolean };
  xContentTypeOptions?: boolean;
  xFrameOptions?: 'DENY' | 'SAMEORIGIN' | false;
  referrerPolicy?: string | false;
  crossOriginOpenerPolicy?: string | false;
  crossOriginResourcePolicy?: string | false;
  permissionsPolicy?: string | Record<string, string[]> | false;
  scope?: HookScope;
  seed?: unknown;
}

function serializeCsp(csp: string | CspDirectives): string {
  if (typeof csp === 'string') return assertSafeHeader('content-security-policy', csp);
  const parts: string[] = [];
  for (const [directive, rawVal] of Object.entries(csp)) {
    const val = Array.isArray(rawVal) ? rawVal.join(' ') : rawVal;
    parts.push(val.length > 0 ? `${directive} ${val}` : directive);
  }
  return assertSafeHeader('content-security-policy', parts.join('; '));
}

function serializePermissionsPolicy(
  policy: string | Record<string, string[]>
): string {
  if (typeof policy === 'string') return assertSafeHeader('permissions-policy', policy);
  const parts: string[] = [];
  for (const [feature, origins] of Object.entries(policy)) {
    parts.push(`${feature}=(${origins.join(' ')})`);
  }
  return assertSafeHeader('permissions-policy', parts.join(', '));
}

export function securityHeaders<const Scope extends HookScope = 'global'>(
  options: SecurityHeadersOptions & { scope?: Scope } = {}
) {
  const scope = (options.scope ?? 'global') as Scope;
  const staticHeaders: Record<string, string> = {};

  if (options.xContentTypeOptions !== false) {
    staticHeaders['x-content-type-options'] = 'nosniff';
  }
  if (options.xFrameOptions !== false) {
    staticHeaders['x-frame-options'] = options.xFrameOptions ?? 'SAMEORIGIN';
  }
  if (options.referrerPolicy !== false) {
    staticHeaders['referrer-policy'] = assertSafeHeader(
      'referrer-policy',
      options.referrerPolicy ?? 'strict-origin-when-cross-origin'
    );
  }
  if (options.crossOriginOpenerPolicy !== false) {
    staticHeaders['cross-origin-opener-policy'] = assertSafeHeader(
      'cross-origin-opener-policy',
      options.crossOriginOpenerPolicy ?? 'same-origin'
    );
  }
  if (options.crossOriginResourcePolicy !== false) {
    staticHeaders['cross-origin-resource-policy'] = assertSafeHeader(
      'cross-origin-resource-policy',
      options.crossOriginResourcePolicy ?? 'same-origin'
    );
  }
  if (options.contentSecurityPolicy) {
    staticHeaders['content-security-policy'] = serializeCsp(
      options.contentSecurityPolicy
    );
  }
  if (options.permissionsPolicy) {
    staticHeaders['permissions-policy'] = serializePermissionsPolicy(
      options.permissionsPolicy
    );
  }
  if (options.strictTransportSecurity) {
    const hsts =
      options.strictTransportSecurity === true
        ? { maxAge: 15552000, includeSubDomains: true, preload: false }
        : options.strictTransportSecurity;
    let val = `max-age=${Math.max(0, Math.floor(hsts.maxAge ?? 15552000))}`;
    if (hsts.includeSubDomains !== false) val += '; includeSubDomains';
    if (hsts.preload) val += '; preload';
    staticHeaders['strict-transport-security'] = val;
  }

  const entries = Object.entries(staticHeaders);

  return new Zee({
    name: '@zee-js/security-headers',
    seed: options.seed ?? staticHeaders,
  })
    .onTransform(
      (ctx) => {
        for (let i = 0; i < entries.length; i++) {
          const [k, v] = entries[i]!;
          if (ctx.set.headers[k] === undefined) {
            ctx.set.headers[k] = v;
          }
        }
      },
      { scope }
    )
    .onMapResponse(
      (ctx) => {
        for (let i = 0; i < entries.length; i++) {
          const [k, v] = entries[i]!;
          if (ctx.set.headers[k] === undefined) {
            ctx.set.headers[k] = v;
          }
        }
        return undefined;
      },
      { scope }
    );
}

/* -------------------------------------------------------------------------- */
/* 2. Rate Limiter Plugin                                                      */
/* -------------------------------------------------------------------------- */

export interface RateLimitEntry {
  count: number;
  resetAt: number;
}

export interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<RateLimitEntry> | RateLimitEntry;
  reset?(key: string): Promise<void> | void;
  dispose?(): Promise<void> | void;
}

export class MemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, RateLimitEntry>();
  private readonly maxEntries: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: { maxEntries?: number; sweepIntervalMs?: number } = {}) {
    this.maxEntries = options.maxEntries ?? 10_000;
    const intervalMs = options.sweepIntervalMs ?? 60_000;
    if (intervalMs > 0) {
      this.timer = setInterval(() => this.sweep(), intervalMs);
      if (typeof (this.timer as { unref?: () => void }).unref === 'function') {
        (this.timer as { unref: () => void }).unref();
      }
    }
  }

  increment(key: string, windowMs: number): RateLimitEntry {
    const now = Date.now();
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      if (!existing && this.buckets.size >= this.maxEntries) {
        this.sweep(now);
        if (this.buckets.size >= this.maxEntries) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey !== undefined) this.buckets.delete(oldestKey);
        }
      }
      const fresh: RateLimitEntry = { count: 1, resetAt: now + windowMs };
      this.buckets.set(key, fresh);
      return fresh;
    }
    existing.count += 1;
    return existing;
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  private sweep(now = Date.now()): void {
    for (const [k, v] of this.buckets.entries()) {
      if (v.resetAt <= now) this.buckets.delete(k);
    }
  }

  dispose(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.buckets.clear();
  }
}

export interface RateLimitOptions {
  windowMs?: number;
  max?: number;
  trustProxy?: boolean;
  keyGenerator?: (ctx: ZeeContext<any, any, any, any>) => string;
  skip?: (ctx: ZeeContext<any, any, any, any>) => boolean | Promise<boolean>;
  store?: RateLimitStore;
  maxEntries?: number;
  message?: string;
  scope?: HookScope;
  seed?: unknown;
}

export function rateLimit<const Scope extends HookScope = 'global'>(
  options: RateLimitOptions & { scope?: Scope } = {}
) {
  const windowMs = Math.max(100, options.windowMs ?? 60_000);
  const max = Math.max(1, options.max ?? 100);
  const trustProxy = options.trustProxy ?? false;
  const scope = (options.scope ?? 'global') as Scope;
  const ownStore = !options.store;
  const store =
    options.store ??
    new MemoryRateLimitStore({ maxEntries: options.maxEntries ?? 10_000 });

  const resolveKey = (ctx: ZeeContext<any, any, any, any>): string => {
    if (options.keyGenerator) return options.keyGenerator(ctx);
    if (trustProxy) {
      const fwd = ctx.request.headers.get('x-forwarded-for');
      if (fwd) {
        const ip = fwd.split(',')[0]?.trim();
        if (ip) return ip;
      }
    }
    return ctx.server?.requestIP(ctx.request) ?? 'anonymous';
  };

  return new Zee({
    name: '@zee-js/rate-limit',
    seed: options.seed ?? { windowMs, max, scope, trustProxy },
  })
    .onBeforeHandle(
      async (ctx) => {
        if (options.skip && (await options.skip(ctx))) return undefined;

        const key = resolveKey(ctx);
        const entry = await store.increment(key, windowMs);
        const remaining = Math.max(0, max - entry.count);
        const resetSec = Math.max(1, Math.ceil((entry.resetAt - Date.now()) / 1000));

        ctx.set.headers['ratelimit-limit'] = String(max);
        ctx.set.headers['ratelimit-remaining'] = String(remaining);
        ctx.set.headers['ratelimit-reset'] = String(resetSec);

        if (entry.count > max) {
          ctx.set.headers['retry-after'] = String(resetSec);
          throw new RateLimitError(resetSec, options.message ?? 'Too Many Requests');
        }
        return undefined;
      },
      { scope }
    )
    .onStop(async () => {
      if (ownStore) {
        await store.dispose?.();
      }
    });
}

/* -------------------------------------------------------------------------- */
/* 3. CSRF Protection Plugin                                                  */
/* -------------------------------------------------------------------------- */

const textEncoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64url');
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(input: string): Uint8Array | null {
  try {
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(input, 'base64url'));
    }
    const pad = '='.repeat((4 - (input.length % 4)) % 4);
    const bin = atob(input.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function getRuntimeEnvSecret(): string | undefined {
  const g = globalThis as { process?: { env?: Record<string, string | undefined> } };
  const val = g.process?.env?.ZEE_CSRF_SECRET;
  return val && val.length >= 16 ? val : undefined;
}

export interface CsrfOptions<Scope extends HookScope = 'global'> {
  secret?: string | Uint8Array;
  cookieName?: string;
  headerName?: string;
  protectedMethods?: string[];
  verifyOrigin?: boolean;
  trustProxy?: boolean;
  allowedOrigins?: string[];
  sameSite?: 'strict' | 'lax' | 'none';
  secure?: boolean;
  httpOnly?: boolean;
  path?: string;
  scope?: Scope;
  seed?: unknown;
}

export function csrf<const Scope extends HookScope = 'global'>(
  options: CsrfOptions<Scope> = {}
) {
  const scope = (options.scope ?? 'global') as Scope;
  const cookieName = options.cookieName ?? 'zee_csrf';
  const headerName = (options.headerName ?? 'x-csrf-token').toLowerCase();
  const protectedMethods = new Set(
    (options.protectedMethods ?? ['POST', 'PUT', 'PATCH', 'DELETE']).map((m) =>
      m.toUpperCase()
    )
  );
  const verifyOrigin = options.verifyOrigin ?? true;
  const trustProxy = options.trustProxy ?? false;
  const allowedOrigins = options.allowedOrigins ? new Set(options.allowedOrigins) : null;
  const sameSite = options.sameSite ?? 'lax';
  const secure = sameSite === 'none' ? true : options.secure;
  const cookiePath = options.path ?? '/';

  const rawSecret =
    options.secret ??
    getRuntimeEnvSecret() ??
    globalThis.crypto.getRandomValues(new Uint8Array(32));
  const secretBytes =
    typeof rawSecret === 'string' ? textEncoder.encode(rawSecret) : rawSecret;

  let keyPromise: Promise<CryptoKey> | null = null;
  const getHmacKey = () => {
    if (!keyPromise) {
      keyPromise = globalThis.crypto.subtle.importKey(
        'raw',
        secretBytes as BufferSource,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign', 'verify']
      );
    }
    return keyPromise;
  };

  const issueToken = async (): Promise<string> => {
    const nonce = toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(24)));
    const key = await getHmacKey();
    const sigBuf = await globalThis.crypto.subtle.sign(
      'HMAC',
      key,
      textEncoder.encode(nonce)
    );
    return `${nonce}.${toBase64Url(new Uint8Array(sigBuf))}`;
  };

  const verifySignedToken = async (token: string): Promise<boolean> => {
    const dot = token.indexOf('.');
    if (dot <= 0) return false;
    const nonce = token.slice(0, dot);
    const sigB64 = token.slice(dot + 1);
    const sigBytes = fromBase64Url(sigB64);
    if (!sigBytes) return false;
    const key = await getHmacKey();
    return globalThis.crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes as BufferSource,
      textEncoder.encode(nonce)
    );
  };

  const isSameOrigin = (request: Request): boolean => {
    const originHeader = request.headers.get('origin');
    const refererHeader = request.headers.get('referer');
    const candidate = originHeader ?? refererHeader;
    if (!candidate) return true; // Non-browser clients without Origin/Referer still must pass CSRF token

    let candidateOrigin: string;
    try {
      candidateOrigin = new URL(candidate).origin;
    } catch {
      return false;
    }

    if (allowedOrigins && allowedOrigins.has(candidateOrigin)) {
      return true;
    }

    const fwdHost = trustProxy ? request.headers.get('x-forwarded-host') : null;
    const host = (fwdHost ? fwdHost.split(',')[0]!.trim() : null) ?? request.headers.get('host');
    if (!host) return false;

    try {
      const candidateHost = new URL(candidateOrigin).host;
      return candidateHost === host;
    } catch {
      return false;
    }
  };

  return new Zee({
    name: '@zee-js/csrf',
    seed: options.seed ?? { cookieName, headerName, scope, sameSite },
  })
    .derive(
      (ctx) => ({
        csrfToken: async (): Promise<string> => {
          const existing = ctx.cookie[cookieName]?.value;
          if (existing && (await verifySignedToken(existing))) {
            return existing;
          }
          const created = await issueToken();
          ctx.set.cookie[cookieName] = {
            value: created,
            httpOnly: options.httpOnly ?? false,
            sameSite,
            secure,
            partitioned: sameSite === 'none' ? true : undefined,
            path: cookiePath,
          };
          return created;
        },
      }),
      { scope }
    )
    .onBeforeHandle(
      async (ctx) => {
        if (!protectedMethods.has(ctx.request.method.toUpperCase())) {
          return undefined;
        }
        if (verifyOrigin && !isSameOrigin(ctx.request)) {
          throw new CsrfError('Cross-site request origin mismatch');
        }
        const cookieToken = ctx.cookie[cookieName]?.value;
        const headerToken = ctx.request.headers.get(headerName);
        if (!cookieToken || !headerToken) {
          throw new CsrfError('Missing CSRF token');
        }
        const a = textEncoder.encode(cookieToken);
        const b = textEncoder.encode(headerToken);
        if (!timingSafeEqualBytes(a, b)) {
          throw new CsrfError('CSRF token mismatch');
        }
        if (!(await verifySignedToken(headerToken))) {
          throw new CsrfError('Invalid CSRF token signature');
        }
        return undefined;
      },
      { scope }
    );
}
