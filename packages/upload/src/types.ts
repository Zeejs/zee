import type { HookScope } from '@zee-js/zee';

export type UploadStorageMode = 'memory' | 'disk';

export interface MultipartFilePart {
  /** Form field name */
  readonly fieldName: string;
  /** Sanitized safe basename filename (or empty string if client omitted filename) */
  readonly filename: string;
  /** MIME type declared in the part Content-Type header */
  readonly mimeType: string;
  /** Lowercased part headers */
  readonly headers: Readonly<Record<string, string>>;
  /** Live chunk stream for this file part only */
  readonly stream: ReadableStream<Uint8Array>;
}

export interface UploadedFile<TMeta = unknown> {
  /** Form field name */
  readonly fieldName: string;
  /** Sanitized safe basename filename */
  readonly filename: string;
  /** MIME type declared in the part Content-Type header */
  readonly mimeType: string;
  /** Total byte count received for this file */
  readonly size: number;
  /** Lowercased part headers */
  readonly headers: Readonly<Record<string, string>>;
  /** Disk file path when `storage: 'disk'` or `destDir` is used */
  readonly path?: string;
  /** Buffered bytes when `storage: 'memory'` is active */
  readonly data?: Uint8Array;
  /** Return value from custom `onFile` handler, if provided */
  readonly meta?: TMeta;
  /** Reads the file payload into a fresh ArrayBuffer */
  arrayBuffer(): Promise<ArrayBuffer>;
  /** Reads the file payload as a Uint8Array */
  bytes(): Promise<Uint8Array>;
  /** Reads the file payload decoded as UTF-8 text */
  text(): Promise<string>;
  /** Opens a ReadableStream for the stored file */
  stream(): ReadableStream<Uint8Array>;
}

export interface MultipartUploadResult<TMeta = unknown> {
  /** Parsed text fields (repeated field names become string[]) */
  readonly fields: Record<string, string | string[]>;
  /** Parsed files keyed by field name (repeated field names become UploadedFile[]) */
  readonly files: Record<string, UploadedFile<TMeta> | UploadedFile<TMeta>[]>;
  /** Flat list of all uploaded files in arrival order */
  readonly fileList: UploadedFile<TMeta>[];
  /** Deletes any temporary files written to disk during this request */
  cleanup(): Promise<void>;
}

export interface MultipartUploadOptions<TMeta = unknown> {
  /**
   * Storage strategy when `onFile` is not provided:
   * - `'memory'` (default unless `destDir` is set): buffers each file up to `maxFileSize`
   * - `'disk'`: streams chunks directly to `destDir` (or OS temp dir) with symlink/path confinement
   */
  storage?: UploadStorageMode;
  /** Destination directory for `storage: 'disk'` (also implies `'disk'` when set without `onFile`) */
  destDir?: string;
  /** Custom streaming handler invoked as soon as a file part's headers arrive */
  onFile?: (part: MultipartFilePart) => TMeta | Promise<TMeta>;
  /** Maximum bytes per individual file (default: 10 MiB) */
  maxFileSize?: number;
  /** Maximum total multipart payload bytes across all fields and files (default: 50 MiB) */
  maxTotalSize?: number;
  /** Maximum number of file parts per request (default: 20) */
  maxFiles?: number;
  /** Maximum number of non-file text fields per request (default: 100) */
  maxFields?: number;
  /** Maximum bytes per non-file text field (default: 1 MiB) */
  maxFieldSize?: number;
  /** Maximum header bytes per multipart part (default: 8 KiB) */
  maxHeaderSize?: number;
  /** Optional allowlist of MIME types (supports `'image/*'` prefixes or RegExp) */
  allowedMimeTypes?: Array<string | RegExp>;
  /** Optional allowlist of file extensions (e.g. `['.png', '.jpg']` or `['png', 'jpg']`) */
  allowedExtensions?: string[];
  /** Automatically remove disk-stored temp files after response finishes (default: false) */
  autoCleanup?: boolean;
  /** Hook scope for `multipartUpload()` plugin (default: 'global') */
  scope?: HookScope;
  /** Optional deduplication seed for plugin registration */
  seed?: unknown;
}
