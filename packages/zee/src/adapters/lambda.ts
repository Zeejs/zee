import type { MaybePromise } from '../core/types.ts';
import type { AppOrFactory } from './cloudflare.ts';
import type { ZeeAppLike } from './types.ts';

export interface AwsLambdaContextLike {
  readonly awsRequestId?: string;
  readonly functionName?: string;
  readonly invokedFunctionArn?: string;
  readonly getRemainingTimeInMillis?: () => number;
  callbackWaitsForEmptyEventLoop?: boolean;
}

export interface AwsLambdaEventLike {
  // API Gateway v2 / Lambda Function URL
  readonly version?: string;
  readonly rawPath?: string;
  readonly rawQueryString?: string;
  readonly cookies?: string[];
  readonly requestContext?: {
    readonly http?: {
      readonly method?: string;
      readonly path?: string;
      readonly sourceIp?: string;
      readonly protocol?: string;
    };
    readonly elb?: unknown;
    readonly domainName?: string;
  };
  // API Gateway v1 / ALB
  readonly httpMethod?: string;
  readonly path?: string;
  readonly headers?: Record<string, string | undefined>;
  readonly multiValueHeaders?: Record<string, string[] | undefined>;
  readonly queryStringParameters?: Record<string, string | undefined> | null;
  readonly multiValueQueryStringParameters?: Record<
    string,
    string[] | undefined
  > | null;
  readonly body?: string | null;
  readonly isBase64Encoded?: boolean;
}

export interface AwsLambdaResult {
  statusCode: number;
  headers?: Record<string, string>;
  multiValueHeaders?: Record<string, string[]>;
  cookies?: string[];
  body: string;
  isBase64Encoded: boolean;
}

export interface LambdaHandlerOptions {
  /** Force response mode ('auto' | 'v1' | 'v2' | 'alb', default: 'auto') */
  format?: 'auto' | 'v1' | 'v2' | 'alb';
  /** Base URL used when Host header is missing */
  defaultOrigin?: string;
  /** Additional MIME types treated as binary (base64 encoded in Lambda response) */
  binaryMimeTypes?: string[];
}

const DEFAULT_BINARY_MIME_RE =
  /^(image|audio|video|font)\/|application\/(octet-stream|pdf|zip|gzip|x-protobuf|msgpack)/i;

function decodeBase64ToUint8Array(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const binary = globalThis.atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeUint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return globalThis.btoa(binary);
}

export function detectLambdaEventFormat(
  event: AwsLambdaEventLike
): 'v2' | 'v1' | 'alb' {
  if (event.requestContext?.elb) return 'alb';
  if (event.version === '2.0' || event.requestContext?.http) return 'v2';
  return 'v1';
}

export function normalizeLambdaEventToRequest(
  event: AwsLambdaEventLike,
  defaultOrigin = 'https://lambda.local'
): Request {
  const method = (
    event.requestContext?.http?.method ??
    event.httpMethod ??
    'GET'
  ).toUpperCase();

  const headers = new Headers();
  if (event.headers) {
    for (const [k, v] of Object.entries(event.headers)) {
      if (v !== undefined) headers.set(k, v);
    }
  }
  if (event.multiValueHeaders) {
    for (const [k, list] of Object.entries(event.multiValueHeaders)) {
      if (!list || list.length === 0) continue;
      if (k.toLowerCase() === 'cookie') {
        headers.set('cookie', list.join('; '));
      } else {
        for (let i = 0; i < list.length; i++) {
          if (i === 0) headers.set(k, list[i]!);
          else headers.append(k, list[i]!);
        }
      }
    }
  }
  if (event.cookies && event.cookies.length > 0 && !headers.has('cookie')) {
    headers.set('cookie', event.cookies.join('; '));
  }

  const host =
    headers.get('x-forwarded-host') ??
    headers.get('host') ??
    event.requestContext?.domainName;
  const proto = headers.get('x-forwarded-proto') ?? 'https';
  const origin = host ? `${proto}://${host}` : defaultOrigin;

  const rawPath = event.rawPath ?? event.requestContext?.http?.path ?? event.path ?? '/';
  let query = '';
  if (typeof event.rawQueryString === 'string' && event.rawQueryString.length > 0) {
    query = event.rawQueryString;
  } else if (event.multiValueQueryStringParameters) {
    const sp = new URLSearchParams();
    for (const [k, vals] of Object.entries(event.multiValueQueryStringParameters)) {
      if (!vals) continue;
      for (let i = 0; i < vals.length; i++) sp.append(k, vals[i]!);
    }
    query = sp.toString();
  } else if (event.queryStringParameters) {
    const sp = new URLSearchParams();
    for (const [k, val] of Object.entries(event.queryStringParameters)) {
      if (val !== undefined) sp.set(k, val);
    }
    query = sp.toString();
  }

  const url = `${origin}${rawPath.startsWith('/') ? rawPath : `/${rawPath}`}${query ? `?${query}` : ''}`;

  let bodyInit: BodyInit | undefined;
  if (
    method !== 'GET' &&
    method !== 'HEAD' &&
    event.body !== null &&
    event.body !== undefined
  ) {
    if (event.isBase64Encoded) {
      const rawBytes = decodeBase64ToUint8Array(event.body);
      bodyInit = rawBytes as unknown as BodyInit;
    } else {
      bodyInit = event.body;
    }
  }

  return new Request(url, {
    method,
    headers,
    body: bodyInit,
  });
}

