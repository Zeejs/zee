import { Zee, type HookScope, type ZeeContext } from '@zee-js/zee';

export type OriginMatcher =
  | boolean
  | string
  | RegExp
  | Array<string | RegExp>
  | ((origin: string, request: Request) => boolean | Promise<boolean>);

export interface CorsOptions {
  origin?: OriginMatcher;
  methods?: string | string[];
  allowedHeaders?: string | string[];
  exposedHeaders?: string | string[];
  credentials?: boolean;
  maxAge?: number;
  preflightStatus?: number;
  scope?: HookScope;
  seed?: unknown;
}

const CONTROL_CHAR_RE = /[\r\n\0]/;

function assertSafeHeaderValue(name: string, value: string): string {
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid control characters in CORS "${name}" value`);
  }
  return value;
}

function normalizeList(val: string | string[] | undefined): string | undefined {
  if (!val) return undefined;
  if (typeof val === 'string') return assertSafeHeaderValue('header', val);
  if (val.length === 0) return undefined;
  const joined = val.join(', ');
  return assertSafeHeaderValue('header', joined);
}

async function resolveAllowedOrigin(
  matcher: OriginMatcher,
  requestOrigin: string | null,
  request: Request
): Promise<string | null> {
  if (matcher === false) return null;
  if (matcher === true || matcher === '*') {
    return '*';
  }
  if (!requestOrigin || CONTROL_CHAR_RE.test(requestOrigin)) {
    return null;
  }
  if (typeof matcher === 'string') {
    return matcher === requestOrigin ? requestOrigin : null;
  }
  if (matcher instanceof RegExp) {
    matcher.lastIndex = 0;
    return matcher.test(requestOrigin) ? requestOrigin : null;
  }
  if (Array.isArray(matcher)) {
    for (let i = 0; i < matcher.length; i++) {
      const rule = matcher[i]!;
      if (typeof rule === 'string' && rule === requestOrigin) {
        return requestOrigin;
      }
      if (rule instanceof RegExp) {
        rule.lastIndex = 0;
        if (rule.test(requestOrigin)) return requestOrigin;
      }
    }
    return null;
  }
  if (typeof matcher === 'function') {
    const allowed = await matcher(requestOrigin, request);
    return allowed ? requestOrigin : null;
  }
  return null;
}

export function cors<const Scope extends HookScope = 'global'>(
  options: CorsOptions & { scope?: Scope } = {}
) {
  const credentials = options.credentials ?? false;
  const originMatcher: OriginMatcher = options.origin ?? (credentials ? false : '*');

  if (credentials && (originMatcher === '*' || originMatcher === true)) {
    throw new Error(
      "CORS configuration error: cannot combine credentials: true with wildcard origin '*' or true. Specify an explicit origin allowlist, RegExp, or predicate."
    );
  }

  const scope = (options.scope ?? 'global') as Scope;
  const allowMethods =
    normalizeList(options.methods) ?? 'GET, HEAD, PUT, PATCH, POST, DELETE';
  const allowHeaders = normalizeList(options.allowedHeaders);
  const exposeHeaders = normalizeList(options.exposedHeaders);
  const maxAge =
    options.maxAge !== undefined ? String(Math.max(0, Math.floor(options.maxAge))) : undefined;
  const preflightStatus = options.preflightStatus ?? 204;
  const dynamicOrigin = originMatcher !== '*' && originMatcher !== true && originMatcher !== false;

  const applyCorsToHeaders = (
    target: Record<string, string>,
    allowedOrigin: string | null,
    isPreflight: boolean,
    reqHeadersHeader?: string | null
  ) => {
    if (!allowedOrigin) return;
    target['access-control-allow-origin'] = allowedOrigin;
    if (dynamicOrigin) {
      const existingVary = target['vary'];
      target['vary'] = existingVary
        ? existingVary.toLowerCase().includes('origin')
          ? existingVary
          : `${existingVary}, Origin`
        : 'Origin';
    }
    if (credentials) {
      target['access-control-allow-credentials'] = 'true';
    }
    if (exposeHeaders && !isPreflight) {
      target['access-control-expose-headers'] = exposeHeaders;
    }
    if (isPreflight) {
      target['access-control-allow-methods'] = allowMethods;
      const resolvedAllowHeaders =
        allowHeaders ??
        (reqHeadersHeader && !CONTROL_CHAR_RE.test(reqHeadersHeader)
          ? reqHeadersHeader
          : undefined);
      if (resolvedAllowHeaders) {
        target['access-control-allow-headers'] = resolvedAllowHeaders;
      }
      if (maxAge !== undefined) {
        target['access-control-max-age'] = maxAge;
      }
    }
  };

  return new Zee({
    name: '@zee-js/cors',
    seed: options.seed ?? {
      origin: typeof originMatcher === 'function' ? 'fn' : String(originMatcher),
      credentials,
      methods: allowMethods,
      allowedHeaders: allowHeaders,
      exposedHeaders: exposeHeaders,
      maxAge,
      scope,
    },
  })
    .onRequest(
      async ({ request }) => {
        if (request.method !== 'OPTIONS') return undefined;
        const reqOrigin = request.headers.get('origin');
        const allowed = await resolveAllowedOrigin(originMatcher, reqOrigin, request);
        const headers = new Headers();
        if (allowed) {
          const temp: Record<string, string> = {};
          applyCorsToHeaders(
            temp,
            allowed,
            true,
            request.headers.get('access-control-request-headers')
          );
          for (const [k, v] of Object.entries(temp)) {
            headers.set(k, v);
          }
        }
        return new Response(null, { status: preflightStatus, headers });
      },
      { scope }
    )
    .onTransform(
      async (ctx: ZeeContext<any, any, any, any>) => {
        const reqOrigin = ctx.request.headers.get('origin');
        const allowed = await resolveAllowedOrigin(
          originMatcher,
          reqOrigin,
          ctx.request
        );
        if (allowed) {
          applyCorsToHeaders(ctx.set.headers, allowed, false);
        }
      },
      { scope }
    )
    .onMapResponse(
      async (ctx) => {
        if (ctx.set.headers['access-control-allow-origin']) return undefined;
        const reqOrigin = ctx.request.headers.get('origin');
        const allowed = await resolveAllowedOrigin(
          originMatcher,
          reqOrigin,
          ctx.request
        );
        if (allowed) {
          applyCorsToHeaders(ctx.set.headers, allowed, false);
        }
        return undefined;
      },
      { scope }
    );
}
