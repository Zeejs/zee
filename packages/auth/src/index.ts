import { Zee, ZeeError, type HookScope, type ZeeContext } from '@zee-js/zee';

export class UnauthorizedError extends ZeeError {
  constructor(message = 'Unauthorized') {
    super(message, { status: 401, code: 'UNAUTHORIZED', expose: true });
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends ZeeError {
  constructor(message = 'Forbidden') {
    super(message, { status: 403, code: 'FORBIDDEN', expose: true });
    this.name = 'ForbiddenError';
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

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

/* -------------------------------------------------------------------------- */
/* 1. Web Crypto JWT Service & Plugin                                          */
/* -------------------------------------------------------------------------- */

export type JwtAlgorithm = 'HS256' | 'HS384' | 'HS512';

export interface JwtPayload extends Record<string, unknown> {
  sub?: string;
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  iat?: number;
  jti?: string;
}

export interface JwtOptions<Name extends string = 'jwt'> {
  name?: Name;
  secret: string | Uint8Array | CryptoKey;
  algorithm?: JwtAlgorithm;
  issuer?: string;
  audience?: string | string[];
  expiresInSec?: number;
  clockToleranceSec?: number;
  cookieName?: string;
  scope?: 'local' | 'scoped' | 'global';
  seed?: unknown;
}

export interface JwtService {
  sign(payload: JwtPayload, options?: { expiresInSec?: number; subject?: string }): Promise<string>;
  verify<T extends JwtPayload = JwtPayload>(token: string): Promise<T | null>;
}

const HASH_ALG_MAP: Record<JwtAlgorithm, 'SHA-256' | 'SHA-384' | 'SHA-512'> = {
  HS256: 'SHA-256',
  HS384: 'SHA-384',
  HS512: 'SHA-512',
};

export function createJwtService(options: Omit<JwtOptions, 'name' | 'scope' | 'seed'>): JwtService {
  const alg: JwtAlgorithm = options.algorithm ?? 'HS256';
  const hashAlg = HASH_ALG_MAP[alg];
  if (!hashAlg) {
    throw new Error(`Unsupported JWT algorithm "${alg}"`);
  }

  let keyPromise: Promise<CryptoKey> | null = null;
  const getKey = (): Promise<CryptoKey> => {
    if (options.secret instanceof CryptoKey) {
      return Promise.resolve(options.secret);
    }
    if (!keyPromise) {
      const bytes =
        typeof options.secret === 'string'
          ? textEncoder.encode(options.secret)
          : options.secret;
      if (bytes.byteLength === 0) {
        throw new Error('JWT secret must not be empty');
      }
      keyPromise = globalThis.crypto.subtle.importKey(
        'raw',
        bytes as BufferSource,
        { name: 'HMAC', hash: hashAlg },
        false,
        ['sign', 'verify']
      );
    }
    return keyPromise;
  };

  const clockTolerance = options.clockToleranceSec ?? 0;

  return {
    async sign(payload, signOpts) {
      const nowSec = Math.floor(Date.now() / 1000);
      const claims: JwtPayload = {
        ...payload,
        iat: payload.iat ?? nowSec,
      };
      if (signOpts?.subject !== undefined) claims.sub = signOpts.subject;
      if (options.issuer !== undefined && claims.iss === undefined) {
        claims.iss = options.issuer;
      }
      if (options.audience !== undefined && claims.aud === undefined) {
        claims.aud = options.audience;
      }
      const ttl = signOpts?.expiresInSec ?? options.expiresInSec;
      if (ttl !== undefined && claims.exp === undefined) {
        claims.exp = nowSec + ttl;
      }

      const headerB64 = toBase64Url(
        textEncoder.encode(JSON.stringify({ alg, typ: 'JWT' }))
      );
      const payloadB64 = toBase64Url(textEncoder.encode(JSON.stringify(claims)));
      const signingInput = `${headerB64}.${payloadB64}`;

      const key = await getKey();
      const sigBuf = await globalThis.crypto.subtle.sign(
        'HMAC',
        key,
        textEncoder.encode(signingInput)
      );
      return `${signingInput}.${toBase64Url(new Uint8Array(sigBuf))}`;
    },

    async verify<T extends JwtPayload = JwtPayload>(token: string): Promise<T | null> {
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
      if (!headerB64 || !payloadB64 || !sigB64) return null;

      const headerBytes = fromBase64Url(headerB64);
      const payloadBytes = fromBase64Url(payloadB64);
      const sigBytes = fromBase64Url(sigB64);
      if (!headerBytes || !payloadBytes || !sigBytes) return null;

      let header: { alg?: unknown };
      let claims: JwtPayload;
      try {
        header = JSON.parse(textDecoder.decode(headerBytes)) as { alg?: unknown };
        claims = JSON.parse(textDecoder.decode(payloadBytes)) as JwtPayload;
      } catch {
        return null;
      }

      // Strictly block alg:none and algorithm confusion attacks
      if (header.alg !== alg) return null;
      if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
        return null;
      }

      const key = await getKey();
      const validSig = await globalThis.crypto.subtle.verify(
        'HMAC',
        key,
        sigBytes as BufferSource,
        textEncoder.encode(`${headerB64}.${payloadB64}`)
      );
      if (!validSig) return null;

      const nowSec = Math.floor(Date.now() / 1000);
      if (typeof claims.exp === 'number' && nowSec - clockTolerance >= claims.exp) {
        return null;
      }
      if (typeof claims.nbf === 'number' && nowSec + clockTolerance < claims.nbf) {
        return null;
      }
      if (options.issuer !== undefined && claims.iss !== options.issuer) {
        return null;
      }
      if (options.audience !== undefined) {
        const expectedAuds = Array.isArray(options.audience)
          ? options.audience
          : [options.audience];
        const actualAuds = Array.isArray(claims.aud)
          ? claims.aud
          : typeof claims.aud === 'string'
            ? [claims.aud]
            : [];
        if (!actualAuds.some((a) => expectedAuds.includes(a))) {
          return null;
        }
      }

      return claims as T;
    },
  };
}

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get('authorization');
  if (!auth) return null;
  if (auth.length > 7 && auth.slice(0, 7).toLowerCase() === 'bearer ') {
    const token = auth.slice(7).trim();
    return token.length > 0 ? token : null;
  }
  return null;
}

export function jwt<const Name extends string = 'jwt'>(options: JwtOptions<Name>) {
  const name = (options.name ?? 'jwt') as Name;
  const scope = options.scope ?? 'global';
  const service = createJwtService(options);

  return new Zee({
    name: `@zee/auth-jwt:${name}`,
    seed: options.seed ?? { name, alg: options.algorithm ?? 'HS256', scope },
  })
    .decorate(name, service)
    .macro({
      requireAuth: {
        async resolve(ctx: ZeeContext<any, any, any, any>) {
          let token = extractBearerToken(ctx.request);
          if (!token && options.cookieName) {
            token = ctx.cookie[options.cookieName]?.value ?? null;
          }
          if (!token) {
            throw new UnauthorizedError('Missing authentication token');
          }
          const payload = await service.verify(token);
          if (!payload) {
            throw new UnauthorizedError('Invalid or expired authentication token');
          }
          return { user: payload };
        },
      },
    });
}

/* -------------------------------------------------------------------------- */
/* 2. Server-Side Session Middleware                                           */
/* -------------------------------------------------------------------------- */

export interface SessionData extends Record<string, unknown> {}

export interface SessionStore {
  get(id: string): Promise<SessionData | null> | SessionData | null;
  set(id: string, data: SessionData, ttlMs: number): Promise<void> | void;
  delete(id: string): Promise<void> | void;
  dispose?(): Promise<void> | void;
}

export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<
    string,
    { data: SessionData; expiresAt: number }
  >();
  private readonly maxSessions: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: { maxSessions?: number; sweepIntervalMs?: number } = {}) {
    this.maxSessions = options.maxSessions ?? 10_000;
    const sweepMs = options.sweepIntervalMs ?? 60_000;
    if (sweepMs > 0) {
      this.timer = setInterval(() => this.sweep(), sweepMs);
      if (typeof (this.timer as { unref?: () => void }).unref === 'function') {
        (this.timer as { unref: () => void }).unref();
      }
    }
  }

