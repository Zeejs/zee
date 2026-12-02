import { createCookieBag } from './cookies.ts';
import { status } from './error.ts';
import {
  incomingToWebRequest,
  parseHeadersToRecord,
  parseQueryFromUrl,
  rawNodeHeadersToRecord,
  type NodeIncomingMessageLike,
} from './parse.ts';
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

export interface NodeDirectRequestOptions {
  readonly isTLS?: boolean;
  readonly trustProxy?: boolean;
  readonly requestMsgMap?: WeakMap<Request, unknown>;
}

export class ZeeRequestContext {
  readonly request: Request;
  readonly path: string;
  readonly route: string;
  readonly url: string;
  params: Record<string, string | undefined>;
  body: unknown;
  readonly store: Record<string, unknown>;
  readonly server: ZeeServer | null;
  declare readonly status: typeof status;
  declare readonly redirect: RedirectFn;

  private _args: readonly unknown[] | undefined;
  private _arg0: unknown;
  _set: SetContext | undefined;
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
    server: ZeeServer | null,
    args?: readonly unknown[],
    arg0?: unknown
  ) {
    this.request = request;
    this.path = path;
    this.route = route;
    this.url = request.url;
    this.params = params;
    this.body = undefined;
    this.store = store;
    this.server = server;
    this._args = args;
    this._arg0 = arg0;
    this._set =
      defaultHeaders !== undefined
        ? { status: 200, headers: { ...defaultHeaders }, cookie: {} }
        : undefined;
    this._qi = queryIndex;
    this._qc = undefined;
    this._hc = undefined;
    this._cc = undefined;
  }

  get args(): readonly unknown[] | undefined {
    let a = this._args;
    if (a === undefined && this._arg0 !== undefined) {
      a = [this._arg0];
      this._args = a;
    }
    return a;
  }

  get set(): SetContext {
    let s = this._set;
    if (s === undefined) {
      s = { status: 200, headers: {}, cookie: {} };
      this._set = s;
    }
    return s;
  }

  get env(): unknown {
    return this._arg0 !== undefined ? this._arg0 : this._args?.[0];
  }

  get executionCtx(): unknown {
    return this._args?.[1];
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

(ZeeRequestContext.prototype as any).status = status;
(ZeeRequestContext.prototype as any).redirect = redirect;

export class NodeZeeContext {
  readonly path: string;
  route: string;
  params: Record<string, string | undefined>;
  body: unknown;
  readonly store: Record<string, unknown>;
  readonly server: ZeeServer | null;
  declare readonly status: typeof status;
  declare readonly redirect: RedirectFn;
  readonly args: readonly unknown[] | undefined;

  _set: SetContext | undefined;
  readonly _rawReq: NodeIncomingMessageLike;
  readonly _rawUrl: string;
  private _qi: number;
  private _isTLS: boolean;
  private _trustProxy: boolean;
  private _requestMsgMap: WeakMap<Request, unknown> | undefined;
  private _uc: string | undefined;
  private _qc: Record<string, string | string[] | undefined> | undefined;
  private _hc: Record<string, string | undefined> | undefined;
  private _cc: Record<string, CookieHandle<string | undefined>> | undefined;
  _req: Request | undefined;
  _rawBodyBytes: Uint8Array | null;
  _streamTaken: boolean;

  constructor(
    rawReq: NodeIncomingMessageLike,
    rawUrl: string,
    path: string,
    route: string,
    queryIndex: number,
    params: Record<string, string | undefined>,
    store: Record<string, unknown>,
    defaultHeaders: Record<string, string> | undefined,
    server: ZeeServer | null,
    isTLS: boolean,
    trustProxy: boolean,
    requestMsgMap: WeakMap<Request, unknown> | undefined
  ) {
    this._rawReq = rawReq;
    this._rawUrl = rawUrl;
    this.path = path;
    this.route = route;
    this.params = params;
    this.body = undefined;
    this.store = store;
    this.server = server;
    this.args = undefined;
    this._set =
      defaultHeaders !== undefined
        ? { status: 200, headers: { ...defaultHeaders }, cookie: {} }
        : undefined;
    this._qi = queryIndex;
    this._isTLS = isTLS;
    this._trustProxy = trustProxy;
    this._requestMsgMap = requestMsgMap;
    this._uc = undefined;
    this._qc = undefined;
    this._hc = undefined;
    this._cc = undefined;
    this._req = undefined;
    this._rawBodyBytes = null;
    this._streamTaken = false;
  }

  get set(): SetContext {
    let s = this._set;
    if (s === undefined) {
      s = { status: 200, headers: {}, cookie: {} };
      this._set = s;
    }
    return s;
  }

  get env(): unknown {
    return undefined;
  }

  get executionCtx(): unknown {
    return undefined;
  }

  get url(): string {
    let cached = this._uc;
    if (cached === undefined) {
      let proto = this._isTLS ? 'https' : 'http';
      if (this._trustProxy) {
        const fwdProto = this._rawReq.headers['x-forwarded-proto'];
        if (typeof fwdProto === 'string' && fwdProto.length > 0) {
          proto = fwdProto.split(',')[0]!.trim();
        }
      }
      const hostHeader = this._rawReq.headers.host;
      const host =
        typeof hostHeader === 'string' && hostHeader.length > 0
          ? hostHeader
          : 'localhost';
      cached = `${proto}://${host}${this._rawUrl}`;
      this._uc = cached;
    }
    return cached;
  }

  get request(): Request {
    let cached = this._req;
    if (cached === undefined) {
      if (this._rawBodyBytes === null) {
        this._streamTaken = true;
      }
      cached = incomingToWebRequest(this._rawReq, this.url, this._rawBodyBytes);
      if (this._requestMsgMap !== undefined) {
        this._requestMsgMap.set(cached, this._rawReq);
      }
      this._req = cached;
    }
    return cached;
  }

  get query(): Record<string, string | string[] | undefined> {
    let cached = this._qc;
    if (cached === undefined) {
      cached = parseQueryFromUrl(this._rawUrl, this._qi);
      this._qc = cached;
    }
    return cached;
  }

  get headers(): Record<string, string | undefined> {
    let cached = this._hc;
    if (cached === undefined) {
      cached = rawNodeHeadersToRecord(this._rawReq.headers);
      this._hc = cached;
    }
    return cached;
  }

  get cookie(): Record<string, CookieHandle<string | undefined>> {
    let cached = this._cc;
    if (cached === undefined) {
      const rawCookie = this._rawReq.headers.cookie;
      const cookieHeader =
        typeof rawCookie === 'string'
          ? rawCookie
          : Array.isArray(rawCookie)
            ? rawCookie.join('; ')
            : null;
      cached = createCookieBag(cookieHeader, this.set.cookie);
      this._cc = cached;
    }
    return cached;
  }
}

(NodeZeeContext.prototype as any).status = status;
(NodeZeeContext.prototype as any).redirect = redirect;

export class BunZeeContextBase {
  declare readonly request: Request;
  declare readonly route: string;
  declare params: Record<string, string | undefined>;
  declare body: unknown;
  declare readonly store: Record<string, unknown>;
  declare readonly status: typeof status;
  declare readonly redirect: RedirectFn;

  _set: SetContext | undefined;

  get server(): ZeeServer | null {
    return (this as any)._getServer();
  }

  get args(): readonly unknown[] | undefined {
    const self = this as any;
    let a = self._args;
    if (a === undefined && self._arg0 !== undefined) {
      a = [self._arg0];
      self._args = a;
    }
    return a;
  }

  get env(): unknown {
    return (this as any)._arg0;
  }

  get executionCtx(): unknown {
    return undefined;
  }

  get set(): SetContext {
    let s = this._set;
    if (s === undefined) {
      s = { status: 200, headers: {}, cookie: {} };
      this._set = s;
    }
    return s;
  }

  get url(): string {
    const self = this as any;
    let u = self._uc;
    if (u === undefined) {
      u = this.request.url;
      self._uc = u;
    }
    return u;
  }

  get path(): string {
    const self = this as any;
    let p = self._pc;
    if (p === undefined) {
      const parts = extractUrlParts(this.url);
      p = parts.path;
      self._pc = p;
      self._qi = parts.queryIndex;
    }
    return p;
  }

  get query(): Record<string, string | string[] | undefined> {
    const self = this as any;
    let cached = self._qc;
    if (cached === undefined) {
      const u = this.url;
      if (self._qi === -2) {
        if (self._pc !== undefined) {
          self._qi = u.indexOf('?');
        } else {
          const parts = extractUrlParts(u);
          self._pc = parts.path;
          self._qi = parts.queryIndex;
        }
      }
      cached = parseQueryFromUrl(u, self._qi);
      self._qc = cached;
    }
    return cached;
  }

  get headers(): Record<string, string | undefined> {
    const self = this as any;
    let cached = self._hc;
    if (cached === undefined) {
      cached = parseHeadersToRecord(this.request.headers);
      self._hc = cached;
    }
    return cached;
  }

  get cookie(): Record<string, CookieHandle<string | undefined>> {
    const self = this as any;
    let cached = self._cc;
    if (cached === undefined) {
      cached = createCookieBag(this.request.headers.get('cookie'), this.set.cookie);
      self._cc = cached;
    }
    return cached;
  }
}

(BunZeeContextBase.prototype as any).status = status;
(BunZeeContextBase.prototype as any).redirect = redirect;

export class BunZeeContext extends BunZeeContextBase {
  override readonly request: Request;
  override readonly route: string;
  override params: Record<string, string | undefined>;
  override body: unknown;
  override readonly store: Record<string, unknown>;

  private _getServer: () => ZeeServer | null;
  private _arg0: unknown;
  private _args: readonly unknown[] | undefined;
  private _uc: string | undefined;
  private _pc: string | undefined;
  private _qi: number;
  private _qc: Record<string, string | string[] | undefined> | undefined;
  private _hc: Record<string, string | undefined> | undefined;
  private _cc: Record<string, CookieHandle<string | undefined>> | undefined;

  constructor(
    request: Request,
    route: string,
    staticPath: string | undefined,
    params: Record<string, string | undefined>,
    store: Record<string, unknown>,
    defaultHeaders: Record<string, string> | undefined,
    getServer: () => ZeeServer | null,
    arg0?: unknown
  ) {
    super();
    this.request = request;
    this.route = route;
    this.params = params;
    this.body = undefined;
    this.store = store;
    this._getServer = getServer;
    this._arg0 = arg0;
    this._args = undefined;
    this._set =
      defaultHeaders !== undefined
        ? { status: 200, headers: { ...defaultHeaders }, cookie: {} }
        : undefined;
    this._uc = undefined;
    this._pc = staticPath;
    this._qi = -2;
    this._qc = undefined;
    this._hc = undefined;
    this._cc = undefined;
  }
}

export function extractUrlParts(rawUrl: string): {
  path: string;
  queryIndex: number;
} {
  let slashStart: number;
  if (rawUrl.charCodeAt(0) === 47) {
    slashStart = 0;
  } else if (
    rawUrl.charCodeAt(0) === 104 &&
    rawUrl.charCodeAt(4) === 58 &&
    rawUrl.charCodeAt(5) === 47 &&
    rawUrl.charCodeAt(6) === 47
  ) {
    slashStart = rawUrl.indexOf('/', 7);
  } else if (
    rawUrl.charCodeAt(0) === 104 &&
    rawUrl.charCodeAt(5) === 58 &&
    rawUrl.charCodeAt(6) === 47 &&
    rawUrl.charCodeAt(7) === 47
  ) {
    slashStart = rawUrl.indexOf('/', 8);
  } else {
    const schemeEnd = rawUrl.indexOf('://');
    slashStart =
      schemeEnd !== -1
        ? rawUrl.indexOf('/', schemeEnd + 3)
        : rawUrl.indexOf('/');
  }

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
  server: ZeeServer | null,
  args?: readonly unknown[],
  arg0?: unknown
): ZeeContext<any, any, any, any> {
  const ctx = new ZeeRequestContext(
    request,
    path,
    route,
    queryIndex,
    params,
    store,
    defaultHeaders,
    server,
    args,
    arg0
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

export function createBunContextFast(
  request: Request,
  route: string,
  staticPath: string | undefined,
  params: Record<string, string | undefined>,
  store: Record<string, unknown>,
  decorators: Record<string, unknown>,
  decoratorKeys: string[] | undefined,
  defaultHeaders: Record<string, string> | undefined,
  getServer: () => ZeeServer | null,
  arg0?: unknown
): ZeeContext<any, any, any, any> {
  const ctx = new BunZeeContext(
    request,
    route,
    staticPath,
    params,
    store,
    defaultHeaders,
    getServer,
    arg0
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

export function createBunRouteContextCtor(
  route: string,
  staticPath: string | undefined,
  store: Record<string, unknown>,
  decorators: Record<string, unknown>,
  decoratorKeys: string[],
  defaultHeaders: Record<string, string> | undefined,
  getServer: () => ZeeServer | null
): new (
  request: Request,
  body: unknown,
  params: Record<string, string | undefined>,
  arg0?: unknown
) => BunZeeContextBase {
  const hasDefaultHeaders =
    defaultHeaders !== undefined && Object.keys(defaultHeaders).length > 0;

  class RouteBunContext extends BunZeeContextBase {
    override readonly request: Request;
    override params: Record<string, string | undefined>;
    override body: unknown;
    private _arg0: unknown;

    constructor(
      request: Request,
      body: unknown,
      params: Record<string, string | undefined>,
      arg0?: unknown
    ) {
      super();
      this.request = request;
      this.params = params;
      this.body = body;
      this._arg0 = arg0;
      this._set = hasDefaultHeaders
        ? { status: 200, headers: { ...defaultHeaders }, cookie: {} }
        : undefined;
    }
  }

  const proto = RouteBunContext.prototype as unknown as Record<string, unknown>;
  proto.route = route;
  proto.store = store;
  proto._getServer = getServer;
  proto._pc = staticPath;
  proto._qi = -2;

  for (let i = 0; i < decoratorKeys.length; i++) {
    const key = decoratorKeys[i]!;
    proto[key] = decorators[key];
  }

  return RouteBunContext;
}

export function createNodeContextFast(
  rawReq: NodeIncomingMessageLike,
  rawUrl: string,
  path: string,
  route: string,
  queryIndex: number,
  params: Record<string, string | undefined>,
  store: Record<string, unknown>,
  decorators: Record<string, unknown>,
  decoratorKeys: string[] | undefined,
  defaultHeaders: Record<string, string> | undefined,
  server: ZeeServer | null,
  isTLS: boolean,
  trustProxy: boolean,
  requestMsgMap: WeakMap<Request, unknown> | undefined
): ZeeContext<any, any, any, any> {
  const ctx = new NodeZeeContext(
    rawReq,
    rawUrl,
    path,
    route,
    queryIndex,
    params,
    store,
    defaultHeaders,
    server,
    isTLS,
    trustProxy,
    requestMsgMap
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
  args?: readonly unknown[];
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
    options.server ?? null,
    options.args
  );
}
