import type { CookieHandle, CookieOptions, ZeeCookieEntry } from './types.ts';

const CONTROL_CHAR_RE = /[\r\n\0]/;

function assertSafeCookieToken(value: string, label: string): void {
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid control characters in cookie ${label}`);
  }
}

export function parseCookieHeader(header: string | null): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  if (!header) return result;

  let start = 0;
  const len = header.length;

  while (start < len) {
    let eq = header.indexOf('=', start);
    if (eq === -1) break;

    let end = header.indexOf(';', start);
    if (end === -1) end = len;

    if (end < eq) {
      start = end + 1;
      continue;
    }

    const name = header.slice(start, eq).trim();
    if (name.length > 0 && result[name] === undefined) {
      let val = header.slice(eq + 1, end).trim();
      if (val.length >= 2 && val.charCodeAt(0) === 34 && val.charCodeAt(val.length - 1) === 34) {
        val = val.slice(1, -1);
      }
      if (val.includes('%')) {
        try {
          val = decodeURIComponent(val);
        } catch {
          // Keep raw value if malformed percent-encoding
        }
      }
      result[name] = val;
    }

    start = end + 1;
  }

  return result;
}

export function serializeSetCookie(
  name: string,
  entry: ZeeCookieEntry,
  defaults?: CookieOptions
): string {
  assertSafeCookieToken(name, 'name');
  const val = entry.value ?? '';
  assertSafeCookieToken(val, 'value');

  const merged: CookieOptions = {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    ...defaults,
    ...entry,
  };

  let str = `${name}=${encodeURIComponent(val)}`;

  if (merged.maxAge !== undefined && Number.isFinite(merged.maxAge)) {
    str += `; Max-Age=${Math.floor(merged.maxAge)}`;
  }
  if (merged.domain) {
    assertSafeCookieToken(merged.domain, 'domain');
    str += `; Domain=${merged.domain}`;
  }
  if (merged.path) {
    assertSafeCookieToken(merged.path, 'path');
    str += `; Path=${merged.path}`;
  }
  if (merged.expires instanceof Date) {
    str += `; Expires=${merged.expires.toUTCString()}`;
  }
  if (merged.httpOnly) str += '; HttpOnly';
  if (merged.secure) str += '; Secure';
  if (merged.sameSite !== undefined && merged.sameSite !== false) {
    const sameSite =
      merged.sameSite === true
        ? 'Strict'
        : merged.sameSite === 'strict'
          ? 'Strict'
          : merged.sameSite === 'none'
            ? 'None'
            : 'Lax';
    str += `; SameSite=${sameSite}`;
  }
  if (merged.priority) {
    const p =
      merged.priority === 'high'
        ? 'High'
        : merged.priority === 'low'
          ? 'Low'
          : 'Medium';
    str += `; Priority=${p}`;
  }
  if (merged.partitioned) str += '; Partitioned';

  return str;
}

export function createCookieBag(
  cookieHeader: string | null,
  setCookies: Record<string, ZeeCookieEntry>
): Record<string, CookieHandle<string | undefined>> {
  const parsed = parseCookieHeader(cookieHeader);
  const handles: Record<string, CookieHandle<string | undefined>> = {};

  for (const name of Object.keys(parsed)) {
    handles[name] = makeCookieHandle(name, parsed[name], setCookies);
  }

  return new Proxy(handles, {
    get(target, prop) {
      if (typeof prop !== 'string') return Reflect.get(target, prop);
      if (prop in target) return target[prop];
      const handle = makeCookieHandle(prop, undefined, setCookies);
      target[prop] = handle;
      return handle;
    },
  });
}

function makeCookieHandle(
  name: string,
  initialValue: string | undefined,
  setCookies: Record<string, ZeeCookieEntry>
): CookieHandle<string | undefined> {
  let current = initialValue;
  return {
    get value() {
      return current;
    },
    set value(next: string | undefined) {
      current = next;
      const existing = setCookies[name];
      setCookies[name] = {
        ...existing,
        value: next,
      };
    },
    set(options) {
      if ('value' in options) {
        current = options.value;
      }
      setCookies[name] = {
        ...setCookies[name],
        ...options,
        value: 'value' in options ? options.value : current,
      };
    },
    remove(options) {
      current = undefined;
      setCookies[name] = {
        ...options,
        value: '',
        maxAge: 0,
        expires: new Date(0),
      };
    },
  };
}
