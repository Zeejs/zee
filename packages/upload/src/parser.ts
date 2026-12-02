import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ParseError, PayloadTooLargeError, ZeeError } from '@zee-js/zee';
import type {
  MultipartFilePart,
  MultipartUploadOptions,
  MultipartUploadResult,
  UploadedFile,
} from './types.ts';

const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MiB
const DEFAULT_MAX_TOTAL_SIZE = 50 * 1024 * 1024; // 50 MiB
const DEFAULT_MAX_FILES = 20;
const DEFAULT_MAX_FIELDS = 100;
const DEFAULT_MAX_FIELD_SIZE = 1024 * 1024; // 1 MiB
const DEFAULT_MAX_HEADER_SIZE = 8 * 1024; // 8 KiB
const MAX_HEADER_LINES = 64;
const MAX_PREAMBLE_SIZE = 8 * 1024;
const MAX_EPILOGUE_DRAIN_SIZE = 64 * 1024;

const HAS_BUFFER = typeof Buffer !== 'undefined';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const CRLF_CRLF = new Uint8Array([0x0d, 0x0a, 0x0d, 0x0a]);
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const SAFE_EXT_RE = /^\.[a-z0-9]{1,15}$/;

export class UploadError extends ZeeError {
  constructor(
    message: string,
    options: { status?: number; code?: string; expose?: boolean; cause?: unknown } = {}
  ) {
    super(message, {
      status: options.status ?? 400,
      code: options.code ?? 'UPLOAD_ERROR',
      expose: options.expose ?? true,
      cause: options.cause,
    });
  }
}

export function sanitizeFilename(rawName: string): string {
  const withoutControls = rawName.replace(CONTROL_CHARS_RE, '');
  if (withoutControls.length === 0) return '';
  // Normalize Windows and POSIX separators before taking basename
  const normalized = withoutControls.replace(/\\/g, '/');
  let base = path.posix.basename(normalized);
  if (!base || base === '.' || base === '..') {
    return 'file';
  }
  // Prevent hidden dotfile edge cases like "..."
  if (/^\.+$/.test(base)) {
    return 'file';
  }
  if (base.length > 255) {
    const ext = path.posix.extname(base);
    const keepExt = ext.length > 0 && ext.length <= 32 ? ext : '';
    base = base.slice(0, 255 - keepExt.length) + keepExt;
  }
  return base;
}

