/**
 * FakeProcessResult
 *
 * A canned answer for a faked process: exit code, stdout and stderr, with
 * no child ever spawned. Mirrors Illuminate\Process\FakeProcessResult,
 * including its output normalisation - strings and lists of lines always
 * end in a single newline, empty payloads stay empty, and re-assigning the
 * command (withCommand) re-normalises, exactly like Laravel does.
 *
 * Since JS gives properties and methods one namespace, Laravel's public
 * `$command` / `$exitCode` fields are reached through command() /
 * exitCode() here, and the fluent builders take constructor arguments.
 *
 * @example
 * ```typescript
 * Process.fake({ 'git *': Process.result('committed', 'warning: untracked', 0) });
 *
 * const result = await Process.run('git commit -m "init"');
 * result.output(); // 'committed\n'
 * ```
 */

import type { InvokedProcess as InvokedProcessContract } from './Contracts/InvokedProcess';
import type { ProcessFailureCallback, ProcessResult as ProcessResultContract } from './Contracts/ProcessResult';
import { ProcessFailedException } from './Exceptions/ProcessFailedException';

/** Output payload accepted by the fakes: one blob, or a list of lines */
export type FakeProcessOutput = string | string[];

export class FakeProcessResult implements ProcessResultContract {
  /**
   * The invoked process handle this result was predicted from, when the
   * fake knows one (Laravel's results carry no handle; the concrete
   * ProcessResult here does, so fakes expose the same accessor).
   */
  protected readonly handle?: InvokedProcessContract;

  protected readonly normalizedOutput: string;

  protected readonly normalizedErrorOutput: string;

  /**
   * Create a new fake process result instance.
   *
   * Laravel's positional signature: command, exit code, stdout, stderr.
   */
  constructor(
    protected readonly fakeCommand: string = '',
    protected readonly fakeExitCode: number = 0,
    output: FakeProcessOutput = '',
    errorOutput: FakeProcessOutput = '',
    handle?: InvokedProcessContract
  ) {
    this.normalizedOutput = normalizeFakeOutput(output);
    this.normalizedErrorOutput = normalizeFakeOutput(errorOutput);
    this.handle = handle;
  }

  /**
   * Get the original command executed by the process
   */
  command(): string {
    return this.fakeCommand;
  }

  /**
   * The fake invoked process this result belongs to, when there is one
   */
  process(): InvokedProcessContract | undefined {
    return this.handle;
  }

  /**
   * Create a new fake process result with the given command
   */
  withCommand(command: string): this {
    return this.clone(command, this.handle);
  }

  /**
   * Determine if the process was successful
   */
  successful(): boolean {
    return this.fakeExitCode === 0;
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
  exitCode(): number {
    return this.fakeExitCode;
  }

  /**
   * Get the standard output of the process
   */
  output(): string {
    return this.normalizedOutput;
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
    return this.normalizedErrorOutput;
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
   * Successful results are handed back untouched, and the callback sees
   * the result plus the exception before it is raised - Laravel's
   * `throw(fn ($result, $exception) => ...)`.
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

  /**
   * Rebuild the result with another command/handle pair. Output goes
   * through normalisation again, which is what makes Laravel's
   * `withCommand()` guarantee the trailing newline.
   */
  protected clone(command: string, handle?: InvokedProcessContract): this {
    const Ctor = this.constructor as new (
      command: string,
      exitCode: number,
      output: string,
      errorOutput: string,
      handle?: InvokedProcessContract
    ) => this;

    return new Ctor(command, this.fakeExitCode, this.normalizedOutput, this.normalizedErrorOutput, handle);
  }
}

/**
 * Laravel's FakeProcessResult::normalizeOutput: nothing stays nothing,
 * every other payload ends in exactly one newline (an empty line inside a
 * list survives as a bare "\n").
 */
function normalizeFakeOutput(output: FakeProcessOutput | null | undefined): string {
  if (isFakeOutputEmpty(output)) {
    return '';
  }

  if (typeof output === 'string') {
    return rtrimNewlines(output) + '\n';
  }

  const joined = (output as string[]).map((line) => rtrimNewlines(String(line)) + '\n').join('');

  return rtrimNewlines(joined);
}

/**
 * PHP's empty() for the output payloads the fakes accept: '', '0', null,
 * undefined and [] are all "no output".
 */
function isFakeOutputEmpty(output: FakeProcessOutput | null | undefined): boolean {
  if (output === null || output === undefined || output === '' || output === '0') {
    return true;
  }

  return Array.isArray(output) && output.length === 0;
}

function rtrimNewlines(value: string): string {
  return value.replace(/\n+$/, '');
}
