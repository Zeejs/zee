import { createHash } from 'node:crypto';
import {
  mapResponseValue,
  Zee,
  type HookScope,
  type MaybePromise,
  type ZeeContext,
} from '@zee-js/zee';

/* -------------------------------------------------------------------------- */
/* 1. Core Production Cache Contracts                                         */
/* -------------------------------------------------------------------------- */

export interface CacheEntryMetadata {
  readonly storedAt: number;
  readonly expiresAt: number | null;
  readonly staleUntil: number | null;
  readonly tags?: readonly string[];
}

export interface CacheEnvelope {
  readonly value: string;
  readonly storedAt: number;
  readonly expiresAt: number | null;
  readonly staleUntil: number | null;
  readonly tags?: readonly string[];
}

export interface CacheSetOptions {
  /** Fresh TTL in milliseconds. Omit or <= 0 for no expiration. */
  ttlMs?: number;
  /** Additional window (ms) after `ttlMs` where stale values can still be served while revalidating. */
  staleTtlMs?: number;
  /** Optional invalidation tags associated with this key. */
  tags?: readonly string[];
}

export interface CacheRememberOptions extends CacheSetOptions {
  ttlMs: number;
}

export interface CacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly staleHits: number;
  readonly sets: number;
  readonly deletes: number;
  readonly evictions: number;
  readonly errors: number;
  readonly size?: number;
}

export interface CacheStore {
  get(key: string): Promise<string | null> | string | null;
  set(
    key: string,
    value: string,
    ttlMs?: number | CacheSetOptions
  ): Promise<void> | void;
  delete(key: string): Promise<void> | void;
  /** Optional rich entry fetch supporting Stale-While-Revalidate (SWR). */
  getEntry?(key: string): Promise<CacheEnvelope | null> | CacheEnvelope | null;
  /** Optional tag-based bulk invalidation. */
  invalidateTag?(tag: string): Promise<number> | number;
  /** Optional prefix/glob deletion (`user:*`). */
  deleteByPattern?(pattern: string): Promise<number> | number;
  /** Optional clear all keys. */
  clear?(): Promise<void> | void;
  /** Optional store stats. */
  stats?(): CacheStats;
  dispose?(): Promise<void> | void;
}

