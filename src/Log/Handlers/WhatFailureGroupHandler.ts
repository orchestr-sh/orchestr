/**
 * WhatFailureGroupHandler - a stack that cannot take the app down
 * Laravel: Monolog\Handler\WhatFailureGroupHandler (`ignore_exceptions`)
 *
 * Behaves exactly like {@link GroupHandler} except that a member throwing while
 * writing is swallowed instead of propagating: one broken destination (a dead
 * Slack webhook, a read-only filesystem) must not stop the other members from
 * receiving the record, and must never surface as a logging exception in the
 * application. Failures are collected on `errors` and reported to an optional
 * `onException` (the manager points this at the emergency logger), so a stack
 * still fans out while the emergency fallback keeps a record of what broke.
 */

import type { Handler, LogRecord } from '@/Log/Contracts/Logging';
import { GroupHandler, type GroupHandlerOptions } from '@/Log/Handlers/GroupHandler';

export interface WhatFailureGroupHandlerOptions extends GroupHandlerOptions {
  /** Notified with each member failure (the manager wires the emergency logger) */
  onException?: (error: Error, record: LogRecord, handler: Handler) => void;
}

export class WhatFailureGroupHandler extends GroupHandler {
  protected onException?: (error: Error, record: LogRecord, handler: Handler) => void;

  /** Every failure swallowed since construction, oldest first. */
  public errors: Error[] = [];

  constructor(options: WhatFailureGroupHandlerOptions = {}) {
    super(options);

    this.onException = options.onException;
  }

  protected deliver(handler: Handler, record: LogRecord): void {
    try {
      handler.handle(record);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));

      this.errors.push(failure);
      this.onException?.(failure, record, handler);
    }
  }
}
