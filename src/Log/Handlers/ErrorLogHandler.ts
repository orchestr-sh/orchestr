/**
 * ErrorLogHandler - the `errorlog` driver
 * Laravel: Monolog\Handler\ErrorLogHandler
 *
 * Routes records through the runtime's error log. PHP has a dedicated
 * `error_log()`; Node's equivalent destination for the "operating system"
 * message type is the standard error stream, which is exactly where uncaught
 * framework noise already goes. The sink is injectable (`writer`) so tests can
 * capture the boundary and so a caller can redirect it (a journald pipe, a
 * crash reporter) without subclassing.
 *
 * `error_log()` adds its own newline, so the trailing newline the record
 * formatters emit for file/stream sinks is trimmed here.
 */

import type { LogRecord } from '@/Log/Contracts/Logging';
import { AbstractHandler } from '@/Log/Handlers/AbstractHandler';

export type ErrorLogWriter = (line: string, record: LogRecord) => void;

export interface ErrorLogHandlerOptions {
  level?: string;
  bubble?: boolean;
  /** Destination sink; defaults to writing the line to process.stderr */
  writer?: ErrorLogWriter;
}

export class ErrorLogHandler extends AbstractHandler {
  protected writer: ErrorLogWriter;

  constructor(options: ErrorLogHandlerOptions = {}) {
    super({ level: options.level, bubble: options.bubble });

    this.writer =
      options.writer ??
      ((line: string) => {
        process.stderr.write(line);
      });
  }

  protected write(record: LogRecord): void {
    const line = this.formatter.format(record).replace(/\n$/, '');

    try {
      this.writer(line, record);
    } catch {
      // Logging must never crash the application.
    }
  }
}
