import type { ConcurrencyTaskKey } from './TaskFailedException';
/**
 * TaskTimedOutException
 *
 * Raised when a task exceeds the per-task timeout passed to `run(tasks, timeout)`.
 * The driver terminates the task's execution resources (worker thread or child
 * process) before rejecting, so a timed-out run never leaks siblings.
 * Laravel: the process driver's symfony timeout surfaces as a failed process;
 * Orchestr gives the timeout its own typed, key-carrying exception.
 */
import { ConcurrencyException } from './ConcurrencyException';

export class TaskTimedOutException extends ConcurrencyException {
  /** Key (positional index or record name) of the task that timed out */
  readonly taskKey: ConcurrencyTaskKey;

  /** Timeout budget in seconds that the task exceeded */
  readonly timeout: number;

  constructor(taskKey: ConcurrencyTaskKey, timeout: number) {
    super(
      `Concurrency task [${String(taskKey)}] timed out after ${timeout} second${timeout === 1 ? '' : 's'}. ` +
        'Its execution resources were terminated.'
    );

    this.name = 'TaskTimedOutException';
    this.taskKey = taskKey;
    this.timeout = timeout;
  }
}
