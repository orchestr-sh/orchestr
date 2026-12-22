import { spawn, type ChildProcess } from 'node:child_process';
/**
 * ProcessDriver
 *
 * Runs each task in its own supervised Node.js child process: the payload (a
 * SerializedTask) is written to the child's stdin, the child executes it via
 * the self-contained `CHILD_ENTRY_SCRIPT` entry point, and a framed, base64
 * envelope on stdout carries the value or the remote error back. Only
 * structured-clone-safe values cross the boundary in either direction.
 *
 * Supervision contract:
 *
 * - every child is killed (SIGTERM, then SIGKILL after a grace period) when
 *   its timeout budget elapses, when a sibling fails, and on dispose() /
 *   application shutdown;
 * - run() never settles before all of its children have closed, so cleanup
 *   cannot hang or leak process handles;
 * - captured-closure rejections happen at serialization time (before any
 *   spawn) and non-transferable results inside the child - both re-surface as
 *   TaskSerializationException naming the task key.
 *
 * Laravel: Illuminate\Concurrency\ProcessDriver - a pool of
 * `invoke-serialized-closure` artisan processes with a framed stdout envelope.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type {
  ConcurrencyDriver,
  ConcurrencyResult,
  ConcurrencyTaskList,
  ConcurrencyTimeout,
} from '../Contracts/Driver';
import type { DeferredCallback } from '../DeferredCallback';
import type { DeferredCallbackRegistry } from '../DeferredCallbackRegistry';
import { settleFirstError, sharedDefer, timeoutToMs } from '../DriverSupport';
import { CHILD_ENTRY_SCRIPT, REMOTE_SERIALIZATION_ERRORS } from '../EntryPoints';
import { ConcurrencyException } from '../Exceptions/ConcurrencyException';
import { TaskFailedException } from '../Exceptions/TaskFailedException';
import { TaskSerializationException } from '../Exceptions/TaskSerializationException';
import { TaskTimedOutException } from '../Exceptions/TaskTimedOutException';
import { decodeValue, parseEnvelope, reviveRemoteError } from '../StructuredValue';
import { serializeTask, shapeResults, taskEntries, type SerializedTask } from '../Tasks';

/**
 * Grace period between SIGTERM and SIGKILL for unresponsive children.
 */
const KILL_GRACE_MS = 150;

export interface ProcessDriverOptions {
  /** Node executable used for children; process.execPath by default. */
  nodePath?: string;
}

export class ProcessDriver implements ConcurrencyDriver {
  /** Children with in-flight tasks, keyed by run-local child id. */
  private active = new Map<string, ChildProcess>();