  get(id: string): SessionData | null {
    const entry = this.sessions.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.sessions.delete(id);
      return null;
    }
    return { ...entry.data };
  }

  set(id: string, data: SessionData, ttlMs: number): void {
    const now = Date.now();
    if (!this.sessions.has(id) && this.sessions.size >= this.maxSessions) {
      this.sweep(now);
      if (this.sessions.size >= this.maxSessions) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined) this.sessions.delete(oldest);
      }
    }
    this.sessions.set(id, { data: { ...data }, expiresAt: now + ttlMs });
  }

  delete(id: string): void {
    this.sessions.delete(id);
  }

  private sweep(now = Date.now()): void {
    for (const [k, v] of this.sessions.entries()) {
      if (v.expiresAt <= now) this.sessions.delete(k);
    }
  }

  dispose(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.sessions.clear();
  }
}

export interface SessionHandle<T extends SessionData = SessionData> {
  readonly id: string | null;
  readonly data: T;
  get<K extends keyof T>(key: K): T[K] | undefined;
  set<K extends keyof T>(key: K, value: T[K]): void;
  regenerate(): Promise<string>;
  destroy(): Promise<void>;
}

export interface SessionOptions<Scope extends HookScope = 'global'> {
  secret: string | Uint8Array;
  cookieName?: string;
  ttlMs?: number;
  rolling?: boolean;
  store?: SessionStore;
  sameSite?: 'strict' | 'lax' | 'none';
  secure?: boolean;
  path?: string;
  scope?: Scope;
  seed?: unknown;
}

