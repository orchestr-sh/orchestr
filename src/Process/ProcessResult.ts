/**
 * ProcessResult
 *
 * Immutable snapshot of a finished process: the command line, the exit
 * status, and everything the streams captured. Mirrors
 * Illuminate\Process\ProcessResult; `throw`/`throwIf` hand back the
 * result unchanged on success and raise a result-aware
 * ProcessFailedException otherwise.
 */

import type { InvokedProcess as InvokedProcessContract } from './Contracts/InvokedProcess';
import type { ProcessFailureCallback, ProcessResult as ProcessResultContract } from './Contracts/ProcessResult';
import { ProcessFailedException } from './Exceptions/ProcessFailedException';

export interface ProcessResultSnapshot {
  /** The command line that ran, escaped for display */
  command: string;

  /** Final exit code, or null when the process never produced one */
  exitCode: number | null;

  /** Captured stdout (empty for quiet runs) */
  output: string;

  /** Captured stderr (empty for quiet runs) */
  errorOutput: string;

  /** The invoked process behind this result, when one exists */
  process?: InvokedProcessContract;
}

export class ProcessResult implements ProcessResultContract {
  constructor(protected readonly snapshot: ProcessResultSnapshot) {}

  /**
   * Get the original command executed by the process
   */
  command(): string {
    return this.snapshot.command;
  }

  /**
   * The invoked process this result was captured from
   */
  process(): InvokedProcessContract | undefined {
    return this.snapshot.process;
  }

  /**
   * Determine if the process was successful
   */
  successful(): boolean {
    return this.snapshot.exitCode === 0;
  }

  /**
   * Determine if the process failed
   */
  failed(): boolean {
    return !this.successful();
  }

  /**
   * Get the exit code of the process
   */
  exitCode(): number | null {
    return this.snapshot.exitCode;
  }

  /**
   * Get the standard output of the process
   */
  output(): string {
    return this.snapshot.output;
  }

  /**
   * Determine if the output contains the given string
   */
  seeInOutput(needle: string): boolean {
    return this.output().includes(needle);
  }

  /**
   * Get the error output of the process
   */
  errorOutput(): string {
    return this.snapshot.errorOutput;
  }

  /**
   * Determine if the error output contains the given string
   */
  seeInErrorOutput(needle: string): boolean {
    return this.errorOutput().includes(needle);
  }

  /**
   * Throw an exception if the process failed
   *
   * The result is returned untouched when the process succeeded; the
   * optional callback sees the result and the exception right before it
   * is thrown, exactly like Laravel's `throw($callback)`.
   */
  throw(callback?: ProcessFailureCallback): this {
    if (this.successful()) {
      return this;
    }

    const exception = new ProcessFailedException(this);

    if (callback) {
      callback(this, exception);
    }

    throw exception;
  }

  /**
   * Throw an exception if the process failed and the given condition is true
   */
  throwIf(condition: boolean, callback?: ProcessFailureCallback): this {
    if (condition) {
      return this.throw(callback);
    }

    return this;
  }
}
