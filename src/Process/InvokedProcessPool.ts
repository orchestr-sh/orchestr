/**
 * InvokedProcessPool
 *
 * The live handle returned by `Pool::start()`: every process is already
 * invoked, keyed by the name or position it was declared with - a real
 * child, or the FakeInvokedProcess a faked pool answers with. Mirrors
 * Illuminate\Process\InvokedProcessPool, with two Node-specific twists:
 *
 *  - `signal()`/`stop()` cover the whole pool (Laravel's collection
 *    `each`-calls), letting a caller interrupt every running child at once.
 *  - `wait()` actively cleans up: PHP's pool relies on Symfony killing
 *    children on destruct when a wait throws, which Node has no equivalent
 *    of, so a timeout (or any rejection) immediately SIGKILLs the siblings
 *    and drains their settlement before the original error propagates.
 */

import type { ProcessSignal } from './Contracts/InvokedProcess';
import type { ProcessResult as ProcessResultContract } from './Contracts/ProcessResult';
import type { InvokedProcessHandle } from './InvokedProcess';
import type { PoolKey } from './Pool';
import { ProcessPoolResults } from './ProcessPoolResults';

export class InvokedProcessPool implements Iterable<[PoolKey, InvokedProcessHandle]> {
  protected readonly processes: Map<PoolKey, InvokedProcessHandle>;

  constructor(invokedProcesses: ReadonlyArray<readonly [PoolKey, InvokedProcessHandle]>) {
    this.processes = new Map(invokedProcesses);
  }

  /**
   * Send a signal to each running process in the pool, returning the
   * processes that were signalled.
   */
  signal(signal: ProcessSignal): InvokedProcessHandle[] {
    const running = this.running();

    for (const invoked of running) {
      invoked.signal(signal);
    }

    return running;
  }

  /**
   * Stop all processes that are still running, concurrently, and wait for
   * every one of them to settle. Resolves with the final exit codes.
   */
  async stop(timeout = 10, signal?: ProcessSignal): Promise<Array<number | null>> {
    const stoppable = this.running();

    const exits = await Promise.all(stoppable.map((invoked) => invoked.stop(timeout, signal)));

    // Children that were already settled still need their resources drained.
    await Promise.all([...this.processes.values()].map((invoked) => invoked.settlement));

    return exits;
  }

  /**
   * Get the processes in the pool that are still currently running.
   */
  running(): InvokedProcessHandle[] {
    return [...this.processes.values()].filter((invoked) => invoked.running());
  }

  /**
   * Wait for every process to finish and collect the results under their
   * original keys. When any wait fails, the still-running siblings are
   * killed and awaited so the pool never leaks children or streams.
   *
   * @throws whatever the first failing process threw (e.g. ProcessTimedOutException)
   */
  async wait(): Promise<ProcessPoolResults> {
    const results = new Map<PoolKey, ProcessResultContract>();
    const failures: unknown[] = [];

    const waits = [...this.processes].map(([key, invoked]) =>
      invoked.wait().then(
        (result) => {
          results.set(key, result);
        },
        (reason: unknown) => {
          failures.push(reason);

          // Symfony would kill the leftovers on destruct; we do it now.
          for (const sibling of this.processes.values()) {
            if (sibling !== invoked && sibling.running()) {
              sibling.signal('SIGKILL');
            }
          }
        }
      )
    );

    await Promise.all(waits);

    if (failures.length > 0) {
      throw failures[0];
    }

    // Rebuild in declaration order: results land by completion time, but
    // Laravel's Collection::map keeps the pool's original key order.
    const ordered = new Map<PoolKey, ProcessResultContract>();

    for (const key of this.processes.keys()) {
      const result = results.get(key);

      if (result !== undefined) {
        ordered.set(key, result);
      }
    }

    return new ProcessPoolResults(ordered);
  }

  /**
   * Get the process registered under the given key.
   */
  get(key: PoolKey): InvokedProcessHandle | undefined {
    return this.processes.get(key);
  }

  /**
   * The invoked processes as a plain object keyed by the original keys.
   */
  all(): Record<string, InvokedProcessHandle> {
    const processes: Record<string, InvokedProcessHandle> = {};

    for (const [key, invoked] of this.processes) {
      processes[String(key)] = invoked;
    }

    return processes;
  }

  /**
   * The declared keys, in start order.
   */
  keys(): PoolKey[] {
    return [...this.processes.keys()];
  }

  /**
   * Get the total number of processes.
   */
  count(): number {
    return this.processes.size;
  }

  /**
   * Iterate the invoked processes as [key, process] pairs.
   */
  [Symbol.iterator](): Iterator<[PoolKey, InvokedProcessHandle]> {
    return this.processes[Symbol.iterator]();
  }
}
