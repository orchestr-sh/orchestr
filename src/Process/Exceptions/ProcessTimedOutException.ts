/**
 * ProcessTimedOutException
 *
 * Thrown when a process runs past its total `timeout()` or goes quiet for
 * longer than its `idleTimeout()`. The child has already been terminated
 * by the time this surfaces, and the result captured up to the kill rides
 * along on `result`. Mirrors Illuminate\Process\Exceptions\ProcessTimedOutException
 * (Laravel wraps Symfony's, whose message text we reproduce).
 */

import type { ProcessResult } from '../Contracts/ProcessResult';

export type ProcessTimeoutType = 'general' | 'idle';

export class ProcessTimedOutException extends Error {
  /**
   * Which budget expired: the total runtime or the output idle window
   */
  readonly timeoutType: ProcessTimeoutType;

  /**
   * The process result captured when the timeout fired
   */
  readonly result: ProcessResult;

  constructor(timeoutType: ProcessTimeoutType, seconds: number, result: ProcessResult) {
    super(buildTimeoutMessage(timeoutType, seconds, result));

    this.name = 'ProcessTimedOutException';
    this.timeoutType = timeoutType;
    this.result = result;
  }
}

function buildTimeoutMessage(timeoutType: ProcessTimeoutType, seconds: number, result: ProcessResult): string {
  return timeoutType === 'general'
    ? `The command "${result.command()}" exceeded the timeout of ${seconds} seconds.`
    : `The command "${result.command()}" exceeded the idle timeout of ${seconds} seconds without output.`;
}