export function session<
  T extends SessionData = SessionData,
  const Scope extends HookScope = 'global'
>(
  options: SessionOptions<Scope>
) {
  const scope = (options.scope ?? 'global') as Scope;
  const cookieName = options.cookieName ?? 'zee_sid';
  const ttlMs = Math.max(1000, options.ttlMs ?? 24 * 60 * 60 * 1000);
  const rolling = options.rolling ?? false;
  const sameSite = options.sameSite ?? 'lax';
  const secure = sameSite === 'none' ? true : options.secure;
  const cookiePath = options.path ?? '/';
  const ownStore = !options.store;
  const store = options.store ?? new MemorySessionStore();

  const secretBytes =
    typeof options.secret === 'string'
      ? textEncoder.encode(options.secret)
      : options.secret;
  if (secretBytes.byteLength === 0) {
    throw new Error('Session secret must not be empty');
  }

  let keyPromise: Promise<CryptoKey> | null = null;
  const getKey = () => {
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

  const signId = async (sid: string): Promise<string> => {
    const key = await getKey();
    const sig = await globalThis.crypto.subtle.sign(
      'HMAC',
      key,
      textEncoder.encode(sid)
    );
    return `${sid}.${toBase64Url(new Uint8Array(sig))}`;
  };

  const verifyCookieId = async (cookieVal: string): Promise<string | null> => {
    const dot = cookieVal.indexOf('.');
    if (dot <= 0) return null;
    const sid = cookieVal.slice(0, dot);
    const sigB64 = cookieVal.slice(dot + 1);
    const sigBytes = fromBase64Url(sigB64);
    if (!sigBytes) return null;
    const key = await getKey();
    const ok = await globalThis.crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes as BufferSource,
      textEncoder.encode(sid)
    );
    return ok ? sid : null;
  };

  const newSessionId = (): string =>
    toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));

  interface InternalSessionState {
    sid: string | null;
    data: T;
    dirty: boolean;
    destroyed: boolean;
  }

  const stateMap = new WeakMap<Request, InternalSessionState>();

  const persistIfNeeded = async (ctx: ZeeContext<any, any, any, any>) => {
    const st = stateMap.get(ctx.request);
    if (!st) return;
    if (st.destroyed) {
      if (st.sid) await store.delete(st.sid);
      ctx.set.cookie[cookieName] = {
        value: undefined,
        httpOnly: true,
        sameSite,
        secure,
        partitioned: sameSite === 'none' ? true : undefined,
        path: cookiePath,
        maxAge: 0,
      };
      st.dirty = false;
      return;
    }
    if (st.dirty) {
      if (!st.sid) st.sid = newSessionId();
      await store.set(st.sid, st.data, ttlMs);
      const signed = await signId(st.sid);
      ctx.set.cookie[cookieName] = {
        value: signed,
        httpOnly: true,
        sameSite,
        secure,
        partitioned: sameSite === 'none' ? true : undefined,
        path: cookiePath,
        maxAge: Math.floor(ttlMs / 1000),
      };
      st.dirty = false;
    }
  };

  return new Zee({
    name: '@zee-js/auth-session',
    seed: options.seed ?? { cookieName, ttlMs, scope, sameSite },
  })
    .derive(
      async (ctx) => {
        const rawCookie = ctx.cookie[cookieName]?.value;
        let sid: string | null = null;
        let data: T = {} as T;
        if (rawCookie) {
          const verifiedSid = await verifyCookieId(rawCookie);
          if (verifiedSid) {
            const loaded = await store.get(verifiedSid);
            if (loaded) {
              sid = verifiedSid;
              data = loaded as T;
            }
          }
        }

        const st: InternalSessionState = {
          sid,
          data,
          dirty: rolling && sid !== null,
          destroyed: false,
        };
        stateMap.set(ctx.request, st);

        const handle: SessionHandle<T> = {
          get id() {
            return st.sid;
          },
          get data() {
            return st.data;
          },
          get(key) {
            return st.data[key];
          },
          set(key, value) {
            st.data[key] = value;
            st.dirty = true;
            st.destroyed = false;
          },
          async regenerate() {
            if (st.sid) await store.delete(st.sid);
            st.sid = newSessionId();
            st.dirty = true;
            st.destroyed = false;
            return st.sid;
          },
          async destroy() {
            st.data = {} as T;
            st.destroyed = true;
            st.dirty = false;
          },
        };

        return { session: handle };
      },
      { scope }
    )
    .onAfterHandle(
      async (ctx) => {
        await persistIfNeeded(ctx);
        return undefined;
      },
      { scope }
    )
    .onMapResponse(
      async (ctx) => {
        await persistIfNeeded(ctx);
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
/* 3. API Key Authentication                                                   */
/* -------------------------------------------------------------------------- */

export interface ApiKeyRecord {
  id: string;
  roles?: string[];
  permissions?: string[];
  metadata?: Record<string, unknown>;
}

export interface ApiKeyOptions {
  keys?: Record<string, ApiKeyRecord>;
  verify?: (
    key: string,
    ctx: ZeeContext<any, any, any, any>
  ) => Promise<ApiKeyRecord | null> | ApiKeyRecord | null;
  headerName?: string;
  allowBearer?: boolean;
  scope?: 'local' | 'scoped' | 'global';
  seed?: unknown;
}

async function sha256(value: string): Promise<Uint8Array> {
  const buf = await globalThis.crypto.subtle.digest(
    'SHA-256',
    textEncoder.encode(value)
  );
  return new Uint8Array(buf);
}

export function apiKey(options: ApiKeyOptions) {
  const headerName = (options.headerName ?? 'x-api-key').toLowerCase();
  const allowBearer = options.allowBearer ?? true;

  let hashedEntriesPromise: Promise<
    Array<{ digest: Uint8Array; record: ApiKeyRecord }>
  > | null = null;

  const getHashedEntries = () => {
    if (!hashedEntriesPromise) {
      const entries = Object.entries(options.keys ?? {});
      hashedEntriesPromise = Promise.all(
        entries.map(async ([rawKey, record]) => ({
          digest: await sha256(rawKey),
          record,
        }))
      );
    }
    return hashedEntriesPromise;
  };

  const extractKey = (request: Request): string | null => {
    const direct = request.headers.get(headerName);
    if (direct && direct.trim().length > 0) return direct.trim();
    if (allowBearer) {
      const bearer = extractBearerToken(request);
      if (bearer) return bearer;
    }
    return null;
  };

  const verifyKey = async (
    raw: string,
    ctx: ZeeContext<any, any, any, any>
  ): Promise<ApiKeyRecord | null> => {
    if (options.verify) {
      return await options.verify(raw, ctx);
    }
    const entries = await getHashedEntries();
    if (entries.length === 0) return null;
    const candidateDigest = await sha256(raw);
    let matched: ApiKeyRecord | null = null;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (timingSafeEqualBytes(candidateDigest, entry.digest)) {
        matched = entry.record;
      }
    }
    return matched;
  };

  return new Zee({
    name: '@zee-js/auth-api-key',
    seed: options.seed ?? { headerName, allowBearer },
  }).macro({
    requireApiKey: {
      async resolve(ctx: ZeeContext<any, any, any, any>) {
        const raw = extractKey(ctx.request);
        if (!raw) {
          throw new UnauthorizedError('Missing API key');
        }
        const record = await verifyKey(raw, ctx);
        if (!record) {
          throw new UnauthorizedError('Invalid API key');
        }
        return { apiKeyRecord: record };
      },
    },
  });
}

/* -------------------------------------------------------------------------- */
/* 4. RBAC Guards & Macros                                                     */
/* -------------------------------------------------------------------------- */

export interface AuthSubject {
  roles?: string[];
  permissions?: string[];
  [key: string]: unknown;
}

export type SubjectExtractor = (
  ctx: ZeeContext<any, any, any, any>
) => AuthSubject | null | undefined;

const defaultSubjectExtractor: SubjectExtractor = (ctx) => {
  const rec = ctx as Record<string, unknown>;
  return (rec.user as AuthSubject | undefined) ??
    (rec.apiKeyRecord as AuthSubject | undefined) ??
    null;
};

export function requireRoles(
  required: string | string[],
  extractSubject: SubjectExtractor = defaultSubjectExtractor
) {
  const list = Array.isArray(required) ? required : [required];
  return (ctx: ZeeContext<any, any, any, any>) => {
    const subject = extractSubject(ctx);
    if (!subject) {
      throw new UnauthorizedError('Authentication required');
    }
    const userRoles = subject.roles ?? [];
    const allowed = list.some((r) => userRoles.includes(r));
    if (!allowed) {
      throw new ForbiddenError(
        `Missing required role (${list.join(' or ')})`
      );
    }
    return undefined;
  };
}

export function requirePermissions(
  required: string | string[],
  extractSubject: SubjectExtractor = defaultSubjectExtractor
) {
  const list = Array.isArray(required) ? required : [required];
  return (ctx: ZeeContext<any, any, any, any>) => {
    const subject = extractSubject(ctx);
    if (!subject) {
      throw new UnauthorizedError('Authentication required');
    }
    const userPerms = subject.permissions ?? [];
    const allowed = list.every((p) => userPerms.includes(p));
    if (!allowed) {
      throw new ForbiddenError(
        `Missing required permissions (${list.join(', ')})`
      );
    }
    return undefined;
  };
}

const EMPTY_RESOLVED: Record<string, unknown> = {};

export function rbac(options: { extractSubject?: SubjectExtractor } = {}) {
  const extract = options.extractSubject ?? defaultSubjectExtractor;
  return new Zee({ name: '@zee-js/auth-rbac' }).macro({
    roles: (required: string | string[]) => ({
      order: 10,
      resolve(ctx: ZeeContext<any, any, any, any>) {
        requireRoles(required, extract)(ctx);
        return EMPTY_RESOLVED;
      },
    }),
    permissions: (required: string | string[]) => ({
      order: 10,
      resolve(ctx: ZeeContext<any, any, any, any>) {
        requirePermissions(required, extract)(ctx);
        return EMPTY_RESOLVED;
      },
    }),
  });
}