  /** Pending force-kill timers, cleared when children exit. */
  private graceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    protected readonly registry: DeferredCallbackRegistry,
    protected readonly basePath: string,
    protected readonly options: ProcessDriverOptions = {}
  ) {}

  async run(tasks: ConcurrencyTaskList, timeout?: ConcurrencyTimeout): Promise<ConcurrencyResult> {
    const timeoutMs = timeoutToMs(timeout);

    // Serialize first: an unsupported task rejects the whole run before
    // anything is spawned, so there is nothing to tear down.
    const entries = taskEntries(tasks).map(([key, task]) => [key, serializeTask(task, this.basePath, key)] as const);

    const runId = randomUUID();
    const children = new Map<string, ChildProcess>();

    const abort = () => {
      for (const [id, child] of children) {
        this.terminateChild(id, child, children);
      }
    };

    const launches = entries.map(([key, payload], index) =>
      this.execute(String(key), `${runId}:${index}`, payload, timeoutMs, abort, children)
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
   * Hard-stop every live child; used on shutdown paths where async cleanup is
   * impossible (process 'exit').
   */
  disposeSync(): void {
    for (const [id, child] of [...this.active]) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already dead.
      }
      this.active.delete(id);
    }

    for (const timer of this.graceTimers.values()) {
      clearTimeout(timer);
    }

    this.graceTimers.clear();
  }

  async dispose(): Promise<void> {
    const closings = [...this.active].map(
      ([id, child]) =>
        new Promise<void>((resolve) => {
          child.once('close', () => resolve());
          this.terminateChild(id, child, this.active);
        })
    );

    await Promise.all(closings);
    this.disposeSync();
  }

  /**
   * Spawn and supervise one child. Resolves with the decoded task value;
   * rejects with the shared error contract. `abort` runs before this task
   * fails so siblings start tearing down immediately.
   */
  private execute(
    key: string,
    id: string,
    payload: SerializedTask,
    timeoutMs: number | null,
    abort: () => void,
    tracked: Map<string, ChildProcess>
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      let child: ChildProcess;

      try {
        child = spawn(this.options.nodePath ?? process.execPath, ['-e', CHILD_ENTRY_SCRIPT], {
          stdio: ['pipe', 'pipe', 'pipe'],
          cwd: this.workingDirectory(),
        });
      } catch (error) {
        abort();
        reject(new ConcurrencyException(`Concurrency could not start a task process: ${String(error)}`));
        return;
      }

      this.active.set(id, child);
      tracked.set(id, child);

      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const forget = () => {
        this.active.delete(id);
        tracked.delete(id);

        const grace = this.graceTimers.get(id);

        if (grace !== undefined) {
          clearTimeout(grace);
          this.graceTimers.delete(id);
        }
      };

      const timer =
        timeoutMs === null
          ? null
          : setTimeout(() => {
              timedOut = true;
              this.terminateChild(id, child, tracked);
            }, timeoutMs);

      timer?.unref();

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');

      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk;
      });

      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk;
      });

      // A child that dies while its stdin is still attached surfaces the
      // teardown as EPIPE; the close handler carries the real verdict.
      child.stdin?.on('error', () => undefined);

      child.stdin?.write(`${JSON.stringify(payload)}\n`);
      child.stdin?.end();

      child.once('error', (error) => {
        if (timer !== null) {
          clearTimeout(timer);
        }
        forget();
        abort();
        reject(new ConcurrencyException(`Concurrency task [${key}] process error: ${error.message}`));
      });

      child.once('close', (code) => {
        if (timer !== null) {
          clearTimeout(timer);
        }

        forget();

        if (timedOut) {
          reject(new TaskTimedOutException(key, (timeoutMs ?? 0) / 1000));
          return;
        }

        let outcome: { ok: boolean; value?: unknown; error?: { name?: string; message?: string; stack?: string } };

        try {
          outcome = parseEnvelope(stdout, key);
        } catch {
          abort();
          reject(
            new ConcurrencyException(
              `Concurrent process for task [${key}] failed with exit code [${String(code)}]. ` +
                `Message: ${stderr.trim().slice(0, 500) || 'no output'}`
            )
          );
          return;
        }

        if (outcome.ok) {
          resolve(decodeValue(outcome.value));
          return;
        }

        const remote = outcome.error ?? { name: 'Error', message: 'unknown failure' };

        if (REMOTE_SERIALIZATION_ERRORS.has(remote.name ?? 'Error')) {
          abort();
          reject(
            new TaskSerializationException(
              `Concurrency task [${key}] ${remote.message ?? 'failed to serialize'}`,
              'unserializable-result',
              { taskKey: key }
            )
          );
          return;
        }

        abort();
        reject(new TaskFailedException(key, reviveRemoteError(remote as any), remote.stack));
      });
    });
  }

  /**
   * Children run in the application base path when it exists (Laravel:
   * `->path(base_path())`); otherwise the ambient cwd, so synthetic base
   * paths ('/test' in framework tests) never break spawn().
   */
  private workingDirectory(): string {
    return existsSync(this.basePath) ? this.basePath : process.cwd();
  }

  /**
   * SIGTERM now, SIGKILL after the grace period. Idempotent: only acts on
   * still-tracked children.
   */
  private terminateChild(id: string, child: ChildProcess, tracked: Map<string, ChildProcess>): void {
    if (!tracked.has(id) && !this.active.has(id)) {
      return;
    }

    try {
      child.kill('SIGTERM');
    } catch {
      // Already dead.
    }

    if (!this.graceTimers.has(id)) {
      const timer = setTimeout(() => {
        this.graceTimers.delete(id);

        try {
          child.kill('SIGKILL');
        } catch {
          // Already dead.
        }
      }, KILL_GRACE_MS);

      timer.unref();
      this.graceTimers.set(id, timer);
    }
  }
}