function normalizeSetOptions(
  ttlOrOpts?: number | CacheSetOptions
): { ttlMs?: number; staleTtlMs?: number; tags?: readonly string[] } {
  if (ttlOrOpts === undefined) return {};
  if (typeof ttlOrOpts === 'number') return { ttlMs: ttlOrOpts };
  return ttlOrOpts;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

/* -------------------------------------------------------------------------- */
/* 2. True LRU MemoryCacheStore (Tags, SWR, Pattern Delete, Metrics)          */
/* -------------------------------------------------------------------------- */

interface MemoryRecord {
  value: string;
  storedAt: number;
  expiresAt: number | null;
  staleUntil: number | null;
  tags: string[];
}

export class MemoryCacheStore implements CacheStore {
  private readonly items = new Map<string, MemoryRecord>();
  private readonly tagIndex = new Map<string, Set<string>>();
  private readonly maxEntries: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  private _hits = 0;
  private _misses = 0;
  private _staleHits = 0;
  private _sets = 0;
  private _deletes = 0;
  private _evictions = 0;

  constructor(options: { maxEntries?: number; sweepIntervalMs?: number } = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 10_000);
    const sweepMs = options.sweepIntervalMs ?? 60_000;
    if (sweepMs > 0) {
      this.timer = setInterval(() => this.sweep(), sweepMs);
      if (typeof (this.timer as { unref?: () => void }).unref === 'function') {
        (this.timer as { unref: () => void }).unref();
      }
    }
  }

  private unlinkTags(key: string, record: MemoryRecord): void {
    for (let i = 0; i < record.tags.length; i++) {
      const tag = record.tags[i]!;
      const set = this.tagIndex.get(tag);
      if (set) {
        set.delete(key);
        if (set.size === 0) {
          this.tagIndex.delete(tag);
        }
      }
    }
  }

  private removeKey(key: string, countAsEviction = false): boolean {
    const existing = this.items.get(key);
    if (!existing) return false;
    this.items.delete(key);
    this.unlinkTags(key, existing);
    if (countAsEviction) this._evictions += 1;
    return true;
  }

  private touchLru(key: string, record: MemoryRecord): void {
    this.items.delete(key);
    this.items.set(key, record);
  }

  getEntry(key: string): CacheEnvelope | null {
    const entry = this.items.get(key);
    if (!entry) {
      this._misses += 1;
      return null;
    }

    const now = Date.now();
    const hardDeadline = entry.staleUntil ?? entry.expiresAt;
    if (hardDeadline !== null && hardDeadline <= now) {
      this.removeKey(key, false);
      this._misses += 1;
      return null;
    }

    this.touchLru(key, entry);
    if (entry.expiresAt !== null && entry.expiresAt <= now) {
      this._staleHits += 1;
    } else {
      this._hits += 1;
    }

    return {
      value: entry.value,
      storedAt: entry.storedAt,
      expiresAt: entry.expiresAt,
      staleUntil: entry.staleUntil,
      tags: entry.tags,
    };
  }

  get(key: string): string | null {
    const entry = this.items.get(key);
    if (!entry) {
      this._misses += 1;
      return null;
    }
    const now = Date.now();
    if (entry.expiresAt !== null && entry.expiresAt <= now) {
      if (entry.staleUntil === null || entry.staleUntil <= now) {
        this.removeKey(key, false);
      }
      this._misses += 1;
      return null;
    }
    this.touchLru(key, entry);
    this._hits += 1;
    return entry.value;
  }

  set(key: string, value: string, ttlOrOpts?: number | CacheSetOptions): void {
    const opts = normalizeSetOptions(ttlOrOpts);
    const now = Date.now();

    if (this.items.has(key)) {
      this.removeKey(key, false);
    } else if (this.items.size >= this.maxEntries) {
      this.sweep(now);
      while (this.items.size >= this.maxEntries) {
        const oldest = this.items.keys().next().value;
        if (oldest === undefined) break;
        this.removeKey(oldest, true);
      }
    }

    const ttlMs = opts.ttlMs !== undefined && opts.ttlMs > 0 ? opts.ttlMs : undefined;
    const expiresAt = ttlMs !== undefined ? now + ttlMs : null;
    const staleUntil =
      expiresAt !== null && opts.staleTtlMs !== undefined && opts.staleTtlMs > 0
        ? expiresAt + opts.staleTtlMs
        : null;
    const tags = opts.tags ? [...new Set(opts.tags)] : [];

    const record: MemoryRecord = {
      value,
      storedAt: now,
      expiresAt,
      staleUntil,
      tags,
    };
    this.items.set(key, record);
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i]!;
      let set = this.tagIndex.get(tag);
      if (!set) {
        set = new Set<string>();
        this.tagIndex.set(tag, set);
      }
      set.add(key);
    }
    this._sets += 1;
  }

  delete(key: string): void {
    if (this.removeKey(key, false)) {
      this._deletes += 1;
    }
  }

  invalidateTag(tag: string): number {
    const keys = this.tagIndex.get(tag);
    if (!keys || keys.size === 0) return 0;
    const snapshot = [...keys];
    let removed = 0;
    for (let i = 0; i < snapshot.length; i++) {
      if (this.removeKey(snapshot[i]!, false)) {
        removed += 1;
        this._deletes += 1;
      }
    }
    return removed;
  }

  deleteByPattern(pattern: string): number {
    const re = globToRegExp(pattern);
    const matches: string[] = [];
    for (const k of this.items.keys()) {
      if (re.test(k)) matches.push(k);
    }
    for (let i = 0; i < matches.length; i++) {
      this.removeKey(matches[i]!, false);
      this._deletes += 1;
    }
    return matches.length;
  }

  clear(): void {
    this.items.clear();
    this.tagIndex.clear();
  }

  stats(): CacheStats {
    return {
      hits: this._hits,
      misses: this._misses,
      staleHits: this._staleHits,
      sets: this._sets,
      deletes: this._deletes,
      evictions: this._evictions,
      errors: 0,
      size: this.items.size,
    };
  }

  private sweep(now = Date.now()): void {
    for (const [k, v] of this.items.entries()) {
      const deadline = v.staleUntil ?? v.expiresAt;
      if (deadline !== null && deadline <= now) {
        this.removeKey(k, false);
      }
    }
  }

  dispose(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.clear();
  }
}

/* -------------------------------------------------------------------------- */
/* 3. Production Redis Adapter (ioredis / node-redis + Circuit Breaker + Tags)*/
/* -------------------------------------------------------------------------- */

export interface RedisLikeClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>;
  del(key: string): Promise<unknown>;
  delMany?(keys: string[]): Promise<unknown>;
  sadd?(key: string, ...members: string[]): Promise<unknown>;
  sAdd?(key: string, members: string | string[]): Promise<unknown>;
  smembers?(key: string): Promise<string[]>;
  sMembers?(key: string): Promise<string[]>;
  pexpire?(key: string, ms: number): Promise<unknown>;
  pExpire?(key: string, ms: number): Promise<unknown>;
  scan?(
    cursor: string | number,
    ...args: unknown[]
  ): Promise<[string, string[]] | { cursor: number | string; keys: string[] }>;
  ping?(): Promise<unknown>;
  quit?(): Promise<unknown>;
}

export interface RedisCacheAdapterOptions {
  /** Key prefix applied to all cache entries and tag sets (default: 'zee:') */
  keyPrefix?: string;
  /** Redis client dialect for SET expiration options ('auto' | 'ioredis' | 'node-redis') */
  dialect?: 'auto' | 'ioredis' | 'node-redis';
  /** Fail-open on transient Redis outages so callers fall back to origin DB (default: true) */
  failOpen?: boolean;
  /** Consecutive errors before opening circuit breaker (default: 3) */
  failureThreshold?: number;
  /** Circuit breaker cooldown in milliseconds before half-open probe (default: 10000) */
  cooldownMs?: number;
  /** Error callback for logging/telemetry */
  onError?: (err: unknown, operation: string) => void;
}

