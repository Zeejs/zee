import { createCookieBag } from './cookies.ts';
import { status } from './error.ts';
import { parseHeadersToRecord, parseQueryFromUrl } from './parse.ts';
import type { ZeeServer } from '../adapters/types.ts';
import type {
  CookieHandle,
  RedirectFn,
  SetContext,
  ZeeContext,
} from './types.ts';

const CONTROL_CHAR_RE = /[\r\n\0]/;

export const redirect: RedirectFn = (url, code = 302) => {
  if (CONTROL_CHAR_RE.test(url)) {
    throw new Error('Invalid characters in redirect location');
  }
  return new Response(null, {
    status: code,
    headers: { location: url },
  });
};

export class ZeeRequestContext {
  readonly request: Request;
  readonly path: string;
  readonly route: string;
  readonly url: string;
  params: Record<string, string | undefined>;
  body: unknown;
  readonly store: Record<string, unknown>;
  readonly server: ZeeServer | null;
  readonly status: typeof status;
  readonly redirect: RedirectFn;
  readonly set: SetContext;

  private _qi: number;
  private _qc: Record<string, string | string[] | undefined> | undefined;
  private _hc: Record<string, string | undefined> | undefined;
  private _cc: Record<string, CookieHandle<string | undefined>> | undefined;

  constructor(
    request: Request,
    path: string,
    route: string,
    queryIndex: number,
    params: Record<string, string | undefined>,
    store: Record<string, unknown>,
    defaultHeaders: Record<string, string> | undefined,
    server: ZeeServer | null
  ) {
    this.request = request;
    this.path = path;
    this.route = route;
    this.url = request.url;
    this.params = params;
    this.body = undefined;
    this.store = store;
    this.server = server;
    this.status = status;
    this.redirect = redirect;
    this.set = {
      status: 200,
      headers: defaultHeaders ? { ...defaultHeaders } : {},
      cookie: {},
    };
    this._qi = queryIndex;
    this._qc = undefined;
    this._hc = undefined;
    this._cc = undefined;
  }

  get query(): Record<string, string | string[] | undefined> {
    let cached = this._qc;
    if (cached === undefined) {
      cached = parseQueryFromUrl(this.url, this._qi);
      this._qc = cached;
    }
    return cached;
  }

  get headers(): Record<string, string | undefined> {
    let cached = this._hc;
    if (cached === undefined) {
      cached = parseHeadersToRecord(this.request.headers);
      this._hc = cached;
    }
    return cached;
  }

  get cookie(): Record<string, CookieHandle<string | undefined>> {
    let cached = this._cc;
    if (cached === undefined) {
      cached = createCookieBag(this.request.headers.get('cookie'), this.set.cookie);
      this._cc = cached;
    }
    return cached;
  }
}

export function extractUrlParts(rawUrl: string): {
  path: string;
  queryIndex: number;
} {
  const schemeEnd = rawUrl.indexOf('://');
  const slashStart =
    schemeEnd !== -1
      ? rawUrl.indexOf('/', schemeEnd + 3)
      : rawUrl.indexOf('/');
  const queryIndex = rawUrl.indexOf('?', slashStart === -1 ? 0 : slashStart);

  if (slashStart === -1) {
    return { path: '/', queryIndex };
  }

  const path =
    queryIndex === -1
      ? rawUrl.slice(slashStart)
      : rawUrl.slice(slashStart, queryIndex);

  return {
    path: path.length === 0 ? '/' : path,
    queryIndex,
  };
}

export function createContextFast(
  request: Request,
  path: string,
  route: string,
  queryIndex: number,
  params: Record<string, string | undefined>,
  store: Record<string, unknown>,
  decorators: Record<string, unknown>,
  decoratorKeys: string[] | undefined,
  defaultHeaders: Record<string, string> | undefined,
  server: ZeeServer | null
): ZeeContext<any, any, any, any> {
  const ctx = new ZeeRequestContext(
    request,
    path,
    route,
    queryIndex,
    params,
    store,
    defaultHeaders,
    server
  );

  if (decoratorKeys !== undefined && decoratorKeys.length > 0) {
    const record = ctx as unknown as Record<string, unknown>;
    for (let i = 0; i < decoratorKeys.length; i++) {
      const key = decoratorKeys[i]!;
      record[key] = decorators[key];
    }
  } else if (decoratorKeys === undefined) {
    const keys = Object.keys(decorators);
    if (keys.length > 0) {
      const record = ctx as unknown as Record<string, unknown>;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        record[key] = decorators[key];
      }
    }
  }

  return ctx as unknown as ZeeContext<any, any, any, any>;
}

export function createRequestContext(options: {
  request: Request;
  path: string;
  route: string;
  queryIndex: number;
  params: Record<string, string | undefined>;
  store: Record<string, unknown>;
  decorators: Record<string, unknown>;
  defaultHeaders?: Record<string, string>;
  server?: ZeeServer | null;
}): ZeeContext<any, any, any, any> {
  return createContextFast(
    options.request,
    options.path,
    options.route,
    options.queryIndex,
    options.params,
    options.store,
    options.decorators,
    undefined,
    options.defaultHeaders,
    options.server ?? null
  );
}
