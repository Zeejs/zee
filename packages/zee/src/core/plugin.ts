import type { Zee } from './app.ts';
import type { AppLifecycleHook, MaybePromise, SingletonState, AppContextScopes } from './types.ts';

/**
 * Deterministic canonical serializer used for `(name, seed)` plugin deduplication checksums.
 */
export function canonicalStringify(
  value: unknown,
  seen = new WeakSet<object>()
): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean' || type === 'number') {
    return Object.is(value, -0) ? '-0' : String(value);
  }
  if (type === 'bigint') return `${String(value)}n`;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'symbol') return `sym:${String(value)}`;
  if (type === 'function') {
    const fn = value as Function;
    return `fn:${fn.name || 'anonymous'}:${fn.length}`;
  }

  const obj = value as object;
  if (seen.has(obj)) return '[Circular]';
  seen.add(obj);

  try {
    if (Array.isArray(obj)) {
      const items: string[] = new Array(obj.length);
      for (let i = 0; i < obj.length; i++) {
        items[i] = canonicalStringify(obj[i], seen);
      }
      return `[${items.join(',')}]`;
    }
    if (obj instanceof Date) return `date:${obj.toISOString()}`;
    if (obj instanceof RegExp) return `re:${obj.source}/${obj.flags}`;
    if (obj instanceof Set) {
      const items = Array.from(obj, (v) => canonicalStringify(v, seen)).sort();
      return `set:{${items.join(',')}}`;
    }
    if (obj instanceof Map) {
      const entries = Array.from(obj.entries())
        .map(([k, v]) => `${canonicalStringify(k, seen)}=>${canonicalStringify(v, seen)}`)
        .sort();
      return `map:{${entries.join(',')}}`;
    }

    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (record[k] === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalStringify(record[k], seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Fast deterministic 53-bit dual FNV-1a hash for plugin `(name, seed)` keys.
 */
export function fnv1aHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x01000193);
  }
  return ((h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0'));
}

export function computePluginKey(
  name: string | undefined,
  seed: unknown
): string | undefined {
  if (!name) return undefined;
  const serialized = `${name}\0${canonicalStringify(seed)}`;
  return `${name}::${fnv1aHash(serialized)}`;
}

export interface ZeePlugin<
  OutZee extends Zee<any, any, any, any, any, any> = Zee<any, any, any, any, any, any>
> {
  readonly '~zeePlugin': true;
  readonly name?: string;
  readonly seed?: unknown;
  readonly prefix?: string;
  readonly setup: (
    app: Zee<any, SingletonState, AppContextScopes, {}, {}, {}>
  ) => MaybePromise<OutZee>;
  readonly onStart?: AppLifecycleHook<any, any>;
  readonly onStop?: AppLifecycleHook<any, any>;
}

export interface DefinePluginOptions<
  Prefix extends string = '',
  OutZee extends Zee<any, any, any, any, any, any> = Zee<Prefix>
> {
  name?: string;
  seed?: unknown;
  prefix?: Prefix;
  setup: (app: Zee<Prefix>) => MaybePromise<OutZee>;
  onStart?: AppLifecycleHook<
    NoInfer<OutZee> extends Zee<any, infer S, any, any, any, any>
      ? S['store']
      : Record<string, unknown>,
    NoInfer<OutZee> extends Zee<any, infer S, any, any, any, any>
      ? S['decorator']
      : Record<string, unknown>
  >;
  onStop?: AppLifecycleHook<
    NoInfer<OutZee> extends Zee<any, infer S, any, any, any, any>
      ? S['store']
      : Record<string, unknown>,
    NoInfer<OutZee> extends Zee<any, infer S, any, any, any, any>
      ? S['decorator']
      : Record<string, unknown>
  >;
}

/**
 * Defines a reusable, encapsulated Zee plugin with optional `(name, seed)`
 * deduplication, sync or async `setup`, and `onStart`/`onStop` resource hooks.
 */
export function definePlugin<
  const Prefix extends string = '',
  OutZee extends Zee<any, any, any, any, any, any> = Zee<Prefix>
>(options: DefinePluginOptions<Prefix, OutZee>): ZeePlugin<OutZee> {
  return {
    '~zeePlugin': true,
    name: options.name,
    seed: options.seed,
    prefix: options.prefix,
    setup: options.setup as ZeePlugin<OutZee>['setup'],
    onStart: options.onStart,
    onStop: options.onStop,
  };
}

export function isZeePlugin(value: unknown): value is ZeePlugin<any> {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { '~zeePlugin'?: unknown })['~zeePlugin'] === true &&
    typeof (value as { setup?: unknown }).setup === 'function'
  );
}
