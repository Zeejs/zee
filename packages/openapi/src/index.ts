import { Zee, type AnySchema, type RouteMetadata } from '@zee-js/zee';

export interface OpenApiInfo {
  title?: string;
  version?: string;
  description?: string;
}

export interface OpenApiOptions {
  path?: string;
  docsPath?: string | false;
  info?: OpenApiInfo;
  servers?: Array<{ url: string; description?: string }>;
  securitySchemes?: Record<string, Record<string, unknown>>;
  tags?: Array<{ name: string; description?: string }>;
  seed?: unknown;
}

const HTTP_STATUS_TEXT: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  413: 'Payload Too Large',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
};

function sanitizeJsonSchema(
  input: unknown,
  resolveExternal = true
): Record<string, unknown> {
  if (!input || typeof input !== 'object') {
    return { type: 'object' };
  }
  const obj = input as Record<string, unknown>;

  // Handle Standard Schema V1 with Standard JSON Schema (e.g., Zod v4, Valibot adapters)
  const std = obj['~standard'] as
    | {
        vendor?: string;
        jsonSchema?: {
          input?: (opts: { target: string }) => Record<string, unknown>;
          output?: (opts: { target: string }) => Record<string, unknown>;
        };
      }
    | undefined;

  if (resolveExternal && std && std.vendor !== 'zee') {
    if (std.jsonSchema?.input) {
      try {
        return sanitizeJsonSchema(
          std.jsonSchema.input({ target: 'draft-2020-12' }),
          false
        );
      } catch {
        // Fallback below
      }
    }
    if (std.jsonSchema?.output) {
      try {
        return sanitizeJsonSchema(
          std.jsonSchema.output({ target: 'draft-2020-12' }),
          false
        );
      } catch {
        // Fallback below
      }
    }
    return { type: 'object' };
  }

  // Unwrap Zee optional wrapper
  if (obj['~zeeInner']) {
    return sanitizeJsonSchema(obj['~zeeInner'], resolveExternal);
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (
      key === '~standard' ||
      key === '~zeeOptional' ||
      key === '~zeeInner' ||
      key === 'static' ||
      key === '$schema'
    ) {
      continue;
    }
    if (key === '~zeeCoerce') {
      continue;
    }
    if (key === 'properties' && val && typeof val === 'object') {
      const cleanProps: Record<string, unknown> = {};
      for (const [pKey, pVal] of Object.entries(val as Record<string, unknown>)) {
        cleanProps[pKey] = sanitizeJsonSchema(pVal, resolveExternal);
      }
      out.properties = cleanProps;
    } else if (key === 'items' && val && typeof val === 'object') {
      out.items = sanitizeJsonSchema(val, resolveExternal);
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(val)) {
      out[key] = val.map((v) => sanitizeJsonSchema(v, resolveExternal));
    } else if (key === 'additionalProperties' && typeof val === 'object' && val !== null) {
      out.additionalProperties = sanitizeJsonSchema(val, resolveExternal);
    } else {
      out[key] = val;
    }
  }

  // Convert Zee numeric / boolean coercion markers cleanly
  if (obj['~zeeCoerce'] === 'number') {
    out.type = 'number';
  } else if (obj['~zeeCoerce'] === 'boolean') {
    out.type = 'boolean';
  }

  return out;
}

function isOptionalSchemaProp(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  return Boolean((raw as Record<string, unknown>)['~zeeOptional']);
}

function toOpenApiPath(zeePath: string): {
  openApiPath: string;
  extractedParams: Array<{ name: string; required: boolean }>;
} {
  const extractedParams: Array<{ name: string; required: boolean }> = [];
  if (zeePath === '/') return { openApiPath: '/', extractedParams };

  const segments = zeePath.slice(1).split('/');
  const mapped: string[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.startsWith(':')) {
      const isOpt = seg.endsWith('?');
      const name = isOpt ? seg.slice(1, -1) : seg.slice(1);
      extractedParams.push({ name, required: !isOpt });
      mapped.push(`{${name}}`);
    } else if (seg.startsWith('*')) {
      const name = seg.length > 1 ? seg.slice(1) : 'wildcard';
      extractedParams.push({ name, required: true });
      mapped.push(`{${name}}`);
    } else {
      mapped.push(seg);
    }
  }

  return {
    openApiPath: '/' + mapped.join('/'),
    extractedParams,
  };
}

