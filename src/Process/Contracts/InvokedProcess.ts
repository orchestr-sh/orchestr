/**
 * InvokedProcess contract
 *
 * The handle on a running (or finished) asynchronous process. Mirrors
 * Illuminate\Contracts\Process\InvokedProcess, plus the command() and
 * stop() helpers Laravel's concrete class carries.
 *
 * waitUntil handlers follow Laravel's contract: a truthy return stops the
 * wait, anything else keeps it going until the process terminates.
 */

import type { ProcessResult } from './ProcessResult';

export type ProcessOutputStream = 'out' | 'err';

export type ProcessOutputHandler = (type: ProcessOutputStream, output: string) => unknown;

/** POSIX signal numbers (Laravel style) or Node signal names */
export type ProcessSignal = number | NodeJS.Signals;

export interface InvokedProcess {
  /** The OS process id, or null once the process is no longer running */
  id(): number | null;

  /** The command line the process was invoked with */
  command(): string;

  /** Whether the process is still running */
  running(): boolean;

  /** Send a signal to the running process */
  signal(signal: ProcessSignal): InvokedProcess;

  /** Everything captured on stdout so far */
  output(): string;

  /** Everything captured on stderr so far */
  errorOutput(): string;

  /** Stdout written since this method was last called */
  latestOutput(): string;

  /** Stderr written since this method was last called */
  latestErrorOutput(): string;

  /** Throw a ProcessTimedOutException when the time budget has lapsed */
  ensureNotTimedOut(): void;

  /** Wait for the process to finish */
  wait(handler?: ProcessOutputHandler): Promise<ProcessResult>;

  /** Stop waiting as soon as the handler returns a truthy value */
  waitUntil(handler?: ProcessOutputHandler): Promise<ProcessResult>;
}
