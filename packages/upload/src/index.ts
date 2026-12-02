import { Zee, type HookScope, type ParseHook } from '@zee-js/zee';
import { parseMultipartRequest } from './parser.ts';
import type { MultipartUploadOptions, MultipartUploadResult } from './types.ts';

export {
  UploadError,
  sanitizeFilename,
  extractMultipartBoundary,
  parseMultipartStream,
  parseMultipartRequest,
} from './parser.ts';

export type {
  UploadStorageMode,
  MultipartFilePart,
  UploadedFile,
  MultipartUploadResult,
  MultipartUploadOptions,
} from './types.ts';

function isMultipartContentType(contentType: string): boolean {
  if (!contentType) return false;
  const semi = contentType.indexOf(';');
  const mediaType = (semi === -1 ? contentType : contentType.slice(0, semi))
    .trim()
    .toLowerCase();
  return mediaType === 'multipart/form-data';
}

/**
 * Creates a standalone Zee `onParse` hook that streams `multipart/form-data`
 * requests without buffering non-multipart requests.
 */
export function createMultipartParser<TMeta = unknown>(
  options: MultipartUploadOptions<TMeta> = {}
): ParseHook {
  return (ctx, contentType) => {
    if (!isMultipartContentType(contentType)) {
      return undefined;
    }
    return parseMultipartRequest(ctx.request, options);
  };
}

/**
 * Streaming multipart/form-data upload plugin for Zee.
 *
 * Registers an `onParse` hook that parses multipart streams chunk-by-chunk
 * before Zee's default body parser buffers the request. Supports `'memory'`,
 * confined `'disk'` streaming, and custom `onFile(part)` stream consumers.
 */
export function multipartUpload<
  TMeta = unknown,
  const Scope extends HookScope = 'global'
>(options: MultipartUploadOptions<TMeta> & { scope?: Scope } = {}) {
  const scope = (options.scope ?? 'global') as Scope;
  const autoCleanup = options.autoCleanup ?? false;
  const parser = createMultipartParser(options);

  let app = new Zee({
    name: '@zee-js/upload',
    seed: options.seed ?? {
      storage: options.storage ?? (options.destDir ? 'disk' : 'memory'),
      destDir: options.destDir ?? null,
      maxFileSize: options.maxFileSize ?? null,
      maxTotalSize: options.maxTotalSize ?? null,
      maxFiles: options.maxFiles ?? null,
      maxFields: options.maxFields ?? null,
      maxFieldSize: options.maxFieldSize ?? null,
      maxHeaderSize: options.maxHeaderSize ?? null,
      allowedMimeTypes: options.allowedMimeTypes?.map(String) ?? null,
      allowedExtensions: options.allowedExtensions ?? null,
      autoCleanup,
      scope,
    },
  }).onParse(parser, { scope });

  if (autoCleanup) {
    app = app.onAfterResponse(
      async (ctx) => {
        const body = ctx.body as Partial<MultipartUploadResult> | undefined;
        if (body && typeof body.cleanup === 'function') {
          await body.cleanup().catch(() => {});
        }
      },
      { scope }
    );
  }

  return app;
}

/** Convenience alias for `multipartUpload` */
export const upload = multipartUpload;

export default multipartUpload;
