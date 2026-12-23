/**
 * RotatingFileHandler - the `daily` driver
 * Laravel: Monolog\Handler\RotatingFileHandler
 *
 * Extends the stream handler with a per-record path: files are named
 * `<basename>-YYYY-MM-DD.<extension>` from the record's own date, so a
 * record written just after midnight lands in a new file while the cached
 * descriptor is reopened on the date boundary (rotation) - the reopen is the
 * only special case, and it reuses StreamHandler's open/close plumbing (DRY).
 *
 * `days` is a retention window: after a rotation the directory is swept for
 * sibling dated files older than the cutoff and they are unlinked. A `days`
 * value of 0 keeps history forever, matching Laravel's `days => 0`.
 */

import * as fs from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { LogRecord } from '@/Log/Contracts/Logging';
import { StreamHandler, type StreamHandlerOptions } from '@/Log/Handlers/StreamHandler';

export interface RotatingFileHandlerOptions extends StreamHandlerOptions {
  /** How many dated files to keep; 0 disables pruning */
  days?: number;
}

export class RotatingFileHandler extends StreamHandler {
  protected days: number;

  /** The un-dated base path from config; dated targets derive from this */
  private readonly base: string;

  /** The dated path the cached descriptor currently points at */
  private activePath?: string;

  constructor(options: RotatingFileHandlerOptions = {}) {
    // A daily driver must name a base path; the date suffix is derived here.
    if (!options.path) {
      throw new Error('The daily log driver requires a `path` to rotate around.');
    }

    super(options);

    this.base = options.path;
    this.days = options.days ?? 7;
  }

  /**
   * Route a record to its dated file, reopening the descriptor when the date
   * changes. The rotation boundary is the moment the dated target stops
   * matching the one the cached descriptor was opened for.
   */
  protected writeToFile(chunk: string, record: LogRecord): void {
    const target = this.resolvePath(record);

    if (target !== this.activePath) {
      this.releaseHandle();
      this.activePath = target;

      // Keep the on-disk history bounded to `days` at each rotation.
      this.pruneOldFiles(record);
    }

    // The parent opens lazily from `this.path`; point it at the dated target
    // for this open so its ensure-directory + permission logic stays shared.
    this.path = target;

    try {
      const fd = this.openFile(record);

      fs.writeSync(fd, chunk);
    } finally {
      this.path = this.base;
    }
  }

  /**
   * `laravel.log` + a 2026-12-23 record becomes `laravel-2026-12-23.log`.
   */
  protected resolvePath(record: LogRecord): string {
    const dir = dirname(this.base);
    const ext = extname(this.base);
    const stem = basename(this.base, ext);

    return join(dir, `${stem}-${this.formatDate(record.time)}${ext}`);
  }

  /**
   * ISO date (YYYY-MM-DD) so files sort chronologically by name, matching the
   * daily naming Laravel writes.
   */
  protected formatDate(time: Date): string {
    return time.toISOString().slice(0, 10);
  }

  /**
   * The directory is swept for `<stem>-YYYY-MM-DD<ext>` siblings older than
   * the retention cutoff and they are removed. Best-effort: an unlink that
   * fails is simply skipped rather than aborting the write.
   */
  private pruneOldFiles(record: LogRecord): void {
    if (this.days <= 0) {
      return;
    }

    const dir = dirname(this.base);
    const ext = extname(this.base);
    const stem = basename(this.base, ext);
    const prefix = `${stem}-`;

    let entries: string[];

    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }

    const cutoff = new Date(record.time.getTime());
    cutoff.setUTCDate(cutoff.getUTCDate() - (this.days - 1));
    const cutoffKey = this.formatDate(cutoff);

    for (const entry of entries) {
      if (!entry.startsWith(prefix) || !entry.endsWith(ext)) {
        continue;
      }

      const key = entry.slice(prefix.length, entry.length - ext.length);

      if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) {
        continue;
      }

      if (key < cutoffKey) {
        try {
          fs.unlinkSync(join(dir, entry));
        } catch {
          // Losing a prune is harmless; the next rotation retries.
        }
      }
    }
  }

  /**
   * The base path this handler rotates around (before date suffixing).
   */
  getPath(): string {
    return this.base;
  }
}