const ENVELOPE_MAGIC = '__zee_env__:';

function encodeEnvelope(
  value: string,
  ttlMs?: number,
  staleTtlMs?: number,
  tags?: readonly string[]
): string {
  const hasMetadata =
    (staleTtlMs !== undefined && staleTtlMs > 0) ||
    (tags !== undefined && tags.length > 0);
  if (!hasMetadata) return value;

  const now = Date.now();
  const expiresAt = ttlMs !== undefined && ttlMs > 0 ? now + ttlMs : null;
  const staleUntil =
    expiresAt !== null && staleTtlMs !== undefined && staleTtlMs > 0
      ? expiresAt + staleTtlMs
      : null;
  const envelope: CacheEnvelope = {
    value,
    storedAt: now,
    expiresAt,
    staleUntil,
    tags,
  };
  return ENVELOPE_MAGIC + JSON.stringify(envelope);
}

function decodeEnvelope(raw: string): CacheEnvelope {
  if (raw.startsWith(ENVELOPE_MAGIC)) {
    try {
      const parsed = JSON.parse(raw.slice(ENVELOPE_MAGIC.length)) as CacheEnvelope;
      if (parsed && typeof parsed.value === 'string') {
        return parsed;
      }
    } catch {
      // fall through as plain string
    }
  }
  return {
    value: raw,
    storedAt: Date.now(),
    expiresAt: null,
    staleUntil: null,
  };
}

