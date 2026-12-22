import { randomUUID } from 'node:crypto';
/**
 * WorkerDriver
 *
 * Runs each task in its own `node:worker_threads` worker. Task payloads are
 * delivered through workerData and results come back via postMessage, so
 * inputs and results cross the boundary by *native structured clone* -
 * functions, sockets and other live values reject immediately and explicitly
 * instead of degrading silently.
 *
 * One worker per task keeps the semantics simple and guarantees isolation;
 * every worker is terminated on completion, on error, on timeout and on
 * application shutdown, so a failed run cannot leak threads. (A persistent
 * worker pool is a candidate follow-up, not needed for the contract.)
 *
 * Laravel: no direct equivalent (closest is the fork driver); the shape here
 * is Illuminate\Contracts\Concurrency\Driver.
 */
import { Worker } from 'node:worker_threads';
import type {
  ConcurrencyDriver,
  ConcurrencyResult,
  ConcurrencyTaskList,
  ConcurrencyTimeout,
} from '../Contracts/Driver';
import type { DeferredCallback } from '../DeferredCallback';
import type { DeferredCallbackRegistry } from '../DeferredCallbackRegistry';
import { settleFirstError, sharedDefer, timeoutToMs } from '../DriverSupport';
import { REMOTE_SERIALIZATION_ERRORS, WORKER_ENTRY_SCRIPT } from '../EntryPoints';
import { ConcurrencyException } from '../Exceptions/ConcurrencyException';
import { TaskFailedException } from '../Exceptions/TaskFailedException';
import { TaskSerializationException } from '../Exceptions/TaskSerializationException';
import { TaskTimedOutException } from '../Exceptions/TaskTimedOutException';
import { reviveRemoteError } from '../StructuredValue';
import { serializeTask, shapeResults, taskEntries, type SerializedTask } from '../Tasks';

export class WorkerDriver implements ConcurrencyDriver {
  /** Workers with in-flight tasks, keyed by run-local worker id. */
  private active = new Map<string, Worker>();

  constructor(
    protected readonly registry: DeferredCallbackRegistry,
    protected readonly basePath: string
  ) {}

  async run(tasks: ConcurrencyTaskList, timeout?: ConcurrencyTimeout): Promise<ConcurrencyResult> {
    const timeoutMs = timeoutToMs(timeout);

    const entries = taskEntries(tasks).map(([key, task]) => [key, serializeTask(task, this.basePath, key)] as const);

    const runId = randomUUID();
    const workers = new Map<string, Worker>();

    const abort = () => {
      for (const [id, worker] of [...workers]) {
        void this.stopWorker(id, worker, workers);
      }
    };

    const launches = entries.map(([key, payload], index) =>
      this.execute(String(key), `${runId}:${index}`, payload, timeoutMs, abort, workers)
    );

    const settled = await settleFirstError(launches, abort);

    if (!settled.ok) {
      throw settled.error;
    }

    const results: Record<string, any> = {};

    settled.values.forEach((value, position) => {
      results[String(entries[position][0])] = value;
    });

    return shapeResults(results, tasks);
  }

  defer(tasks: ConcurrencyTaskList, options: { name?: string; always?: boolean } = {}): DeferredCallback {
    return sharedDefer(this.registry, () => this.run(tasks), options);
  }

  activeCount(): number {
    return this.active.size;
  }

  /**
   * Fire-and-forget termination for synchronous shutdown hooks; worker threads
   * die with the process anyway, this just stops them promptly.
   */
  disposeSync(): void {
    for (const [, worker] of [...this.active]) {
      void worker.terminate();
    }

    this.active.clear();
  }

  async dispose(): Promise<void> {
    const closings = [...this.active].map(([id, worker]) => this.stopWorker(id, worker, this.active));

    await Promise.all(closings);
    this.active.clear();
  }

  /**
   * Spawn and supervise one worker; resolves with the structured-cloned task
   * value and rejects through the shared error contract.
   */
  private execute(
    key: string,
    id: string,
    payload: SerializedTask,
    timeoutMs: number | null,
    abort: () => void,
    tracked: Map<string, Worker>
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      let worker: Worker;

      try {
        worker = new Worker(WORKER_ENTRY_SCRIPT, { eval: true, workerData: payload });
      } catch (error) {
        abort();
        reject(new ConcurrencyException(`Concurrency could not start a task worker: ${String(error)}`));
        return;
      }

      this.active.set(id, worker);
      tracked.set(id, worker);

      let settledState = false;
      let timedOut = false;

      const timer =
        timeoutMs === null
          ? null
          : setTimeout(() => {
              timedOut = true;
              void this.stopWorker(id, worker, tracked);
            }, timeoutMs);

      timer?.unref();

      const forget = () => {
        this.active.delete(id);
        tracked.delete(id);

        if (timer !== null) {
          clearTimeout(timer);
        }
      };

      const fail = (error: unknown) => {
        if (settledState) {
          return;
        }
        settledState = true;
        forget();
        abort();
        reject(error);
      };

      const succeed = (value: unknown) => {
        if (settledState) {
          return;
        }
        settledState = true;
        forget();
        resolve(value);
      };

      worker.on(
        'message',
        (envelope: { ok: boolean; value?: any; error?: { name?: string; message?: string; stack?: string } }) => {
          // The budget already won this race; a late answer is discarded.
          if (timedOut) {
            return;
          }

          if (envelope.ok) {
            // Terminate before resolving: the task may have left timers running,
            // and the value has already been structured-cloned to us.
            void this.stopWorker(id, worker, tracked);
            succeed(envelope.value);
            return;
          }

          const remote = envelope.error ?? { name: 'Error', message: 'unknown failure' };

          if (REMOTE_SERIALIZATION_ERRORS.has(remote.name ?? 'Error')) {
            fail(
              new TaskSerializationException(
                `Concurrency task [${key}] ${remote.message ?? 'failed to serialize'}`,
                'unserializable-result',
                { taskKey: key }
              )
            );
            return;
          }

          fail(new TaskFailedException(key, reviveRemoteError(remote as any), remote.stack));
        }
      );

      worker.on('error', (error: Error) => {
        fail(new TaskFailedException(key, error, error.stack));
      });

      worker.on('exit', (code) => {
        if (settledState) {
          return;
        }

        if (timedOut) {
          fail(new TaskTimedOutException(key, (timeoutMs ?? 0) / 1000));
          return;
        }

        // A worker that dies without answering (process.exit in task code,
        // OOM, ...) is a failed task, never a silent pass.
        fail(
          new ConcurrencyException(
            `Concurrency worker for task [${key}] exited with code [${code}] without returning a result.`
          )
        );
      });
    });
  }

  /**
   * Terminate a tracked worker and drop it from the live sets. Idempotent.
   */
  private async stopWorker(id: string, worker: Worker, tracked: Map<string, Worker>): Promise<void> {
    tracked.delete(id);
    this.active.delete(id);

    try {
      await worker.terminate();
    } catch {
      // Already terminated.
    }
  }
}
