/**
 * ContextLogProcessor - merges the log context into every record
 *
 * Laravel: Illuminate\Log\Context\ContextLogProcessor (a Monolog processor
 * writing into the record's `extra` array). Orchestr's Logger has a single
 * structured `context` field, so this is the one processor that folds the
 * repository's *normal* bag into every record the Logger writes.
 *
 * Precedence (documented contract): explicit values always beat ambient ones,
 * so the merged record context reads
 *
 *   call-site context  >  logger withContext()  >  Context repository
 *
 * - the repository fills keys nobody set explicitly (AC: `request_id` added
 *   inside a request appears in that request's log lines);
 * - `Log::withContext({ user: 'logger' })` and
 *   `logger.info('...', { user: 'call' })` keep their own `user` value.
 *
 * Hidden context values are never consulted: this processor reads only
 * `all()`, which structurally cannot see the hidden bag.
 *
 * @example
 * ```typescript
 * app.register(ContextServiceProvider); // installs this processor on Logger
 * ```
 */

import type { ContextLogProcessorContract } from '@/Log/Context/Contracts/ContextLogProcessor';
import type { ContextRepositoryContract } from '@/Log/Context/Contracts/ContextRepository';
import type { LogRecord } from '@/Log/Contracts/Logging';
import { getGlobalApp } from '@/Support/helpers';

export class ContextLogProcessor implements ContextLogProcessorContract {
  /**
   * Fold the current async scope's context into the record. Like Laravel's
   * processor resolving `Container::getInstance()` per record, the repository
   * is resolved at log time (so the scope active *now* decides the values),
   * and records pass through untouched when no context service is bound.
   */
  process(record: LogRecord): LogRecord {
    const context = this.repository()?.all();

    if (!context || Object.keys(context).length === 0) {
      return record;
    }

    return { ...record, context: { ...context, ...record.context } };
  }

  /**
   * The context repository from the global application, or null when the
   * ContextServiceProvider has not been registered.
   */
  private repository(): ContextRepositoryContract | null {
    const app = getGlobalApp();

    if (!app || !app.bound('log.context')) {
      return null;
    }

    return app.make<ContextRepositoryContract>('log.context');
  }
}
