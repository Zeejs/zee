import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Zee, ZeeError } from '@zee-js/zee';

export const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

export function getMimeType(
  filePath: string,
  extraTypes?: Record<string, string>
): string {
  const ext = path.extname(filePath).toLowerCase();
  if (extraTypes && extraTypes[ext]) return extraTypes[ext]!;
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

export interface ServeFileOptions {
  mimeTypes?: Record<string, string>;
  cacheControl?: string;
  etag?: boolean;
  download?: boolean | string;
}

function buildFileStream(
  filePath: string,
  start?: number,
  end?: number
): ReadableStream<Uint8Array> {
  const nodeStream = fs.createReadStream(
    filePath,
    start !== undefined && end !== undefined ? { start, end } : undefined
  );
  return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
}

export async function serveFile(
  filePath: string,
  request?: Request,
  options: ServeFileOptions = {}
): Promise<Response> {
  if (filePath.indexOf('\0') !== -1) {
    throw new ZeeError('Invalid file path', {
      status: 400,
      code: 'INVALID_PATH',
      expose: true,
    });
  }

  const resolved = path.resolve(filePath);
  let stats: fs.Stats;
  try {
    stats = await fsp.stat(resolved);
  } catch {
    return new Response('Not Found', { status: 404 });
  }

  if (!stats.isFile()) {
    return new Response('Not Found', { status: 404 });
  }

  const contentType = getMimeType(resolved, options.mimeTypes);
  const etag = `W/"${stats.size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`;
  const lastModified = stats.mtime.toUTCString();

  const headers = new Headers({
    'content-type': contentType,
    'last-modified': lastModified,
    'accept-ranges': 'bytes',
  });
  if (options.etag !== false) {
    headers.set('etag', etag);
  }
  if (options.cacheControl) {
    headers.set('cache-control', options.cacheControl);
  }
  if (options.download) {
    const filename =
      typeof options.download === 'string'
        ? options.download
        : path.basename(resolved);
    const safeName = filename.replace(/[\r\n"\\]/g, '_');
    headers.set('content-disposition', `attachment; filename="${safeName}"`);
  }

  if (options.etag !== false && request) {
    const ifNoneMatch = request.headers.get('if-none-match');
    if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === '*')) {
      return new Response(null, { status: 304, headers });
    }
  }

  const totalSize = stats.size;
  const rangeHeader = request?.headers.get('range');
  if (rangeHeader && rangeHeader.startsWith('bytes=')) {
    const spec = rangeHeader.slice(6).split(',')[0]!.trim();
    const dash = spec.indexOf('-');
    if (dash !== -1) {
      const startStr = spec.slice(0, dash);
      const endStr = spec.slice(dash + 1);
      let start = startStr ? Number(startStr) : 0;
      let end = endStr ? Number(endStr) : totalSize - 1;
      if (!startStr && endStr) {
        const suffix = Number(endStr);
        start = Math.max(0, totalSize - suffix);
        end = totalSize - 1;
      }
      if (
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start >= 0 &&
        end >= start &&
        start < totalSize
      ) {
        end = Math.min(end, totalSize - 1);
        headers.set('content-range', `bytes ${start}-${end}/${totalSize}`);
        headers.set('content-length', String(end - start + 1));
        if (request?.method === 'HEAD') {
          return new Response(null, { status: 206, headers });
        }
        return new Response(buildFileStream(resolved, start, end), {
          status: 206,
          headers,
        });
      }
      headers.set('content-range', `bytes */${totalSize}`);
      return new Response('Range Not Satisfiable', { status: 416, headers });
    }
  }

  headers.set('content-length', String(totalSize));
  if (request?.method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  return new Response(buildFileStream(resolved), { status: 200, headers });
}

export interface StaticPluginOptions {
  assets?: string;
  prefix?: string;
  index?: string | false;
  dotFiles?: 'deny' | 'ignore' | 'allow';
  cacheControl?: string;
  etag?: boolean;
  mimeTypes?: Record<string, string>;
  spaFallback?: boolean;
  seed?: unknown;
}

function sanitizeRelativeSegments(rawRest: string): string[] | null {
  if (rawRest.indexOf('\0') !== -1 || rawRest.indexOf('\\') !== -1) {
    return null;
  }
  const parts = rawRest.split('/');
  const clean: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.length === 0) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (
      decoded.indexOf('\0') !== -1 ||
      decoded.indexOf('/') !== -1 ||
      decoded.indexOf('\\') !== -1 ||
      decoded === '.' ||
      decoded === '..'
    ) {
      return null;
    }
    clean.push(decoded);
  }
  return clean;
}

