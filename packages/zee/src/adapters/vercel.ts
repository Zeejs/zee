import type { MaybePromise } from '../core/types.ts';
import type { AppOrFactory } from './cloudflare.ts';
import type { ZeeAppLike } from './types.ts';

export interface VercelGeoInfo {
  readonly country?: string;
  readonly region?: string;
  readonly city?: string;
  readonly latitude?: string;
  readonly longitude?: string;
}

export interface VercelFetchEventLike {
  waitUntil?(promise: Promise<unknown>): void;
}

export interface VercelEdgeEnv {
  readonly runtime: 'vercel-edge';
  readonly ip: string | null;
  readonly geo: VercelGeoInfo;
  waitUntil(promise: Promise<unknown>): void;
}

export interface VercelEdgeOptions {
  /** Optional custom `waitUntil` implementation */
  waitUntil?: (promise: Promise<unknown>) => void;
}

async function resolveReadyApp<App extends ZeeAppLike>(
  appOrFactory: AppOrFactory<App>
): Promise<App> {
  const app =
    typeof appOrFactory === 'function'
      ? await (appOrFactory as () => MaybePromise<App>)()
      : appOrFactory;
  if ('ready' in app && typeof (app as { ready?: () => Promise<unknown> }).ready === 'function') {
    await (app as { ready: () => Promise<unknown> }).ready();
  }
  return app;
}

function extractVercelGeo(headers: Headers): VercelGeoInfo {
  const decode = (v: string | null): string | undefined => {
    if (!v) return undefined;
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  };
  const geo: {
    country?: string;
    region?: string;
    city?: string;
    latitude?: string;
    longitude?: string;
  } = {};
  const country = headers.get('x-vercel-ip-country');
  const region = headers.get('x-vercel-ip-country-region');
  const city = decode(headers.get('x-vercel-ip-city'));
  const latitude = headers.get('x-vercel-ip-latitude');
  const longitude = headers.get('x-vercel-ip-longitude');
  if (country) geo.country = country;
  if (region) geo.region = region;
  if (city) geo.city = city;
  if (latitude) geo.latitude = latitude;
  if (longitude) geo.longitude = longitude;
  return geo;
}

function extractClientIp(headers: Headers): string | null {
  const realIp = headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  const xff = headers.get('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return null;
}

/**
 * Vercel Edge Functions (`export const runtime = 'edge'`) preset for Zee.
 *
 * Extracts Vercel geo/IP metadata and `waitUntil` onto `ctx.env` / `ctx.executionCtx`.
 */
export function vercelEdge<App extends ZeeAppLike = ZeeAppLike>(
  appOrFactory: AppOrFactory<App>,
  options: VercelEdgeOptions = {}
) {
  let cachedReady: Promise<App> | null = null;
  const getReadyApp = (): Promise<App> => {
    if (!cachedReady) {
      cachedReady = resolveReadyApp(appOrFactory);
    }
    return cachedReady;
  };

  return async function handleVercelEdge(
    request: Request,
    event?: VercelFetchEventLike
  ): Promise<Response> {
    const app = await getReadyApp();
    const waitUntilFn =
      event?.waitUntil?.bind(event) ??
      options.waitUntil ??
      (() => {});
    const env: VercelEdgeEnv = {
      runtime: 'vercel-edge',
      ip: extractClientIp(request.headers),
      geo: extractVercelGeo(request.headers),
      waitUntil: waitUntilFn,
    };
    return app.fetch(request, env, event);
  };
}

/** Alias for `vercelEdge` */
export const vercel = vercelEdge;
