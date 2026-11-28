export const StatusMap = {
  Continue: 100,
  'Switching Protocols': 101,
  OK: 200,
  Created: 201,
  Accepted: 202,
  'No Content': 204,
  'Moved Permanently': 301,
  Found: 302,
  'See Other': 303,
  'Not Modified': 304,
  'Temporary Redirect': 307,
  'Permanent Redirect': 308,
  'Bad Request': 400,
  Unauthorized: 401,
  Forbidden: 403,
  'Not Found': 404,
  'Method Not Allowed': 405,
  Conflict: 409,
  'Payload Too Large': 413,
  'Unsupported Media Type': 415,
  'Unprocessable Content': 422,
  'Too Many Requests': 429,
  'Internal Server Error': 500,
  'Bad Gateway': 502,
  'Service Unavailable': 503,
} as const;

export interface ValidationIssue {
  path: string;
  message: string;
}

export class ZeeError extends Error {
  readonly status: number;
  readonly code: string;
  readonly expose: boolean;

  constructor(
    message: string,
    options: { status?: number; code?: string; expose?: boolean; cause?: unknown } = {}
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.status = options.status ?? 500;
    this.code = options.code ?? 'INTERNAL_SERVER_ERROR';
    this.expose = options.expose ?? this.status < 500;
  }
}

export class NotFoundError extends ZeeError {
  constructor(message = 'Not Found') {
    super(message, { status: 404, code: 'NOT_FOUND', expose: true });
  }
}

export class ParseError extends ZeeError {
  constructor(message = 'Invalid Request Body', cause?: unknown) {
    super(message, { status: 400, code: 'PARSE_ERROR', expose: true, cause });
  }
}

export class PayloadTooLargeError extends ZeeError {
  constructor(maxBytes: number) {
    super(`Request body exceeds maximum size of ${maxBytes} bytes`, {
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      expose: true,
    });
  }
}

export class ValidationError extends ZeeError {
  readonly target: 'body' | 'query' | 'params' | 'headers' | 'cookie' | 'response';
  readonly issues: ValidationIssue[];

  constructor(
    target: 'body' | 'query' | 'params' | 'headers' | 'cookie' | 'response',
    issues: ValidationIssue[],
    message?: string
  ) {
    super(message ?? `Validation failed on ${target}`, {
      status: target === 'response' ? 500 : 422,
      code: 'VALIDATION_ERROR',
      expose: target !== 'response',
    });
    this.target = target;
    this.issues = issues;
  }
}

export class InternalServerError extends ZeeError {
  constructor(message = 'Internal Server Error', cause?: unknown) {
    super(message, {
      status: 500,
      code: 'INTERNAL_SERVER_ERROR',
      expose: false,
      cause,
    });
  }
}

export class RouteConflictError extends ZeeError {
  constructor(message: string) {
    super(message, {
      status: 500,
      code: 'ROUTE_CONFLICT',
      expose: false,
    });
  }
}

export class ZeeStatusResponse<const Code extends number = number, T = unknown> {
  readonly code: Code;
  readonly response: T;

  constructor(code: Code, response: T) {
    this.code = code;
    this.response = response;
  }
}

export function status<const Code extends number, T>(
  code: Code,
  response: T
): ZeeStatusResponse<Code, T> {
  return new ZeeStatusResponse(code, response);
}

export function getErrorCode(
  error: unknown,
  customErrors?: Map<Function, string>
): string {
  if (error instanceof ZeeError) return error.code;
  if (customErrors && error && typeof error === 'object') {
    const ctor = (error as object).constructor;
    const mapped = customErrors.get(ctor);
    if (mapped) return mapped;
  }
  return 'UNKNOWN';
}

export function formatDefaultErrorResponse(
  error: unknown,
  isProduction: boolean
): { status: number; body: Record<string, unknown> } {
  if (error instanceof ValidationError) {
    return {
      status: error.status,
      body: isProduction && !error.expose
        ? { error: 'Internal Server Error', code: 'INTERNAL_SERVER_ERROR' }
        : {
            error: error.message,
            code: error.code,
            target: error.target,
            issues: error.issues,
          },
    };
  }

  if (error instanceof ZeeError) {
    return {
      status: error.status,
      body:
        isProduction && !error.expose
          ? { error: 'Internal Server Error', code: error.code }
          : { error: error.message, code: error.code },
    };
  }

  const maybeStatus =
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    typeof (error as { status: unknown }).status === 'number'
      ? (error as { status: number }).status
      : 500;

  if (isProduction) {
    return {
      status: maybeStatus >= 400 && maybeStatus < 600 ? maybeStatus : 500,
      body: {
        error: maybeStatus < 500 ? 'Request Error' : 'Internal Server Error',
        code: 'INTERNAL_SERVER_ERROR',
      },
    };
  }

  const message =
    error instanceof Error ? error.message : 'Internal Server Error';
  return {
    status: maybeStatus >= 400 && maybeStatus < 600 ? maybeStatus : 500,
    body: {
      error: message,
      code: 'INTERNAL_SERVER_ERROR',
    },
  };
}
