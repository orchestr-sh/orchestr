/**
 * SyncDriver
 *
 * Executes tasks sequentially in the parent process - Laravel's
 * Illuminate\Concurrency\SyncDriver, used the same way: in tests (and for
 * tasks that legitimately need parent-scope state) to disable concurrency
 * while keeping the exact same result/error contract the isolated drivers
 * produce: positional/named results, TaskFailedException carrying the task
 * key, TaskTimedOutException once the budget elapses, and
 * TaskSerializationException for malformed task input.
 *
 * Because nothing here can be *killed* mid-flight (JS has no thread-terminate
 * for arbitrary code), a timed-out sync task is abandoned - its later
 * resolution or rejection is swallowed - and the timeout still rejects
 * promptly so callers never hang. Captured closures run fine here (they never
 * leave the process), which is what makes the driver deterministic parity
 * coverage for the serialized drivers.
 */
import { pathToFileURL } from 'node:url';
import type {
  ConcurrencyDriver,
  ConcurrencyResult,
  ConcurrencyTaskList,
  ConcurrencyTimeout,
} from '../Contracts/Driver';
import type { DeferredCallback } from '../DeferredCallback';
import type { DeferredCallbackRegistry } from '../DeferredCallbackRegistry';
import { managedTimeout, sharedDefer, timeoutToMs } from '../DriverSupport';
import { TaskFailedException } from '../Exceptions/TaskFailedException';
import { TaskSerializationException } from '../Exceptions/TaskSerializationException';
import { TaskTimedOutException } from '../Exceptions/TaskTimedOutException';
import { shapeResults, taskEntries, type ConcurrencyTaskKey, isModuleTask } from '../Tasks';

export class SyncDriver implements ConcurrencyDriver {
  /** Live timeout handles, so dispose() can clear them. */
  private timeouts = new Set<{ dispose(): void }>();

  constructor(
    protected readonly registry: DeferredCallbackRegistry,
    protected readonly basePath: string
  ) {}

  /**
   * Run the tasks one after another, awaiting each - sequential by design,
   * same results.
   */
  async run(tasks: ConcurrencyTaskList, timeout?: ConcurrencyTimeout): Promise<ConcurrencyResult> {
    const timeoutMs = timeoutToMs(timeout);
    const entries = taskEntries(tasks);
    const results: Record<string, any> = {};

    for (const [key, task] of entries) {
      results[String(key)] = await this.runOne(key, task, timeoutMs);
    }

    return shapeResults(results, tasks);
  }

  defer(tasks: ConcurrencyTaskList, options: { name?: string; always?: boolean } = {}): DeferredCallback {
    return sharedDefer(this.registry, () => this.run(tasks), options);
  }

  /**
   * Pending timeout handles - the sync driver's "live resources" count,
   * mirrored across drivers for leak assertions.
   */
  activeCount(): number {
    return this.timeouts.size;
  }

  async dispose(): Promise<void> {
    for (const timeout of this.timeouts) {
      timeout.dispose();
    }

    this.timeouts.clear();
  }

  /**
   * Resolve the task (function or module descriptor), invoke it, and enforce
   * the timeout - wrapping every failure in the shared error contract.
   */
  protected async runOne(key: ConcurrencyTaskKey, task: unknown, timeoutMs: number | null): Promise<any> {
    const timeout = managedTimeout(timeoutMs);
    this.timeouts.add(timeout);

    try {
      const invocation = Promise.resolve().then(async () => {
        const invoke = await this.resolveCallable(task, key);

        return invoke();
      });

      // A task that keeps failing after a timeout was declared must not
      // surface as an unhandled rejection.
      invocation.catch(() => undefined);

      return await timeout.promise(invocation, () => new TaskTimedOutException(key, (timeoutMs ?? 0) / 1000));
    } catch (error) {
      if (error instanceof TaskTimedOutException || error instanceof TaskFailedException) {
        throw error;
      }

      if (error instanceof TaskSerializationException) {
        throw error;
      }

      throw new TaskFailedException(key, error, error instanceof Error ? error.stack : undefined);
    } finally {
      this.timeouts.delete(timeout);
      timeout.dispose();
    }
  }

  /**
   * Function tasks execute directly; module tasks import the export by path.
   */
  private async resolveCallable(task: unknown, key: ConcurrencyTaskKey): Promise<() => any> {
    if (typeof task === 'function') {
      return () => (task as (...args: any[]) => any)();
    }

    if (isModuleTask(task)) {
      const url =
        task.module.startsWith('/') || /^[A-Za-z]:[\\/]/.test(task.module)
          ? pathToFileURL(task.module).href
          : pathToFileURL(`${this.basePath.replace(/\/+$/, '')}/${task.module.replace(/^\.?\/+/, '')}`).href;

      const mod = await import(url);
      const name = task.export ?? 'default';
      const fn = name === 'default' ? (mod.default !== undefined ? mod.default : mod) : mod[name];

      if (typeof fn !== 'function') {
        throw new Error(`Concurrency module task [${task.module}] has no callable export [${name}].`);
      }

      const args = task.arguments ?? [];

      return () => fn(...args);
    }

    throw new TaskSerializationException(
      `Concurrency task [${String(key)}] must be a function or a { module, export, arguments } descriptor.`,
      'invalid-task',
      { taskKey: key }
    );
  }
}