export function extractMultipartBoundary(contentType: string): string | null {
  if (!contentType) return null;
  const semi = contentType.indexOf(';');
  const mediaType = (semi === -1 ? contentType : contentType.slice(0, semi))
    .trim()
    .toLowerCase();
  if (mediaType !== 'multipart/form-data') return null;

  const rest = semi === -1 ? '' : contentType.slice(semi + 1);
  const match = /(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(rest);
  if (!match) return null;

  const boundary = (match[1] ?? match[2] ?? '').trim();
  if (boundary.length === 0 || boundary.length > 70) return null;
  if (CONTROL_CHARS_RE.test(boundary)) return null;
  return boundary;
}

function findSubarray(
  haystack: Uint8Array,
  needle: Uint8Array,
  start = 0
): number {
  const nLen = needle.byteLength;
  if (nLen === 0) return start;
  if (haystack.byteLength - start < nLen) return -1;

  if (HAS_BUFFER) {
    const buf = Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength);
    return buf.indexOf(needle, start);
  }

  const first = needle[0]!;
  const limit = haystack.byteLength - nLen;
  for (let i = start; i <= limit; i++) {
    if (haystack[i] !== first) continue;
    let matched = true;
    for (let j = 1; j < nLen; j++) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function findTailPrefixLength(buf: Uint8Array, needle: Uint8Array): number {
  const maxCheck = Math.min(buf.byteLength, needle.byteLength - 1);
  const first = needle[0]!;
  for (let len = maxCheck; len >= 1; len--) {
    const start = buf.byteLength - len;
    if (buf[start] !== first) continue;
    let matched = true;
    for (let j = 1; j < len; j++) {
      if (buf[start + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return len;
  }
  return 0;
}

function concatUint8(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

interface ParsedPartHeaders {
  fieldName: string;
  isFile: boolean;
  filename: string;
  mimeType: string;
  headers: Record<string, string>;
}

function decodeRfc5987Value(raw: string): string | null {
  const firstQuote = raw.indexOf("'");
  const secondQuote = firstQuote === -1 ? -1 : raw.indexOf("'", firstQuote + 1);
  const encoded = secondQuote !== -1 ? raw.slice(secondQuote + 1) : raw;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

function parsePartHeaders(rawBytes: Uint8Array): ParsedPartHeaders {
  const headerText = textDecoder.decode(rawBytes);
  const lines = headerText.split('\r\n');
  if (lines.length === 0 || lines.length > MAX_HEADER_LINES) {
    throw new ParseError('Invalid multipart part headers');
  }

  const headers: Record<string, string> = Object.create(null);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) {
      throw new ParseError('Malformed multipart part header line');
    }
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!DANGEROUS_KEYS.has(key)) {
      headers[key] = value;
    }
  }

  const disposition = headers['content-disposition'];
  if (!disposition) {
    throw new ParseError('Missing Content-Disposition header in multipart part');
  }

  const semi = disposition.indexOf(';');
  const dispType = (semi === -1 ? disposition : disposition.slice(0, semi))
    .trim()
    .toLowerCase();
  if (dispType !== 'form-data') {
    throw new ParseError(`Unsupported Content-Disposition type: ${dispType}`);
  }

  const nameMatch = /(?:^|;)\s*name=(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i.exec(
    disposition
  );
  if (!nameMatch) {
    throw new ParseError('Missing field name in Content-Disposition header');
  }
  const fieldName = (nameMatch[1] ?? nameMatch[2] ?? '').replace(/\\"/g, '"');
  if (!fieldName) {
    throw new ParseError('Empty field name in Content-Disposition header');
  }

  const filenameStarMatch = /(?:^|;)\s*filename\*\s*=\s*([^;\s]+)/i.exec(
    disposition
  );
  const filenameMatch = /(?:^|;)\s*filename=(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i.exec(
    disposition
  );

  const isFile = filenameStarMatch !== null || filenameMatch !== null;
  let rawFilename = '';
  if (filenameStarMatch?.[1]) {
    rawFilename =
      decodeRfc5987Value(filenameStarMatch[1].replace(/^"|"$/g, '')) ?? '';
  }
  if (!rawFilename && filenameMatch) {
    rawFilename = (filenameMatch[1] ?? filenameMatch[2] ?? '').replace(/\\"/g, '"');
  }

  const filename = isFile ? sanitizeFilename(rawFilename) : '';
  const mimeType =
    headers['content-type']?.split(';')[0]?.trim().toLowerCase() ||
    (isFile ? 'application/octet-stream' : 'text/plain');

  return {
    fieldName,
    isFile,
    filename,
    mimeType,
    headers,
  };
}

function isMimeAllowed(
  mimeType: string,
  allowed: Array<string | RegExp> | undefined
): boolean {
  if (!allowed || allowed.length === 0) return true;
  const normalized = mimeType.toLowerCase();
  for (let i = 0; i < allowed.length; i++) {
    const rule = allowed[i]!;
    if (typeof rule === 'string') {
      const target = rule.toLowerCase().trim();
      if (target === normalized) return true;
      if (target.endsWith('/*')) {
        const prefix = target.slice(0, -1);
        if (normalized.startsWith(prefix)) return true;
      }
    } else {
      rule.lastIndex = 0;
      if (rule.test(normalized)) return true;
    }
  }
  return false;
}

function isExtensionAllowed(
  filename: string,
  allowed: string[] | undefined
): boolean {
  if (!allowed || allowed.length === 0) return true;
  const ext = path.posix.extname(filename).toLowerCase();
  if (!ext) return false;
  for (let i = 0; i < allowed.length; i++) {
    const raw = allowed[i]!.toLowerCase().trim();
    const normalized = raw.startsWith('.') ? raw : `.${raw}`;
    if (ext === normalized) return true;
  }
  return false;
}

interface PartSink {
  write(chunk: Uint8Array): Promise<void> | void;
  finish(): Promise<void> | void;
  abort(): Promise<void> | void;
}

function createDiskUploadedFile(
  fieldName: string,
  filename: string,
  mimeType: string,
  size: number,
  headers: Record<string, string>,
  filePath: string
): UploadedFile {
  return {
    fieldName,
    filename,
    mimeType,
    size,
    headers,
    path: filePath,
    async bytes() {
      const buf = await fsp.readFile(filePath);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    },
    async arrayBuffer() {
      const buf = await fsp.readFile(filePath);
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    async text() {
      return fsp.readFile(filePath, 'utf8');
    },
    stream() {
      const nodeStream = fs.createReadStream(filePath);
      return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
    },
  };
}

function createMemoryUploadedFile(
  fieldName: string,
  filename: string,
  mimeType: string,
  headers: Record<string, string>,
  data: Uint8Array
): UploadedFile {
  return {
    fieldName,
    filename,
    mimeType,
    size: data.byteLength,
    headers,
    data,
    async bytes() {
      return data;
    },
    async arrayBuffer() {
      return data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength
      ) as ArrayBuffer;
    },
    async text() {
      return textDecoder.decode(data);
    },
    stream() {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          if (data.byteLength > 0) controller.enqueue(data);
          controller.close();
        },
      });
    },
  };
}

function createMetaUploadedFile<TMeta>(
  fieldName: string,
  filename: string,
  mimeType: string,
  size: number,
  headers: Record<string, string>,
  meta: TMeta
): UploadedFile<TMeta> {
  return {
    fieldName,
    filename,
    mimeType,
    size,
    headers,
    meta,
    async bytes() {
      throw new UploadError(
        'Cannot read buffered bytes from a file already consumed by custom `onFile` stream handler',
        { status: 500, code: 'STREAM_CONSUMED', expose: false }
      );
    },
    async arrayBuffer() {
      throw new UploadError(
        'Cannot read ArrayBuffer from a file already consumed by custom `onFile` stream handler',
        { status: 500, code: 'STREAM_CONSUMED', expose: false }
      );
    },
    async text() {
      throw new UploadError(
        'Cannot read text from a file already consumed by custom `onFile` stream handler',
        { status: 500, code: 'STREAM_CONSUMED', expose: false }
      );
    },
    stream() {
      throw new UploadError(
        'Cannot re-open stream from a file already consumed by custom `onFile` stream handler',
        { status: 500, code: 'STREAM_CONSUMED', expose: false }
      );
    },
  };
}

function appendRecordValue<T>(
  record: Record<string, T | T[]>,
  key: string,
  value: T
): void {
  if (DANGEROUS_KEYS.has(key)) return;
  const existing = record[key];
  if (existing === undefined) {
    record[key] = value;
  } else if (Array.isArray(existing)) {
    existing.push(value);
  } else {
    record[key] = [existing, value];
  }
}

export async function parseMultipartStream<TMeta = unknown>(
  stream: ReadableStream<Uint8Array> | null,
  contentType: string,
  options: MultipartUploadOptions<TMeta> = {}
): Promise<MultipartUploadResult<TMeta>> {
  const boundary = extractMultipartBoundary(contentType);
  if (!boundary) {
    throw new ParseError('Invalid or missing multipart/form-data boundary');
  }
  if (!stream) {
    throw new ParseError('Multipart request body is empty');
  }

  const maxFileSize = options.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;
  const maxTotalSize = options.maxTotalSize ?? DEFAULT_MAX_TOTAL_SIZE;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFields = options.maxFields ?? DEFAULT_MAX_FIELDS;
  const maxFieldSize = options.maxFieldSize ?? DEFAULT_MAX_FIELD_SIZE;
  const maxHeaderSize = options.maxHeaderSize ?? DEFAULT_MAX_HEADER_SIZE;

  const useCustomOnFile = typeof options.onFile === 'function';
  const useDisk =
    !useCustomOnFile &&
    (options.storage === 'disk' || options.destDir !== undefined);

  let realDestDir: string | undefined;
  const createdDiskPaths: string[] = [];

  const cleanupDiskFiles = async (): Promise<void> => {
    const paths = createdDiskPaths.splice(0, createdDiskPaths.length);
    await Promise.all(
      paths.map((p) => fsp.unlink(p).catch(() => {}))
    );
  };

  if (useDisk) {
    const configuredDir =
      options.destDir ?? path.join(os.tmpdir(), 'zee-uploads');
    const resolvedDir = path.resolve(configuredDir);
    await fsp.mkdir(resolvedDir, { recursive: true });
    realDestDir = await fsp.realpath(resolvedDir);
    const stat = await fsp.stat(realDestDir);
    if (!stat.isDirectory()) {
      throw new UploadError('Upload destination path is not a directory', {
        status: 500,
        code: 'INVALID_UPLOAD_DIR',
        expose: false,
      });
    }
  }

  const fields: Record<string, string | string[]> = Object.create(null);
  const files: Record<string, UploadedFile<TMeta> | UploadedFile<TMeta>[]> =
    Object.create(null);
  const fileList: UploadedFile<TMeta>[] = [];

  const firstBoundaryBytes = textEncoder.encode(`--${boundary}`);
  const bodyDelimBytes = textEncoder.encode(`\r\n--${boundary}`);

  type State = 'PREAMBLE' | 'AFTER_BOUNDARY' | 'HEADERS' | 'BODY' | 'DONE';
  const ps: { state: State; activeSink: PartSink | null } = {
    state: 'PREAMBLE',
    activeSink: null,
  };
  let tail: Uint8Array = new Uint8Array(0);
  let headerBuf: Uint8Array = new Uint8Array(0);
  let preambleBytes = 0;
  let epilogueBytes = 0;
  let totalBytes = 0;
  let fileCount = 0;
  let fieldCount = 0;

  const createPartSink = async (parsed: ParsedPartHeaders): Promise<PartSink> => {
    if (!parsed.isFile) {
      fieldCount++;
      if (fieldCount > maxFields) {
        throw new UploadError(
          `Multipart upload exceeds maximum of ${maxFields} fields`,
          { status: 413, code: 'TOO_MANY_FIELDS' }
        );
      }

      const fieldChunks: Uint8Array[] = [];
      let fieldBytes = 0;
      const ignoreField = DANGEROUS_KEYS.has(parsed.fieldName);

      return {
        write(chunk) {
          if (chunk.byteLength === 0) return;
          fieldBytes += chunk.byteLength;
          if (fieldBytes > maxFieldSize) {
            throw new PayloadTooLargeError(maxFieldSize);
          }
          if (!ignoreField) {
            fieldChunks.push(chunk.slice());
          }
        },
        finish() {
          if (ignoreField) return;
          let value = '';
          if (fieldChunks.length === 1) {
            value = textDecoder.decode(fieldChunks[0]!);
          } else if (fieldChunks.length > 1) {
            const merged = new Uint8Array(fieldBytes);
            let offset = 0;
            for (let i = 0; i < fieldChunks.length; i++) {
              const c = fieldChunks[i]!;
              merged.set(c, offset);
              offset += c.byteLength;
            }
            value = textDecoder.decode(merged);
          }
          appendRecordValue(fields, parsed.fieldName, value);
        },
        abort() {
          fieldChunks.length = 0;
        },
      };
    }

    fileCount++;
    if (fileCount > maxFiles) {
      throw new UploadError(
        `Multipart upload exceeds maximum of ${maxFiles} files`,
        { status: 413, code: 'TOO_MANY_FILES' }
      );
    }

    if (!isMimeAllowed(parsed.mimeType, options.allowedMimeTypes)) {
      throw new UploadError(
        `File MIME type "${parsed.mimeType}" is not allowed`,
        { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' }
      );
    }

    if (!isExtensionAllowed(parsed.filename, options.allowedExtensions)) {
      throw new UploadError(
        `File extension for "${parsed.filename || '(unnamed)'}" is not allowed`,
        { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' }
      );
    }

    const ignoreFile = DANGEROUS_KEYS.has(parsed.fieldName);

    if (useCustomOnFile) {
      let fileBytes = 0;
      let controllerRef!: ReadableStreamDefaultController<Uint8Array>;
      let streamClosed = false;
      let streamCanceled = false;
      let handlerSettled = false;
      let consumerError: unknown = undefined;
      let hasConsumerError = false;
      let pullWaiter: (() => void) | null = null;
      let finishedPromise!: Promise<TMeta>;

      const partStream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            controllerRef = controller;
          },
          pull() {
            if (pullWaiter) {
              const resolve = pullWaiter;
              pullWaiter = null;
              resolve();
            }
          },
          cancel() {
            streamCanceled = true;
            if (pullWaiter) {
              const resolve = pullWaiter;
              pullWaiter = null;
              resolve();
            }
          },
        },
        { highWaterMark: 4 }
      );

      const partMeta: MultipartFilePart = {
        fieldName: parsed.fieldName,
        filename: parsed.filename,
        mimeType: parsed.mimeType,
        headers: parsed.headers,
        stream: partStream,
      };

      finishedPromise = Promise.resolve()
        .then(() => options.onFile!(partMeta))
        .then(
          (val) => {
            handlerSettled = true;
            if (pullWaiter) {
              const resolve = pullWaiter;
              pullWaiter = null;
              resolve();
            }
            return val;
          },
          (err) => {
            handlerSettled = true;
            consumerError = err;
            hasConsumerError = true;
            if (pullWaiter) {
              const resolve = pullWaiter;
              pullWaiter = null;
              resolve();
            }
            throw err;
          }
        );

      return {
        async write(chunk) {
          if (chunk.byteLength === 0) return;
          fileBytes += chunk.byteLength;
          if (fileBytes > maxFileSize) {
            throw new PayloadTooLargeError(maxFileSize);
          }
          if (hasConsumerError) throw consumerError;
          if (streamCanceled || streamClosed || handlerSettled) return;

          if (
            controllerRef.desiredSize !== null &&
            controllerRef.desiredSize <= 0
          ) {
            await new Promise<void>((resolve) => {
              pullWaiter = resolve;
            });
            if (hasConsumerError) throw consumerError;
            if (streamCanceled || streamClosed || handlerSettled) return;
          }

          controllerRef.enqueue(chunk.slice());
        },
        async finish() {
          if (!streamClosed && !streamCanceled) {
            streamClosed = true;
            try {
              controllerRef.close();
            } catch {
              // ignore already closed stream
            }
          }
          const meta = await finishedPromise;
          if (!ignoreFile) {
            const uploaded = createMetaUploadedFile(
              parsed.fieldName,
              parsed.filename,
              parsed.mimeType,
              fileBytes,
              parsed.headers,
              meta
            );
            fileList.push(uploaded);
            appendRecordValue(files, parsed.fieldName, uploaded);
          }
        },
        async abort() {
          if (!streamClosed && !streamCanceled) {
            streamClosed = true;
            try {
              controllerRef.error(
                new ParseError('Multipart file stream aborted')
              );
            } catch {
              // ignore
            }
          }
          await finishedPromise.catch(() => {});
        },
      };
    }

    if (useDisk && realDestDir) {
      const rawExt = path.posix.extname(parsed.filename).toLowerCase();
      const safeExt = SAFE_EXT_RE.test(rawExt) ? rawExt : '';
      const storedName = `${crypto.randomUUID()}${safeExt}`;
      const confinedPrefix = realDestDir.endsWith(path.sep)
        ? realDestDir
        : realDestDir + path.sep;
      const targetPath = path.resolve(realDestDir, storedName);
      if (!targetPath.startsWith(confinedPrefix)) {
        throw new UploadError('Resolved upload path escaped destination directory', {
          status: 400,
          code: 'PATH_CONFINEMENT_ERROR',
        });
      }

      const writeStream = fs.createWriteStream(targetPath, {
        flags: 'wx',
        mode: 0o600,
      });
      createdDiskPaths.push(targetPath);

      let streamErr: Error | null = null;
      writeStream.on('error', (err) => {
        streamErr = err;
      });

      // Ensure file descriptor is created & open before writing chunks
      await new Promise<void>((resolve, reject) => {
        const onOpen = () => {
          writeStream.off('error', onErr);
          resolve();
        };
        const onErr = (err: Error) => {
          writeStream.off('open', onOpen);
          reject(err);
        };
        writeStream.once('open', onOpen);
        writeStream.once('error', onErr);
      });

      let fileBytes = 0;

      return {
        async write(chunk) {
          if (chunk.byteLength === 0) return;
          fileBytes += chunk.byteLength;
          if (fileBytes > maxFileSize) {
            throw new PayloadTooLargeError(maxFileSize);
          }
          if (streamErr) throw streamErr;

          const canContinue = writeStream.write(chunk);
          if (!canContinue) {
            await new Promise<void>((resolve, reject) => {
              const onDrain = () => {
                cleanup();
                resolve();
              };
              const onErr = (err: Error) => {
                cleanup();
                reject(err);
              };
              const cleanup = () => {
                writeStream.off('drain', onDrain);
                writeStream.off('error', onErr);
              };
              writeStream.once('drain', onDrain);
              writeStream.once('error', onErr);
            });
          }
        },
        async finish() {
          if (streamErr) throw streamErr;
          await new Promise<void>((resolve, reject) => {
            const onFinish = () => {
              cleanup();
              resolve();
            };
            const onErr = (err: Error) => {
              cleanup();
              reject(err);
            };
            const cleanup = () => {
              writeStream.off('finish', onFinish);
              writeStream.off('error', onErr);
            };
            writeStream.once('finish', onFinish);
            writeStream.once('error', onErr);
            writeStream.end();
          });

          if (ignoreFile) {
            await fsp.unlink(targetPath).catch(() => {});
            return;
          }

          const uploaded = createDiskUploadedFile(
            parsed.fieldName,
            parsed.filename,
            parsed.mimeType,
            fileBytes,
            parsed.headers,
            targetPath
          ) as UploadedFile<TMeta>;
          fileList.push(uploaded);
          appendRecordValue(files, parsed.fieldName, uploaded);
        },
        async abort() {
          writeStream.destroy();
        },
      };
    }

    // Default bounded in-memory storage
    const fileChunks: Uint8Array[] = [];
    let fileBytes = 0;

    return {
      write(chunk) {
        if (chunk.byteLength === 0) return;
        fileBytes += chunk.byteLength;
        if (fileBytes > maxFileSize) {
          throw new PayloadTooLargeError(maxFileSize);
        }
        if (!ignoreFile) {
          fileChunks.push(chunk.slice());
        }
      },
      finish() {
        if (ignoreFile) return;
        let data: Uint8Array;
        if (fileChunks.length === 0) {
          data = new Uint8Array(0);
        } else if (fileChunks.length === 1) {
          data = fileChunks[0]!;
        } else {
          data = new Uint8Array(fileBytes);
          let offset = 0;
          for (let i = 0; i < fileChunks.length; i++) {
            const c = fileChunks[i]!;
            data.set(c, offset);
            offset += c.byteLength;
          }
        }
        const uploaded = createMemoryUploadedFile(
          parsed.fieldName,
          parsed.filename,
          parsed.mimeType,
          parsed.headers,
          data
        ) as UploadedFile<TMeta>;
        fileList.push(uploaded);
        appendRecordValue(files, parsed.fieldName, uploaded);
      },
      abort() {
        fileChunks.length = 0;
      },
    };
  };

  const processBuffer = async (incoming: Uint8Array): Promise<void> => {
    let buf = tail.byteLength > 0 ? concatUint8(tail, incoming) : incoming;
    tail = new Uint8Array(0);
    let cursor = 0;

    while (cursor < buf.byteLength && ps.state !== 'DONE') {
      if (ps.state === 'PREAMBLE') {
        const idx = findSubarray(buf, firstBoundaryBytes, cursor);
        if (idx !== -1) {
          preambleBytes += idx - cursor;
          if (preambleBytes > MAX_PREAMBLE_SIZE) {
            throw new ParseError('Multipart preamble exceeds maximum size');
          }
          cursor = idx + firstBoundaryBytes.byteLength;
          ps.state = 'AFTER_BOUNDARY';
          continue;
        }
        const sliceView = cursor === 0 ? buf : buf.subarray(cursor);
        const keepLen = findTailPrefixLength(sliceView, firstBoundaryBytes);
        const discarded = sliceView.byteLength - keepLen;
        preambleBytes += discarded;
        if (preambleBytes > MAX_PREAMBLE_SIZE) {
          throw new ParseError('Multipart preamble exceeds maximum size');
        }
        if (keepLen > 0) {
          tail = sliceView.subarray(sliceView.byteLength - keepLen).slice();
        }
        return;
      }

      if (ps.state === 'AFTER_BOUNDARY') {
        const avail = buf.byteLength - cursor;
        if (avail < 2) {
          tail = buf.subarray(cursor).slice();
          return;
        }
        const b0 = buf[cursor]!;
        const b1 = buf[cursor + 1]!;
        if (b0 === 0x2d && b1 === 0x2d) {
          // '--' marks closing boundary
          cursor += 2;
          ps.state = 'DONE';
          break;
        }
        if (b0 === 0x0d && b1 === 0x0a) {
          cursor += 2;
          headerBuf = new Uint8Array(0);
          ps.state = 'HEADERS';
          continue;
        }
        throw new ParseError('Malformed multipart boundary delimiter');
      }

      if (ps.state === 'HEADERS') {
        const remaining = cursor === 0 ? buf : buf.subarray(cursor);
        const prevLen = headerBuf.byteLength;
        const combined = prevLen > 0 ? concatUint8(headerBuf, remaining) : remaining;
        // Scan from a few bytes before boundary in case CRLFCRLF straddled chunks
        const scanStart = Math.max(0, prevLen - 3);
        const hdrEnd = findSubarray(combined, CRLF_CRLF, scanStart);
        if (hdrEnd === -1) {
          if (combined.byteLength > maxHeaderSize) {
            throw new ParseError(
              `Multipart part headers exceed maximum size of ${maxHeaderSize} bytes`
            );
          }
          headerBuf = prevLen > 0 ? combined : remaining.slice();
          return;
        }
        if (hdrEnd > maxHeaderSize) {
          throw new ParseError(
            `Multipart part headers exceed maximum size of ${maxHeaderSize} bytes`
          );
        }
        const parsed = parsePartHeaders(combined.subarray(0, hdrEnd));
        ps.activeSink = await createPartSink(parsed);
        headerBuf = new Uint8Array(0);
        // Rebase buf/cursor cleanly onto bytes right after \r\n\r\n
        buf = combined;
        cursor = hdrEnd + 4;
        ps.state = 'BODY';
        continue;
      }

      if (ps.state === 'BODY') {
        const idx = findSubarray(buf, bodyDelimBytes, cursor);
        if (idx !== -1) {
          if (idx > cursor && ps.activeSink) {
            await ps.activeSink.write(buf.subarray(cursor, idx));
          }
          if (ps.activeSink) {
            const sink = ps.activeSink;
            ps.activeSink = null;
            await sink.finish();
          }
          cursor = idx + bodyDelimBytes.byteLength;
          ps.state = 'AFTER_BOUNDARY';
          continue;
        }
        const sliceView = cursor === 0 ? buf : buf.subarray(cursor);
        const keepLen = findTailPrefixLength(sliceView, bodyDelimBytes);
        const flushEnd = sliceView.byteLength - keepLen;
        if (flushEnd > 0 && ps.activeSink) {
          await ps.activeSink.write(sliceView.subarray(0, flushEnd));
        }
        if (keepLen > 0) {
          tail = sliceView.subarray(flushEnd).slice();
        }
        return;
      }
    }

    if (ps.state === 'DONE') {
      epilogueBytes += buf.byteLength - cursor;
      if (epilogueBytes > MAX_EPILOGUE_DRAIN_SIZE) {
        throw new ParseError('Multipart epilogue exceeds maximum size');
      }
    }
  };

  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxTotalSize) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError(maxTotalSize);
      }

      if (ps.state === 'DONE') {
        epilogueBytes += value.byteLength;
        if (epilogueBytes > MAX_EPILOGUE_DRAIN_SIZE) {
          await reader.cancel().catch(() => {});
          throw new ParseError('Multipart epilogue exceeds maximum size');
        }
        continue;
      }

      await processBuffer(value);
    }

    if (ps.state !== 'DONE') {
      throw new ParseError('Unexpected end of multipart/form-data stream');
    }

    return {
      fields,
      files,
      fileList,
      cleanup: cleanupDiskFiles,
    };
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (ps.activeSink) {
      const sinkToAbort = ps.activeSink;
      ps.activeSink = null;
      await Promise.resolve(sinkToAbort.abort()).catch(() => {});
    }
    await cleanupDiskFiles();
    throw err;
  } finally {
    reader.releaseLock();
  }
}

export async function parseMultipartRequest<TMeta = unknown>(
  request: Request,
  options: MultipartUploadOptions<TMeta> = {}
): Promise<MultipartUploadResult<TMeta>> {
  const maxTotalSize = options.maxTotalSize ?? DEFAULT_MAX_TOTAL_SIZE;
  const declaredLen = request.headers.get('content-length');
  if (declaredLen !== null) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxTotalSize) {
      throw new PayloadTooLargeError(maxTotalSize);
    }
  }
  const contentType = request.headers.get('content-type') ?? '';
  return parseMultipartStream(request.body, contentType, options);
}
