/**
 * ContextServiceProvider - wires the log context into the framework
 *
 * Laravel: Illuminate\Log\Context\ContextServiceProvider
 *
 * Laravel keeps the repository `scoped()` because PHP request isolation comes
 * from process isolation. Orchestr serves many concurrent requests from one
 * Node process, so the repository is a plain singleton whose state lives in
 * async scopes (`Repository.scope()` via `AsyncLocalStorage`) - and this
 * provider is what makes the framework enter those scopes:
 *
 * - `log.context` (and the `Repository` alias): the shared repository;
 * - `log.context.processor`: the `ContextLogProcessor` installed on `Logger`,
 *   merging the normal bag into every record;
 * - a `JobPayload.createPayloadUsing` modifier that embeds the dehydrated
 *   context snapshot in every queued payload under `illuminate:log:context`
 *   (Laravel: `Queue::createPayloadUsing`);
 * - a `JobProcessing` listener that hydrates the job's own context scope from
 *   that snapshot, so the dispatching context travels with the job and nothing
 *   else (Laravel registers the identical listener).
 *
 * The HTTP request scope itself is entered by the Foundation Kernel (which
 * depends only on the contract type); each queued job is scoped by the queue
 * worker / sync driver the same way.
 *
 * @example
 * ```typescript
 * app.register(ContextServiceProvider);
 * await app.boot();
 *
 * Context.add('request_id', 'abc'); // via the facade, inside a request
 * ```
 */

import type { DispatcherContract } from '@/Events/Contracts/Dispatcher';
import type { ContextLogProcessorContract } from '@/Log/Context/Contracts/ContextLogProcessor';
import type { Job } from '@/Queue/Job';
import type { JobPayloadData } from '@/Queue/JobPayload';
import { NullDispatcher } from '@/Events/NullDispatcher';
import { ServiceProvider } from '@/Foundation/ServiceProvider';
import { ContextLogProcessor } from '@/Log/Context/ContextLogProcessor';
import { LOG_CONTEXT_PAYLOAD_KEY } from '@/Log/Context/Contracts/ContextRepository';
import { Repository } from '@/Log/Context/Repository';
import { Logger } from '@/Log/Logger';
import { JobProcessing } from '@/Queue/Events/JobProcessing';
import { JobPayload } from '@/Queue/JobPayload';

export class ContextServiceProvider extends ServiceProvider {
  /**
   * Register the context repository and its processor
   */
  register(): void {
    this.app.singleton('log.context', (app) => {
      const events = app.bound('events') ? app.make<DispatcherContract>('events') : new NullDispatcher();

      return new Repository(events);
    });
    this.app.alias('log.context', Repository);

    // Laravel binds the ContextLogProcessor contract to a fresh processor;
    // TS interfaces have no runtime identity, so the token is the container key.
    this.app.singleton('log.context.processor', () => new ContextLogProcessor());
  }

  /**
   * The services provided by this provider
   */
  provides(): string[] {
    return ['log.context', 'log.context.processor'];
  }

  /**
   * Attach the context to logging and to the queue payload round trip
   */
  boot(): void {
    // The one processor folds the normal bag into every log record.
    Logger.addProcessor(this.app.make<ContextLogProcessorContract>('log.context.processor'));

    // Laravel: Queue::createPayloadUsing(...) in ContextServiceProvider::boot.
    JobPayload.createPayloadUsing(async (_job: Job, payload: JobPayloadData) => {
      const context = await this.context().dehydrate();

      return context === null ? payload : { ...payload, [LOG_CONTEXT_PAYLOAD_KEY]: context };
    });

    // Laravel: Context::hydrate($event->job->payload()['illuminate:log:context'] ?? null)
    // on JobProcessing. The worker fires the event inside the job's own
    // async scope, so hydration (which flushes first) restores the
    // dispatching snapshot for that job only.
    if (this.app.bound('events')) {
      this.app
        .make<DispatcherContract>('events')
        .listen(JobProcessing, (event: JobProcessing) =>
          this.context().hydrate((event.job.payload?.() ?? {})[LOG_CONTEXT_PAYLOAD_KEY] ?? null)
        );
    }
  }

  /**
   * The shared repository instance
   */
  protected context(): Repository {
    return this.app.make<Repository>('log.context');
  }
}
