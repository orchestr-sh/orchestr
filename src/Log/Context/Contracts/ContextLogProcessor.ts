/**
 * ContextLogProcessor contract
 *
 * A log processor receives every finished LogRecord and returns the version
 * that should reach handlers. The context processor merges the *normal* log
 * context bag into each record; hidden values never take part, because they
 * are only reachable through the repository's hidden APIs.
 *
 * Laravel: Illuminate\Contracts\Log\ContextLogProcessor
 */

import type { LogRecord } from '@/Log/Contracts/Logging';

export interface ContextLogProcessorContract {
  /**
   * Transform a record before it reaches its handler. Implementations must be
   * pure with respect to the record they were handed: return a new object (or
   * the original) rather than mutating it.
   */
  process(record: LogRecord): LogRecord;
}
