/**
 * GroupHandler - the `stack` driver's fan-out
 * Laravel: Monolog\Handler\GroupHandler
 *
 * A stack is one channel that writes through several member destinations. The
 * manager resolves each member channel to its handler and composes them here,
 * then hands the group to a single Logger whose own threshold is 'debug' so it
 * never pre-filters: each member handler carries *its own* configured level, so
 * `Log.channel('stack')` fans a record out and every member independently
 * decides whether that severity clears its threshold. That is "honoring
 * per-channel levels" while the record - and its context merge, processors and
 * interpolation - is built exactly once upstream (DRY).
 *
 * `handle` deliberately propagates a member's exception; {@link
 * WhatFailureGroupHandler} is the variant that swallows them, which is what
 * `ignore_exceptions` selects.
 */

import type { Handler, LogRecord } from '@/Log/Contracts/Logging';
import { AbstractHandler, type HandlerOptions } from '@/Log/Handlers/AbstractHandler';

export interface GroupHandlerOptions extends HandlerOptions {
  /** Member handlers, each keeping its own threshold/formatter/destination */
  handlers?: Handler[];
}

export class GroupHandler extends AbstractHandler {
  protected handlers: Handler[];

  constructor(options: GroupHandlerOptions = {}) {
    // A group forwards records to members; it must not itself filter, and it
    // owns no single formatter, so bubble is forced on and level stays debug.
    super({ ...options, level: 'debug', bubble: true });

    this.handlers = options.handlers ?? [];
  }

  /**
   * Add another member destination to the stack.
   */
  push(handler: Handler): void {
    this.handlers.push(handler);
  }

  protected write(record: LogRecord): void {
    for (const handler of this.handlers) {
      this.deliver(handler, record);
    }
  }

  /**
   * Hand the record to one member. Overridden by WhatFailureGroupHandler to
   * swallow member failures; the base lets them surface (stack without
   * ignore_exceptions behaves like Monolog's GroupHandler).
   */
  protected deliver(handler: Handler, record: LogRecord): void {
    handler.handle(record);
  }

  getHandlers(): Handler[] {
    return this.handlers;
  }

  close(): void {
    for (const handler of this.handlers) {
      handler.close();
    }
  }
}