function isBinaryResponse(
  response: Response,
  extraBinaryTypes?: string[]
): boolean {
  const ce = response.headers.get('content-encoding')?.toLowerCase();
  if (ce && ce !== 'identity') return true;

  const ct = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (!ct) return false;
  if (DEFAULT_BINARY_MIME_RE.test(ct)) return true;
  if (extraBinaryTypes) {
    for (let i = 0; i < extraBinaryTypes.length; i++) {
      const pattern = extraBinaryTypes[i]!.toLowerCase();
      if (pattern.endsWith('/*')) {
        if (ct.startsWith(pattern.slice(0, -1))) return true;
      } else if (ct === pattern) {
        return true;
      }
    }
  }
  return false;
}

function getSetCookiesCompat(headers: Headers): string[] {
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === 'function') {
    return anyHeaders.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

export async function webResponseToLambdaResult(
  response: Response,
  format: 'v1' | 'v2' | 'alb',
  options: LambdaHandlerOptions = {}
): Promise<AwsLambdaResult> {
  const isBinary = isBinaryResponse(response, options.binaryMimeTypes);
  const body = isBinary
    ? encodeUint8ArrayToBase64(new Uint8Array(await response.arrayBuffer()))
    : await response.text();

  const cookies = getSetCookiesCompat(response.headers);

  if (format === 'v2') {
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() === 'set-cookie') return;
      headers[key] = value;
    });
    const out: AwsLambdaResult = {
      statusCode: response.status,
      headers,
      body,
      isBase64Encoded: isBinary,
    };
    if (cookies.length > 0) {
      out.cookies = cookies;
    }
    return out;
  }

  const singleHeaders: Record<string, string> = {};
  const multiHeaders: Record<string, string[]> = {};
  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === 'set-cookie') return;
    singleHeaders[key] = value;
    multiHeaders[key] = [value];
  });
  if (cookies.length > 0) {
    multiHeaders['set-cookie'] = cookies;
  }

  return {
    statusCode: response.status,
    headers: singleHeaders,
    multiValueHeaders: multiHeaders,
    body,
    isBase64Encoded: isBinary,
  };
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

/**
 * AWS Lambda handler preset supporting API Gateway HTTP API (v2),
 * REST API (v1), ALB, and Lambda Function URLs.
 */
export function lambdaHandler<App extends ZeeAppLike = ZeeAppLike>(
  appOrFactory: AppOrFactory<App>,
  options: LambdaHandlerOptions = {}
) {
  let cachedReady: Promise<App> | null = null;
  const getReadyApp = (): Promise<App> => {
    if (!cachedReady) {
      cachedReady = resolveReadyApp(appOrFactory);
    }
    return cachedReady;
  };

  return async function handler(
    event: AwsLambdaEventLike,
    context: AwsLambdaContextLike = {}
  ): Promise<AwsLambdaResult> {
    const app = await getReadyApp();
    const request = normalizeLambdaEventToRequest(
      event,
      options.defaultOrigin
    );
    const response = await app.fetch(request, event, context);
    const format =
      options.format && options.format !== 'auto'
        ? options.format
        : detectLambdaEventFormat(event);
    return webResponseToLambdaResult(response, format, options);
  };
}

/** Alias for `lambdaHandler` */
export const awsLambda = lambdaHandler;
