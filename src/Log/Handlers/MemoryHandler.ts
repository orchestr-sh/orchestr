/**
 * MemoryHandler - the `array` / `memory` driver
 * Laravel: Monolog\Handler\TestHandler (records kept for assertions)
 *
 * Buffers records (and their formatted lines) in memory instead of writing
 * anywhere, which is what makes a channel observable: tests assert on
 * `getRecords()`/`getFormatted()`, and `Log.fake()`-style helpers capture output
 * without touching the filesystem or a network. `clear()` resets the buffers so
 * temporary log state never leaks between tests.
 */

import type { LogRecord } from '@/Log/Contracts/Logging';
import { AbstractHandler } from '@/Log/Handlers/AbstractHandler';

export interface MemoryHandlerOptions {
  /** Seed threshold/bubble/formatter like any other handler */
  level?: string;
  bubble?: boolean;
}

export class MemoryHandler extends AbstractHandler {
  protected records: LogRecord[] = [];

  constructor(options: MemoryHandlerOptions = {}) {
    super(options);
  }

  protected write(record: LogRecord): void {
    this.records.push(record);
  }

  /**
   * Every buffered record, oldest first.
   */
  getRecords(): LogRecord[] {
    return this.records;
  }

  /**
   * The formatted line for each buffered record.
   */
  getFormatted(): string[] {
    return this.records.map((record) => this.formatter.format(record));
  }

  /**
   * Count of buffered records at a severity at least as strong as `level`.
   */
  count(level?: string): number {
    if (!level) {
      return this.records.length;
    }

    return this.records.filter((record) => record.level === level).length;
  }

  hasRecordMatching(predicate: (record: LogRecord) => boolean): boolean {
    return this.records.some(predicate);
  }

  /**
   * Drop all buffered records; used to reset state between tests.
   */
  clear(): void {
    this.records = [];
  }
}
