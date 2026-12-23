/**
 * StreamHandler - writes records to a file or a writable stream
 * Laravel: Monolog\Handler\StreamHandler (used by the `single` driver and,
 * pointed at a stream, the `stderr` driver)
 *
 * One handler covers every "append formatted lines to a sink" destination:
 *
 * - `path` opens (lazily, once) an append-mode file descriptor and reuses it,
 *   so the many small appends a running server makes are cheap and, thanks to
 *   O_APPEND, land whole rather than interleaving under concurrent writers;
 * - `stream` writes straight to a Node `Writable` (process.stderr, or the
 *   in-memory stream a test passes) and never touches the filesystem.
 *
 * Logging must never bring the application down, so a failed write is captured
 * on `lastError` (and reported to an optional `onError`) instead of thrown:
 * the record is simply dropped when the sink is unwritable. `close()` releases
 * the descriptor, which is what lets the manager flush handles at shutdown and
 * lets tests reset file state between runs.
 */

import type { Writable } from 'node:stream';
import * as fs from 'node:fs';
import { dirname } from 'node:path';
import type { LogRecord } from '@/Log/Contracts/Logging';
import { AbstractHandler, type HandlerOptions } from '@/Log/Handlers/AbstractHandler';

export interface StreamHandlerOptions extends HandlerOptions {
  /** File path to append to (mutually exclusive with `stream`) */
  path?: string;
  /** Node Writable to write to instead of a file (stderr, test streams) */
  stream?: Writable;
  /** File mode applied on create, e.g. 0o640. Files only */
  permission?: number;
  /** Advisory locking; file appends are already atomic, this records intent */
  locking?: boolean;
  /** Re-apply `permission` to an already-existing file on every open */
  immutable?: boolean;
  /** Report a write failure here; the handler still never throws */
  onError?: (error: Error, record: LogRecord) => void;
}

export class StreamHandler extends AbstractHandler {
  protected path?: string;

  protected stream?: Writable;

  protected permission?: number;

  protected immutable: boolean;

  protected onError?: (error: Error, record: LogRecord) => void;

  /** Open descriptor for a file sink; null until the first write needs it */
  private fd: number | null = null;

  /** The most recent sink failure, kept for inspection instead of throwing */
  public lastError: Error | null = null;

  constructor(options: StreamHandlerOptions = {}) {
    super(options);

    if (!options.path && !options.stream) {
      throw new Error('StreamHandler requires either a `path` or a `stream`.');
    }

    this.path = options.path;
    this.stream = options.stream;
    this.permission = options.permission;
    this.immutable = options.immutable ?? false;
    this.onError = options.onError;
  }

  /**
   * Resolve the sink once per write. A stream is used directly; a path is
   * opened lazily and its descriptor cached (subclasses drive rotation by
   * resetting that cache - see {@link RotatingFileHandler}).
   */
  protected write(record: LogRecord): void {
    const chunk = this.formatter.format(record);

    try {
      if (this.stream) {
        this.stream.write(chunk);
        return;
      }

      this.writeToFile(chunk, record);
    } catch (error) {
      // Never crash the application over a log line: swallow and report.
      this.lastError = error as Error;
      this.onError?.(this.lastError, record);
    }
  }

  /**
   * Append to the file sink, opening it (and its directory) on first use.
   */
  protected writeToFile(chunk: string, record: LogRecord): void {
    const fd = this.openFile(record);

    fs.writeSync(fd, chunk);
  }

  /**
   * Open (and cache) the descriptor for the target path. `ensureDirectory`
   * creates the parent so a fresh storage/logs directory "just works", and
   * `permission` is applied on create; a non-immutable handler re-applies it
   * so a tightened config reaches already-existing files too.
   */
  protected openFile(record: LogRecord): number {
    if (this.fd !== null) {
      return this.fd;
    }

    const path = this.resolvePath(record);

    this.ensureDirectory(path);

    const existed = fs.existsSync(path);
    const fd = fs.openSync(path, 'a', this.permission);

    if (this.permission !== undefined && existed && !this.immutable) {
      try {
        fs.fchmodSync(fd, this.permission);
      } catch {
        // A chmod we are not allowed to perform is not worth crashing over.
      }
    }

    this.fd = fd;

    return fd;
  }

  /**
   * The path a record should land in. Plain streams ignore the record;
   * {@link RotatingFileHandler} overrides this to name files by their date.
   */
  protected resolvePath(_record: LogRecord): string {
    return this.path as string;
  }

  /**
   * Drop the cached descriptor so the next write reopens. Rotation and
   * {@link close} both funnel through here (DRY).
   */
  protected releaseHandle(): void {
    if (this.fd === null) {
      return;
    }

    try {
      fs.closeSync(this.fd);
    } catch {
      // Closing a bad descriptor must not surface as an application error.
    }

    this.fd = null;
  }

  private ensureDirectory(path: string): void {
    const dir = dirname(path);

    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    }
  }

  /**
   * The file path this handler appends to, when it writes to a file.
   */
  getPath(): string | undefined {
    return this.path;
  }

  close(): void {
    this.releaseHandle();
  }
}