export function createRedisCacheAdapter(
  redis: RedisLikeClient,
  options: RedisCacheAdapterOptions = {}
): CacheStore & {
  ping(): Promise<boolean>;
  stats(): CacheStats;
  invalidateTag(tag: string): Promise<number>;
  deleteByPattern(pattern: string): Promise<number>;
} {
  const prefix = options.keyPrefix ?? 'zee:';
  const failOpen = options.failOpen ?? true;
  const failureThreshold = options.failureThreshold ?? 3;
  const cooldownMs = options.cooldownMs ?? 10_000;
  const dialect = options.dialect ?? 'auto';

  let consecutiveFailures = 0;
  let circuitOpenedAt: number | null = null;
  let _hits = 0;
  let _misses = 0;
  let _staleHits = 0;
  let _sets = 0;
  let _deletes = 0;
  let _errors = 0;

  const isCircuitOpen = (): boolean => {
    if (circuitOpenedAt === null) return false;
    if (Date.now() - circuitOpenedAt >= cooldownMs) {
      // Half-open: allow next attempt through
      circuitOpenedAt = null;
      return false;
    }
    return true;
  };

  const recordSuccess = () => {
    consecutiveFailures = 0;
    circuitOpenedAt = null;
  };

  const recordFailure = (err: unknown, op: string) => {
    _errors += 1;
    consecutiveFailures += 1;
    if (consecutiveFailures >= failureThreshold) {
      circuitOpenedAt = Date.now();
    }
    options.onError?.(err, op);
  };

  const isNodeRedis = (): boolean => {
    if (dialect === 'node-redis') return true;
    if (dialect === 'ioredis') return false;
    return typeof redis.sAdd === 'function' || typeof redis.sMembers === 'function';
  };

  const setWithPx = async (
    fullKey: string,
    payload: string,
    pxMs?: number
  ): Promise<void> => {
    if (pxMs !== undefined && pxMs > 0) {
      const px = Math.max(1, Math.floor(pxMs));
      if (isNodeRedis()) {
        await redis.set(fullKey, payload, { PX: px });
      } else {
        await redis.set(fullKey, payload, 'PX', px);
      }
    } else {
      await redis.set(fullKey, payload);
    }
  };

  const addTagMember = async (
    tagKey: string,
    memberKey: string,
    ttlMs?: number
  ): Promise<void> => {
    if (typeof redis.sadd === 'function') {
      await redis.sadd(tagKey, memberKey);
    } else if (typeof redis.sAdd === 'function') {
      await redis.sAdd(tagKey, memberKey);
    } else {
      return;
    }
    if (ttlMs && ttlMs > 0) {
      const px = Math.max(1, Math.floor(ttlMs));
      if (typeof redis.pexpire === 'function') {
        await redis.pexpire(tagKey, px);
      } else if (typeof redis.pExpire === 'function') {
        await redis.pExpire(tagKey, px);
      }
    }
  };

  const getTagMembers = async (tagKey: string): Promise<string[]> => {
    if (typeof redis.smembers === 'function') {
      return redis.smembers(tagKey);
    }
    if (typeof redis.sMembers === 'function') {
      return redis.sMembers(tagKey);
    }
    return [];
  };

  const delKeys = async (keys: string[]): Promise<void> => {
    if (keys.length === 0) return;
    if (typeof redis.delMany === 'function') {
      await redis.delMany(keys);
      return;
    }
    await Promise.all(keys.map((k) => redis.del(k)));
  };

  return {
    async getEntry(key: string): Promise<CacheEnvelope | null> {
      if (failOpen && isCircuitOpen()) {
        _misses += 1;
        return null;
      }
      try {
        const raw = await redis.get(`${prefix}${key}`);
        recordSuccess();
        if (raw === null) {
          _misses += 1;
          return null;
        }
        const env = decodeEnvelope(raw);
        const now = Date.now();
        const hardDeadline = env.staleUntil ?? env.expiresAt;
        if (hardDeadline !== null && hardDeadline <= now) {
          _misses += 1;
          return null;
        }
        if (env.expiresAt !== null && env.expiresAt <= now) {
          _staleHits += 1;
        } else {
          _hits += 1;
        }
        return env;
      } catch (err) {
        recordFailure(err, 'getEntry');
        if (failOpen) return null;
        throw err;
      }
    },

    async get(key: string): Promise<string | null> {
      if (failOpen && isCircuitOpen()) {
        _misses += 1;
        return null;
      }
      try {
        const raw = await redis.get(`${prefix}${key}`);
        recordSuccess();
        if (raw === null) {
          _misses += 1;
          return null;
        }
        const env = decodeEnvelope(raw);
        if (env.expiresAt !== null && env.expiresAt <= Date.now()) {
          _misses += 1;
          return null;
        }
        _hits += 1;
        return env.value;
      } catch (err) {
        recordFailure(err, 'get');
        if (failOpen) return null;
        throw err;
      }
    },

    async set(
      key: string,
      value: string,
      ttlOrOpts?: number | CacheSetOptions
    ): Promise<void> {
      if (failOpen && isCircuitOpen()) return;
      const opts = normalizeSetOptions(ttlOrOpts);
      const totalPx =
        opts.ttlMs !== undefined && opts.ttlMs > 0
          ? opts.ttlMs + Math.max(0, opts.staleTtlMs ?? 0)
          : undefined;
      const payload = encodeEnvelope(value, opts.ttlMs, opts.staleTtlMs, opts.tags);
      const fullKey = `${prefix}${key}`;

      try {
        await setWithPx(fullKey, payload, totalPx);
        if (opts.tags && opts.tags.length > 0) {
          await Promise.all(
            opts.tags.map((tag) =>
              addTagMember(`${prefix}tag:${tag}`, fullKey, totalPx)
            )
          );
        }
        recordSuccess();
        _sets += 1;
      } catch (err) {
        recordFailure(err, 'set');
        if (!failOpen) throw err;
      }
    },

    async delete(key: string): Promise<void> {
      if (failOpen && isCircuitOpen()) return;
      try {
        await redis.del(`${prefix}${key}`);
        recordSuccess();
        _deletes += 1;
      } catch (err) {
        recordFailure(err, 'delete');
        if (!failOpen) throw err;
      }
    },

    async invalidateTag(tag: string): Promise<number> {
      if (failOpen && isCircuitOpen()) return 0;
      const tagKey = `${prefix}tag:${tag}`;
      try {
        const members = await getTagMembers(tagKey);
        if (members.length > 0) {
          await delKeys([...members, tagKey]);
          _deletes += members.length;
        } else {
          await redis.del(tagKey);
        }
        recordSuccess();
        return members.length;
      } catch (err) {
        recordFailure(err, 'invalidateTag');
        if (failOpen) return 0;
        throw err;
      }
    },

    async deleteByPattern(pattern: string): Promise<number> {
      if (failOpen && isCircuitOpen()) return 0;
      if (typeof redis.scan !== 'function') return 0;
      let cursor: string | number = '0';
      let deleted = 0;
      const matchPattern = `${prefix}${pattern}`;

      try {
        do {
          const res = isNodeRedis()
            ? await redis.scan(Number(cursor), { MATCH: matchPattern, COUNT: 100 })
            : await redis.scan(String(cursor), 'MATCH', matchPattern, 'COUNT', 100);
          let nextCursor: string;
          let batch: string[];
          if (Array.isArray(res)) {
            nextCursor = String(res[0]);
            batch = res[1] ?? [];
          } else {
            nextCursor = String(res.cursor);
            batch = res.keys ?? [];
          }
          if (batch.length > 0) {
            await delKeys(batch);
            deleted += batch.length;
            _deletes += batch.length;
          }
          cursor = nextCursor;
        } while (cursor !== '0');

        recordSuccess();
        return deleted;
      } catch (err) {
        recordFailure(err, 'deleteByPattern');
        if (failOpen) return deleted;
        throw err;
      }
    },

    stats(): CacheStats {
      return {
        hits: _hits,
        misses: _misses,
        staleHits: _staleHits,
        sets: _sets,
        deletes: _deletes,
        evictions: 0,
        errors: _errors,
      };
    },

    async ping(): Promise<boolean> {
      try {
        if (typeof redis.ping === 'function') {
          await redis.ping();
        } else {
          await redis.get(`${prefix}__ping__`);
        }
        recordSuccess();
        return true;
      } catch (err) {
        recordFailure(err, 'ping');
        return false;
      }
    },

    async dispose(): Promise<void> {
      await redis.quit?.();
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 4. Cloudflare KV Cache Adapter                                             */
/* -------------------------------------------------------------------------- */

export interface KvNamespaceLike {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number }
  ): Promise<void>;
  delete(key: string): Promise<void>;
}

export function createKvCacheAdapter(
  kv: KvNamespaceLike,
  options: { keyPrefix?: string } = {}
): CacheStore {
  const prefix = options.keyPrefix ?? 'zee:';

  return {
    async getEntry(key: string): Promise<CacheEnvelope | null> {
      const raw = await kv.get(`${prefix}${key}`);
      if (raw === null) return null;
      const env = decodeEnvelope(raw);
      const deadline = env.staleUntil ?? env.expiresAt;
      if (deadline !== null && deadline <= Date.now()) {
        return null;
      }
      return env;
    },
    async get(key: string): Promise<string | null> {
      const raw = await kv.get(`${prefix}${key}`);
      if (raw === null) return null;
      const env = decodeEnvelope(raw);
      if (env.expiresAt !== null && env.expiresAt <= Date.now()) {
        return null;
      }
      return env.value;
    },
    async set(
      key: string,
      value: string,
      ttlOrOpts?: number | CacheSetOptions
    ): Promise<void> {
      const opts = normalizeSetOptions(ttlOrOpts);
      const totalMs =
        opts.ttlMs !== undefined && opts.ttlMs > 0
          ? opts.ttlMs + Math.max(0, opts.staleTtlMs ?? 0)
          : undefined;
      const payload = encodeEnvelope(value, opts.ttlMs, opts.staleTtlMs, opts.tags);
      if (totalMs !== undefined) {
        // Cloudflare KV requires expirationTtl >= 60 seconds
        const expirationTtl = Math.max(60, Math.ceil(totalMs / 1000));
        await kv.put(`${prefix}${key}`, payload, { expirationTtl });
      } else {
        await kv.put(`${prefix}${key}`, payload);
      }
    },
    async delete(key: string): Promise<void> {
      await kv.delete(`${prefix}${key}`);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 5. Two-Tier L1 + L2 Cache Store                                            */
/* -------------------------------------------------------------------------- */

export interface TieredCacheOptions {
  /** Fast local in-process L1 store (defaults to MemoryCacheStore) */
  l1?: CacheStore;
  /** Distributed L2 store (e.g. Redis or Cloudflare KV) */
  l2: CacheStore;
  /** Maximum TTL for L1 backfill entries in ms (default: 30_000) */
  l1MaxTtlMs?: number;
}

export function createTieredCacheStore(options: TieredCacheOptions): CacheStore {
  const l1 = options.l1 ?? new MemoryCacheStore({ maxEntries: 5_000 });
  const l2 = options.l2;
  const l1MaxTtlMs = options.l1MaxTtlMs ?? 30_000;

  return {
    async getEntry(key: string): Promise<CacheEnvelope | null> {
      const hit1: CacheEnvelope | null = l1.getEntry
        ? await l1.getEntry(key)
        : await Promise.resolve(l1.get(key)).then((val) =>
            val !== null
              ? {
                  value: val,
                  storedAt: Date.now(),
                  expiresAt: null,
                  staleUntil: null,
                }
              : null
          );
      if (hit1) {
        return hit1;
      }

      const hit2: CacheEnvelope | null = l2.getEntry
        ? await l2.getEntry(key)
        : await Promise.resolve(l2.get(key)).then((val) =>
            val !== null
              ? {
                  value: val,
                  storedAt: Date.now(),
                  expiresAt: null,
                  staleUntil: null,
                }
              : null
          );

      if (!hit2) return null;

      // Backfill L1 with remaining TTL capped by l1MaxTtlMs
      const now = Date.now();
      const remainingFresh =
        hit2.expiresAt !== null ? Math.max(0, hit2.expiresAt - now) : l1MaxTtlMs;
      const backfillTtl = Math.min(l1MaxTtlMs, Math.max(1, remainingFresh));
      await l1.set(key, hit2.value, {
        ttlMs: backfillTtl,
        tags: hit2.tags,
      });

      return hit2;
    },

    async get(key: string): Promise<string | null> {
      const hit1 = await l1.get(key);
      if (hit1 !== null) return hit1;

      if (l2.getEntry) {
        const hit2 = await l2.getEntry(key);
        if (!hit2) return null;
        const now = Date.now();
        if (hit2.expiresAt !== null && hit2.expiresAt <= now) {
          return null;
        }
        const remainingFresh =
          hit2.expiresAt !== null
            ? Math.max(1, hit2.expiresAt - now)
            : l1MaxTtlMs;
        await l1.set(key, hit2.value, {
          ttlMs: Math.min(l1MaxTtlMs, remainingFresh),
          tags: hit2.tags,
        });
        return hit2.value;
      }

      const hit2 = await l2.get(key);
      if (hit2 !== null) {
        await l1.set(key, hit2, l1MaxTtlMs);
      }
      return hit2;
    },

    async set(
      key: string,
      value: string,
      ttlOrOpts?: number | CacheSetOptions
    ): Promise<void> {
      const opts = normalizeSetOptions(ttlOrOpts);
      const l1Ttl =
        opts.ttlMs !== undefined && opts.ttlMs > 0
          ? Math.min(opts.ttlMs, l1MaxTtlMs)
          : l1MaxTtlMs;
      await Promise.all([
        l1.set(key, value, { ...opts, ttlMs: l1Ttl }),
        l2.set(key, value, opts),
      ]);
    },

    async delete(key: string): Promise<void> {
      await Promise.all([l1.delete(key), l2.delete(key)]);
    },

    async invalidateTag(tag: string): Promise<number> {
      const [c1, c2] = await Promise.all([
        l1.invalidateTag ? l1.invalidateTag(tag) : 0,
        l2.invalidateTag ? l2.invalidateTag(tag) : 0,
      ]);
      return Math.max(c1, c2);
    },

    async deleteByPattern(pattern: string): Promise<number> {
      const [c1, c2] = await Promise.all([
        l1.deleteByPattern ? l1.deleteByPattern(pattern) : 0,
        l2.deleteByPattern ? l2.deleteByPattern(pattern) : 0,
      ]);
      return Math.max(c1, c2);
    },

    async clear(): Promise<void> {
      await Promise.all([l1.clear?.(), l2.clear?.()]);
    },

    stats(): CacheStats {
      const s1 = l1.stats?.();
      const s2 = l2.stats?.();
      return {
        hits: (s1?.hits ?? 0) + (s2?.hits ?? 0),
        misses: s2?.misses ?? s1?.misses ?? 0,
        staleHits: (s1?.staleHits ?? 0) + (s2?.staleHits ?? 0),
        sets: s2?.sets ?? s1?.sets ?? 0,
        deletes: s2?.deletes ?? s1?.deletes ?? 0,
        evictions: s1?.evictions ?? 0,
        errors: s2?.errors ?? 0,
        size: s1?.size,
      };
    },

    async dispose(): Promise<void> {
      await Promise.all([l1.dispose?.(), l2.dispose?.()]);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 6. ZeeCacheService (Stampede Coalescing + SWR + Tags) + cachePlugin        */
/* -------------------------------------------------------------------------- */

export interface ZeeCacheService {
  get<T = unknown>(key: string): Promise<T | null>;
  set<T = unknown>(
    key: string,
    value: T,
    ttlOrOpts?: number | CacheSetOptions
  ): Promise<void>;
  delete(key: string): Promise<void>;
  invalidateTag(tag: string): Promise<number>;
  invalidateTags(tags: readonly string[]): Promise<number>;
  deleteByPattern(pattern: string): Promise<number>;
  clear(): Promise<void>;
  stats(): CacheStats | null;
  remember<T>(
    key: string,
    ttlOrOpts: number | CacheRememberOptions,
    loader: () => MaybePromise<T>
  ): Promise<T>;
}

export interface CachePluginOptions<DecoratorName extends string = 'cache'> {
  store?: CacheStore;
  decoratorName?: DecoratorName;
  defaultTtlMs?: number;
  maxEntries?: number;
  seed?: unknown;
  /** Optional hook invoked when background SWR refresh fails */
  onRevalidateError?: (err: unknown, key: string) => void;
}

export function createCacheService(
  store: CacheStore,
  options: {
    defaultTtlMs?: number;
    onRevalidateError?: (err: unknown, key: string) => void;
  } = {}
): ZeeCacheService {
  const defaultTtlMs = options.defaultTtlMs;
  const inFlight = new Map<string, Promise<unknown>>();
  const bgRefreshing = new Set<string>();

  const service: ZeeCacheService = {
    async get<T = unknown>(key: string): Promise<T | null> {
      const raw = await store.get(key);
      if (raw === null) return null;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    },

    async set<T = unknown>(
      key: string,
      value: T,
      ttlOrOpts?: number | CacheSetOptions
    ): Promise<void> {
      const opts = normalizeSetOptions(ttlOrOpts);
      const ttlMs = opts.ttlMs ?? defaultTtlMs;
      await store.set(key, JSON.stringify(value), { ...opts, ttlMs });
    },

    async delete(key: string): Promise<void> {
      await store.delete(key);
    },

    async invalidateTag(tag: string): Promise<number> {
      return store.invalidateTag ? await store.invalidateTag(tag) : 0;
    },

    async invalidateTags(tags: readonly string[]): Promise<number> {
      if (!store.invalidateTag || tags.length === 0) return 0;
      const counts = await Promise.all(tags.map((t) => store.invalidateTag!(t)));
      return counts.reduce((acc, n) => acc + n, 0);
    },

    async deleteByPattern(pattern: string): Promise<number> {
      return store.deleteByPattern ? await store.deleteByPattern(pattern) : 0;
    },

    async clear(): Promise<void> {
      await store.clear?.();
    },

    stats(): CacheStats | null {
      return store.stats ? store.stats() : null;
    },

    async remember<T>(
      key: string,
      ttlOrOpts: number | CacheRememberOptions,
      loader: () => MaybePromise<T>
    ): Promise<T> {
      const opts = normalizeSetOptions(ttlOrOpts);
      const now = Date.now();

      if (store.getEntry) {
        const entry = await store.getEntry(key);
        if (entry) {
          let parsed: T | undefined;
          let validJson = true;
          try {
            parsed = JSON.parse(entry.value) as T;
          } catch {
            validJson = false;
          }

          if (validJson) {
            const isExpired =
              entry.expiresAt !== null && entry.expiresAt <= now;
            const withinStale =
              entry.staleUntil !== null && entry.staleUntil > now;

            if (!isExpired) {
              return parsed as T;
            }

            if (withinStale) {
              if (!bgRefreshing.has(key)) {
                bgRefreshing.add(key);
                Promise.resolve()
                  .then(() => loader())
                  .then((fresh) => service.set(key, fresh, opts))
                  .catch((err) => {
                    options.onRevalidateError?.(err, key);
                  })
                  .finally(() => {
                    bgRefreshing.delete(key);
                  });
              }
              return parsed as T;
            }
          }
        }
      } else {
        const cached = await service.get<T>(key);
        if (cached !== null) return cached;
      }

      // Single-flight stampede protection for concurrent cache misses
      const existingFlight = inFlight.get(key);
      if (existingFlight) {
        return existingFlight as Promise<T>;
      }

      const promise = (async () => {
        const loaded = await loader();
        await service.set(key, loaded, opts);
        return loaded;
      })();

      inFlight.set(key, promise);
      try {
        return await promise;
      } finally {
        inFlight.delete(key);
      }
    },
  };

  return service;
}

export function cachePlugin<const DecoratorName extends string = 'cache'>(
  options: CachePluginOptions<DecoratorName> = {}
) {
  const decoratorName = (options.decoratorName ?? 'cache') as DecoratorName;
  const ownStore = !options.store;
  const store =
    options.store ??
    new MemoryCacheStore({ maxEntries: options.maxEntries ?? 10_000 });

  const service = createCacheService(store, {
    defaultTtlMs: options.defaultTtlMs,
    onRevalidateError: options.onRevalidateError,
  });

  return new Zee({
    name: `@zee/db-cache:${decoratorName}`,
    seed: options.seed ?? { decoratorName, defaultTtlMs: options.defaultTtlMs },
  })
    .decorate(decoratorName, service)
    .onStop(async () => {
      if (ownStore) {
        await store.dispose?.();
      }
    });
}

/* -------------------------------------------------------------------------- */
/* 7. HTTP Response Cache Middleware (GET/HEAD, ETag 304, X-Cache, SWR)       */
/* -------------------------------------------------------------------------- */

export interface CacheResponsePluginOptions {
  /** Cache store (defaults to in-memory LRU store) */
  store?: CacheStore;
  /** Fresh response TTL in milliseconds (default: 60_000) */
  ttlMs?: number;
  /** Optional stale-while-revalidate window in milliseconds */
  staleTtlMs?: number;
  /** Request headers included in cache key derivation (e.g. ['accept-language']) */
  varyHeaders?: readonly string[];
  /** Optional invalidation tags (static or dynamic per request) */
  tags?: readonly string[] | ((request: Request) => readonly string[]);
  /** Skip caching dynamically (e.g. skip when Authorization header is present) */
  skip?: (request: Request) => boolean;
  /** Set `X-Cache` header (`HIT` | `MISS` | `STALE` | `BYPASS`, default: true) */
  statusHeader?: boolean;
  /** Generate strong/weak ETag and handle `If-None-Match` -> `304` (default: true) */
  etag?: boolean;
  scope?: HookScope;
  seed?: unknown;
}

interface CachedHttpPayload {
  readonly status: number;
  readonly headers: Array<[string, string]>;
  readonly body: string;
  readonly etag?: string;
}

function buildHttpCacheKey(
  request: Request,
  varyHeaders: readonly string[]
): string {
  const url = new URL(request.url);
  const vary =
    varyHeaders.length > 0
      ? varyHeaders
          .map((h) => `${h.toLowerCase()}=${request.headers.get(h) ?? ''}`)
          .join('&')
      : '';
  return `http:${request.method}:${url.pathname}${url.search}${vary ? `:${vary}` : ''}`;
}

export function cacheResponsePlugin(options: CacheResponsePluginOptions = {}) {
  const ownStore = !options.store;
  const store =
    options.store ?? new MemoryCacheStore({ maxEntries: 5_000 });
  const ttlMs = options.ttlMs ?? 60_000;
  const staleTtlMs = options.staleTtlMs;
  const varyHeaders = options.varyHeaders ?? [];
  const statusHeader = options.statusHeader ?? true;
  const enableEtag = options.etag ?? true;
  const scope = options.scope ?? 'scoped';
  const bypassSet = new WeakSet<Request>();
  const keyMap = new WeakMap<Request, string>();

  return new Zee({
    name: '@zee/db-cache-response',
    seed:
      options.seed ?? {
        ttlMs,
        staleTtlMs,
        varyHeaders,
        scope,
      },
  })
    .onBeforeHandle(
      async (ctx) => {
        const method = ctx.request.method;
        if (method !== 'GET' && method !== 'HEAD') {
          return undefined;
        }
        if (options.skip?.(ctx.request)) {
          bypassSet.add(ctx.request);
          if (statusHeader) ctx.set.headers['x-cache'] = 'BYPASS';
          return undefined;
        }

        const key = buildHttpCacheKey(ctx.request, varyHeaders);
        keyMap.set(ctx.request, key);

        const now = Date.now();
        let entry: CacheEnvelope | null = null;
        if (store.getEntry) {
          entry = await store.getEntry(key);
        } else {
          const raw = await store.get(key);
          if (raw !== null) {
            entry = {
              value: raw,
              storedAt: now,
              expiresAt: null,
              staleUntil: null,
            };
          }
        }

        if (!entry) return undefined;

        let payload: CachedHttpPayload;
        try {
          payload = JSON.parse(entry.value) as CachedHttpPayload;
        } catch {
          return undefined;
        }

        const isExpired = entry.expiresAt !== null && entry.expiresAt <= now;
        const withinStale = entry.staleUntil !== null && entry.staleUntil > now;

        if (isExpired && !withinStale) {
          return undefined;
        }

        const headers = new Headers(payload.headers);
        if (statusHeader) {
          headers.set('x-cache', isExpired ? 'STALE' : 'HIT');
        }
        if (payload.etag && enableEtag) {
          headers.set('etag', payload.etag);
          const ifNoneMatch = ctx.request.headers.get('if-none-match');
          if (ifNoneMatch && ifNoneMatch === payload.etag) {
            return new Response(null, { status: 304, headers });
          }
        }

        return new Response(method === 'HEAD' ? null : payload.body, {
          status: payload.status,
          headers,
        });
      },
      { scope }
    )
    .onMapResponse(
      async (
        ctx: ZeeContext<any, any, any, any> & { responseValue: unknown }
      ) => {
        const method = ctx.request.method;
        if (method !== 'GET' && method !== 'HEAD') return undefined;
        if (bypassSet.has(ctx.request)) {
          bypassSet.delete(ctx.request);
          return undefined;
        }
        if (ctx.responseValue === undefined || ctx.responseValue === null) {
          return undefined;
        }

        const wasResponse = ctx.responseValue instanceof Response;
        const response = wasResponse
          ? (ctx.responseValue as Response)
          : mapResponseValue(ctx.responseValue, ctx.set);

        if (response.status < 200 || response.status >= 300) {
          return wasResponse ? response : undefined;
        }
        if (response.headers.get('x-cache')) {
          return wasResponse ? response : undefined;
        }
        const cc = response.headers.get('cache-control') ?? '';
        if (cc.includes('no-store') || cc.includes('private')) {
          return wasResponse ? response : undefined;
        }
        const contentType = response.headers.get('content-type') ?? '';
        if (contentType.includes('text/event-stream')) {
          return wasResponse ? response : undefined;
        }

        const key =
          keyMap.get(ctx.request) ??
          buildHttpCacheKey(ctx.request, varyHeaders);
        keyMap.delete(ctx.request);

        const body = await response.clone().text();
        const etag = enableEtag
          ? `"${createHash('sha1').update(body, 'utf8').digest('hex').slice(0, 16)}"`
          : undefined;

        const storedHeaders = [...response.headers.entries()].filter(
          ([k]) => k.toLowerCase() !== 'x-cache'
        );
        const payload: CachedHttpPayload = {
          status: response.status,
          headers: storedHeaders,
          body,
          etag,
        };
        const tags =
          typeof options.tags === 'function'
            ? options.tags(ctx.request)
            : options.tags;

        await store.set(key, JSON.stringify(payload), {
          ttlMs,
          staleTtlMs,
          tags,
        });

        const nextHeaders = new Headers(response.headers);
        if (statusHeader) nextHeaders.set('x-cache', 'MISS');
        if (etag && !nextHeaders.has('etag')) nextHeaders.set('etag', etag);
        if (!nextHeaders.has('cache-control')) {
          const maxAgeSec = Math.max(0, Math.floor(ttlMs / 1000));
          const swrSec = staleTtlMs ? Math.floor(staleTtlMs / 1000) : 0;
          nextHeaders.set(
            'cache-control',
            swrSec > 0
              ? `public, max-age=${maxAgeSec}, stale-while-revalidate=${swrSec}`
              : `public, max-age=${maxAgeSec}`
          );
        }

        return new Response(method === 'HEAD' ? null : body, {
          status: response.status,
          headers: nextHeaders,
        });
      },
      { scope }
    )
    .onStop(async () => {
      if (ownStore) {
        await store.dispose?.();
      }
    });
}
