/**
 * TaskFailedException
 *
 * Raised by every driver when a task rejects or throws. The exception names
 * the original task key and carries the task-side error (message + stack
 * context) as `cause`, so a failure in a child process or worker thread reads
 * like a local rejection - the same contract the sync driver produces in tests.
 */
import { ConcurrencyException } from './ConcurrencyException';

export type ConcurrencyTaskKey = string | number;

export class TaskFailedException extends ConcurrencyException {
  /** Key (positional index or record name) of the task that failed */
  readonly taskKey: ConcurrencyTaskKey;

  constructor(taskKey: ConcurrencyTaskKey, cause: unknown, remoteStack?: string) {
    const message = cause instanceof Error ? cause.message : String(cause);

    super(`Concurrency task [${String(taskKey)}] failed: ${message}`, { cause });

    this.name = 'TaskFailedException';
    this.taskKey = taskKey;

    // Preserve the child/worker-side stack frames as context: the local stack
    // shows where run() was called, the remote one shows what the task did.
    if (remoteStack && remoteStack !== '') {
      this.stack = `${this.stack ?? this.message}\n--- task [${String(taskKey)}] stack ---\n${remoteStack}`;
    } else if (cause instanceof Error && cause.stack && cause.stack !== this.stack) {
      this.stack = `${this.stack ?? this.message}\n--- task [${String(taskKey)}] stack ---\n${cause.stack}`;
    }
  }
}