export function staticPlugin(options: StaticPluginOptions = {}) {
  const rootDir = path.resolve(options.assets ?? 'public');
  const rawPrefix = options.prefix ?? '/public';
  const cleanPrefix =
    rawPrefix === '/' ? '' : rawPrefix.endsWith('/') ? rawPrefix.slice(0, -1) : rawPrefix;
  const indexFile = options.index === undefined ? 'index.html' : options.index;
  const dotFiles = options.dotFiles ?? 'deny';
  const spaFallback = options.spaFallback ?? false;

  let realRootPromise: Promise<string> | null = null;
  const getRealRoot = () => {
    if (!realRootPromise) {
      realRootPromise = fsp.realpath(rootDir);
    }
    return realRootPromise;
  };

  const resolveConfinedFile = async (
    segments: string[]
  ): Promise<{ status: number; file?: string }> => {
    for (const seg of segments) {
      if (seg.startsWith('.')) {
        if (dotFiles === 'deny') return { status: 403 };
        if (dotFiles === 'ignore') return { status: 404 };
      }
    }

    const candidate = path.resolve(rootDir, ...segments);
    if (candidate !== rootDir && !candidate.startsWith(rootDir + path.sep)) {
      return { status: 403 };
    }

    let realRoot: string;
    try {
      realRoot = await getRealRoot();
    } catch {
      return { status: 404 };
    }

    const checkRealPath = async (target: string): Promise<string | null> => {
      try {
        const realTarget = await fsp.realpath(target);
        if (
          realTarget !== realRoot &&
          !realTarget.startsWith(realRoot + path.sep)
        ) {
          return 'FORBIDDEN';
        }
        return realTarget;
      } catch {
        return null;
      }
    };

    const realCandidate = await checkRealPath(candidate);
    if (realCandidate === 'FORBIDDEN') return { status: 403 };

    if (realCandidate) {
      try {
        const st = await fsp.stat(realCandidate);
        if (st.isFile()) {
          return { status: 200, file: realCandidate };
        }
        if (st.isDirectory() && indexFile) {
          const idxCandidate = path.resolve(candidate, indexFile);
          const realIdx = await checkRealPath(idxCandidate);
          if (realIdx === 'FORBIDDEN') return { status: 403 };
          if (realIdx) {
            const idxStat = await fsp.stat(realIdx);
            if (idxStat.isFile()) return { status: 200, file: realIdx };
          }
        }
      } catch {
        // Fall through
      }
    }

    if (spaFallback && indexFile) {
      const fallbackPath = path.resolve(rootDir, indexFile);
      const realFallback = await checkRealPath(fallbackPath);
      if (realFallback && realFallback !== 'FORBIDDEN') {
        return { status: 200, file: realFallback };
      }
    }

    return { status: 404 };
  };

  const handleStaticRequest = async (
    rawRest: string,
    request: Request
  ): Promise<Response> => {
    const segments = sanitizeRelativeSegments(rawRest);
    if (!segments) {
      return new Response('Forbidden', { status: 403 });
    }
    const resolved = await resolveConfinedFile(segments);
    if (resolved.status !== 200 || !resolved.file) {
      return new Response(resolved.status === 403 ? 'Forbidden' : 'Not Found', {
        status: resolved.status,
      });
    }
    return serveFile(resolved.file, request, {
      mimeTypes: options.mimeTypes,
      cacheControl: options.cacheControl,
      etag: options.etag,
    });
  };

  const plugin = new Zee({
    name: '@zee-js/static',
    seed: options.seed ?? { rootDir, cleanPrefix, indexFile, dotFiles },
  });

  plugin.get(cleanPrefix || '/', ({ request }) => handleStaticRequest('', request));
  plugin.get(`${cleanPrefix}/*path`, ({ params, request }) =>
    handleStaticRequest(params.path ?? '', request)
  );

  return plugin;
}
