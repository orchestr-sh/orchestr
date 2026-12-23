/**
 * AbstractHandler - the shared machinery every driver reuses
 * Laravel: Monolog\Handler\AbstractHandler (+ AbstractProcessingHandler)
 *
 * A concrete driver answers one question - "where does a formatted record
 * go?" - and this base supplies everything else they have in common: the
 * handler's own severity threshold (`isHandling`, so stack members keep
 * independent levels), the formatter that turns a record into text, and the
 * `bubble` flag deciding whether a handled record still travels up to the
 * next handler. Keeping it here means the file/stderr/slack/null drivers each
 * state only their destination (SRP) while sharing one threshold path (DRY).
 *
 * `handle` mirrors Monolog: a record below the threshold is skipped, otherwise
 * it is processed (the record's `extra` is filled by subclasses that need it)
 * and written. Returning false when filtered lets a group know nothing matched.
 */

import type { Formatter, Handler, LogRecord } from '@/Log/Contracts/Logging';
import { levelNumber } from '@/Log/Contracts/Logging';
import { LineFormatter } from '@/Log/Formatters/LineFormatter';

export interface HandlerOptions {
  /** Minimum severity this handler accepts; defaults to 'debug' (accepts all) */
  level?: string;
  /** Let handled records continue to later handlers; defaults to true */
  bubble?: boolean;
  /** Presentation of the record; defaults to the line format */
  formatter?: Formatter;
}

export abstract class AbstractHandler implements Handler {
  protected formatter: Formatter;

  protected threshold: number;

  protected bubble: boolean;

  constructor(options: HandlerOptions = {}) {
    this.formatter = options.formatter ?? new LineFormatter();
    this.threshold = levelNumber(options.level ?? 'debug');
    this.bubble = options.bubble ?? true;
  }

  /**
   * Handle a record: filter by this handler's own threshold, then write it.
   * Subclasses implement {@link write}; they never repeat the level check.
   */
  handle(record: LogRecord): void {
    if (!this.isHandling(record)) {
      return;
    }

    this.write(record);
  }

  /**
   * Whether a record clears this handler's threshold. Monolog compares the
   * record severity against the handler level; equal or higher is handled.
   */
  isHandling(record: LogRecord): boolean {
    return levelNumber(record.level) >= this.threshold;
  }

  /**
   * Emit an already-accepted record. This is the only method a driver has to
   * supply; it owns "where", never "how" (formatting) or "whether" (threshold).
   */
  protected abstract write(record: LogRecord): void;

  getFormatter(): Formatter {
    return this.formatter;
  }

  setFormatter(formatter: Formatter): void {
    this.formatter = formatter;
  }

  /**
   * Lowest severity this handler accepts, as a numeric weight.
   */
  getLevel(): number {
    return this.threshold;
  }

  /**
   * Whether records this handler takes still reach handlers after it.
   */
  getBubble(): boolean {
    return this.bubble;
  }

  close(): void {
    // The default handler holds no resource; file/stream drivers override this.
  }
}
