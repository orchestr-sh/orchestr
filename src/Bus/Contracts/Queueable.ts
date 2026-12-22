/**
 * Queueable Contract
 *
 * Marks a command or job as explicitly queueable for the command bus.
 * Mirrors Laravel's `Illuminate\Contracts\Queue\ShouldQueue` marker
 * (`Illuminate\Bus\Queueable` supplies the routing properties). The bus only
 * pushes commands that opt in - classes extending the `Job` base are queueable
 * by definition (their `dispatch` behaviour is preserved), anything else must
 * carry the runtime `queued` marker. A synchronous command is never silently
 * placed on the default queue.
 *
 * TypeScript interfaces are erased at compile time, so the marker lives in a
 * `public readonly queued = true` class property (same idiom as the queued
 * listener contract).
 *
 * @example
 * ```typescript
 * class RebuildIndex implements Queueable {
 *   public readonly queued = true;
 *   public connection = 'redis';
 *   public queue = 'search';
 *
 *   async handle(): Promise<void> { ... }
 * }
 * ```
 */
import { Job } from '@/Queue/Job';

export interface Queueable {
  /**
   * Runtime marker flagging the command as queueable
   */
  readonly queued?: true;

  /**
   * The name of the connection the job should be sent to
   */
  connection?: string;

  /**
   * The name of the queue the job should be sent to
   */
  queue?: string;

  /**
   * The number of seconds (or a Date) before the job should be processed
   */
  delay?: number | Date;

  /**
   * Indicate if the job should be dispatched after all database transactions
   * have committed
   */
  afterCommit?: boolean;
}

/**
 * A command the bus can dispatch: any object, optionally queueable
 */
export type Dispatchable = object;

/**
 * Type guard deciding whether a command should be sent to the queue when
 * dispatched through the bus.
 *
 * Recognised: jobs extending the `Job` base class (whose queue dispatch
 * behaviour is part of their contract) and commands carrying the `queued =
 * true` runtime marker. Everything else dispatches synchronously.
 *
 * Laravel: `$command instanceof ShouldQueue` in Dispatcher::commandShouldBeQueued().
 */
export function isQueueable(command: any): command is Job & Queueable {
  if (command === null || typeof command !== 'object') {
    return false;
  }

  return command instanceof Job || command.queued === true;
}
