/**
 * NullHandler - the `null` driver
 * Laravel: Monolog\Handler\NullHandler
 *
 * Accepts every record and throws it away. It is the safe destination the
 * LogManager falls back to during unit tests and the `/dev/null` of logging:
 * useful when a channel must exist (so `Log.channel('null')` never blows up)
 * but nothing may be written. Holds no resource, so `close()` is a no-op.
 */

import type { LogRecord } from '@/Log/Contracts/Logging';
import { AbstractHandler } from '@/Log/Handlers/AbstractHandler';

export class NullHandler extends AbstractHandler {
  protected write(_record: LogRecord): void {
    // Deliberately silent.
  }
}