function buildParameters(
  location: 'path' | 'query' | 'header' | 'cookie',
  rawSchema: unknown
): Array<Record<string, unknown>> {
  const clean = sanitizeJsonSchema(rawSchema);
  const props = (clean.properties as Record<string, unknown> | undefined) ?? {};
  const requiredList = Array.isArray(clean.required)
    ? new Set(clean.required as string[])
    : new Set<string>();
  const rawProps =
    ((rawSchema as Record<string, unknown>)?.properties as
      | Record<string, unknown>
      | undefined) ?? {};

  const params: Array<Record<string, unknown>> = [];
  for (const [name, propSchema] of Object.entries(props)) {
    const required =
      location === 'path'
        ? true
        : requiredList.has(name) && !isOptionalSchemaProp(rawProps[name]);
    params.push({
      name,
      in: location,
      required,
      schema: propSchema,
    });
  }
  return params;
}

function buildResponses(rawResponse: unknown): Record<string, unknown> {
  if (!rawResponse || typeof rawResponse !== 'object') {
    return {
      '200': { description: 'OK' },
    };
  }
  const obj = rawResponse as Record<string, unknown>;
  const isSingleSchema =
    '~standard' in obj ||
    'type' in obj ||
    'anyOf' in obj ||
    'oneOf' in obj ||
    'allOf' in obj ||
    'enum' in obj ||
    'const' in obj;

  if (isSingleSchema) {
    return {
      '200': {
        description: 'OK',
        content: {
          'application/json': {
            schema: sanitizeJsonSchema(obj),
          },
        },
      },
    };
  }

  const out: Record<string, unknown> = {};
  for (const [codeStr, schema] of Object.entries(obj)) {
    const code = Number(codeStr);
    const desc = HTTP_STATUS_TEXT[code] ?? 'Response';
    if (code === 204) {
      out[codeStr] = { description: desc };
    } else {
      out[codeStr] = {
        description: desc,
        content: {
          'application/json': {
            schema: sanitizeJsonSchema(schema),
          },
        },
      };
    }
  }
  return Object.keys(out).length > 0 ? out : { '200': { description: 'OK' } };
}

export interface OpenApiDocument {
  openapi: '3.1.0';
  info: { title: string; version: string; description?: string };
  servers?: Array<{ url: string; description?: string }>;
  tags?: Array<{ name: string; description?: string }>;
  paths: Record<string, Record<string, unknown>>;
  components: {
    schemas: Record<string, unknown>;
    securitySchemes?: Record<string, unknown>;
  };
}

export function generateOpenAPISpec(
  app: {
    readonly routes: RouteMetadata[];
    readonly modelDefinitions?: Readonly<Record<string, AnySchema>>;
  },
  options: OpenApiOptions = {}
): OpenApiDocument {
  const paths: Record<string, Record<string, unknown>> = {};
  const routes = app.routes;

  for (let i = 0; i < routes.length; i++) {
    const route = routes[i]!;
    if (route.detail?.hide === true) continue;
    if (route.method === 'HEAD') continue;

    const { openApiPath, extractedParams } = toOpenApiPath(route.path);
    const pathItem = (paths[openApiPath] ??= {});

    const methods =
      route.method === 'ALL'
        ? ['get', 'post', 'put', 'patch', 'delete']
        : [route.method.toLowerCase()];

    const parameters: Array<Record<string, unknown>> = [];
    if (route.schemas?.params) {
      parameters.push(...buildParameters('path', route.schemas.params));
    } else {
      for (const p of extractedParams) {
        parameters.push({
          name: p.name,
          in: 'path',
          required: p.required,
          schema: { type: 'string' },
        });
      }
    }
    if (route.schemas?.query) {
      parameters.push(...buildParameters('query', route.schemas.query));
    }
    if (route.schemas?.headers) {
      parameters.push(...buildParameters('header', route.schemas.headers));
    }
    if (route.schemas?.cookie) {
      parameters.push(...buildParameters('cookie', route.schemas.cookie));
    }

    const operation: Record<string, unknown> = {
      responses: buildResponses(route.schemas?.response),
    };
    if (route.detail?.summary) operation.summary = route.detail.summary;
    if (route.detail?.description) operation.description = route.detail.description;
    if (route.detail?.tags) operation.tags = route.detail.tags;
    if (route.detail?.operationId) operation.operationId = route.detail.operationId;
    if (route.detail?.deprecated) operation.deprecated = route.detail.deprecated;
    if (route.detail?.security) operation.security = route.detail.security;
    if (parameters.length > 0) operation.parameters = parameters;

    if (route.schemas?.body) {
      operation.requestBody = {
        required: true,
        content: {
          'application/json': {
            schema: sanitizeJsonSchema(route.schemas.body),
          },
        },
      };
    }

    for (const m of methods) {
      pathItem[m] = operation;
    }
  }

  const componentSchemas: Record<string, unknown> = {};
  const models = app.modelDefinitions ?? {};
  for (const [name, schema] of Object.entries(models)) {
    componentSchemas[name] = sanitizeJsonSchema(schema);
  }

  const doc: OpenApiDocument = {
    openapi: '3.1.0',
    info: {
      title: options.info?.title ?? 'Zee API',
      version: options.info?.version ?? '1.0.0',
      ...(options.info?.description ? { description: options.info.description } : {}),
    },
    ...(options.servers ? { servers: options.servers } : {}),
    ...(options.tags ? { tags: options.tags } : {}),
    paths,
    components: {
      schemas: componentSchemas,
      ...(options.securitySchemes ? { securitySchemes: options.securitySchemes } : {}),
    },
  };

  return doc;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderDocsHtml(title: string, specPath: string): string {
  const safeTitle = escapeHtml(title);
  const safeSpecUrl = JSON.stringify(specPath);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    body { font-family: ui-sans-serif, system-ui, sans-serif; margin: 2rem auto; max-width: 900px; padding: 0 1rem; color: #0f172a; background: #f8fafc; }
    h1 { font-size: 1.5rem; margin-bottom: 0.25rem; }
    .meta { color: #475569; margin-bottom: 1.5rem; }
    .route { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 0.85rem 1rem; margin-bottom: 0.75rem; display: flex; gap: 0.75rem; align-items: baseline; }
    .method { font-weight: 700; font-size: 0.75rem; padding: 0.2rem 0.5rem; border-radius: 4px; background: #e2e8f0; text-transform: uppercase; }
    .path { font-family: ui-monospace, monospace; font-weight: 600; }
    .summary { color: #475569; margin-left: auto; font-size: 0.875rem; }
  </style>
</head>
<body>
  <h1>${safeTitle}</h1>
  <p class="meta">OpenAPI Specification: <a id="spec-link" href="#">${escapeHtml(specPath)}</a></p>
  <div id="routes">Loading API specification...</div>
  <script>
    const specUrl = ${safeSpecUrl};
    document.getElementById('spec-link').href = specUrl;
    fetch(specUrl).then(r => r.json()).then(spec => {
      const container = document.getElementById('routes');
      container.textContent = '';
      for (const [p, item] of Object.entries(spec.paths || {})) {
        for (const [m, op] of Object.entries(item || {})) {
          const row = document.createElement('div');
          row.className = 'route';
          const badge = document.createElement('span');
          badge.className = 'method';
          badge.textContent = m;
          const pathEl = document.createElement('span');
          pathEl.className = 'path';
          pathEl.textContent = p;
          const sum = document.createElement('span');
          sum.className = 'summary';
          sum.textContent = op.summary || op.description || '';
          row.append(badge, pathEl, sum);
          container.appendChild(row);
        }
      }
    });
  </script>
</body>
</html>`;
}

export function openapi(options: OpenApiOptions = {}) {
  const specPath = options.path ?? '/openapi.json';
  const docsPath = options.docsPath === undefined ? '/docs' : options.docsPath;
  let hostApp: Zee<any, any, any, any, any> | null = null;

  const plugin: Zee<any, any, any, any, any> = new Zee({
    name: '@zee-js/openapi',
    seed: options.seed ?? { specPath, docsPath, title: options.info?.title },
  })
    .onMount((host) => {
      hostApp = host;
    })
    .get(
      specPath,
      () => {
        const target = hostApp ?? plugin;
        return generateOpenAPISpec(target, options);
      },
      { detail: { hide: true } }
    );

  if (docsPath !== false) {
    const html = renderDocsHtml(options.info?.title ?? 'Zee API Docs', specPath);
    plugin.get(
      docsPath,
      () =>
        new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      { detail: { hide: true } }
    );
  }

  return plugin;
}
