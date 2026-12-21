/**
 * ProcessResult contract
 *
 * The immutable answer of a finished process: command, status and the
 * captured streams. Mirrors Illuminate\Contracts\Process\ProcessResult.
 *
 * Note: the TS port cannot mirror Laravel's public `$command` / `$timeout`
 * properties alongside same-named methods (JS gives properties and methods
 * one namespace), so fluent setters are methods here and inspection runs
 * through getCommand()/getTimeout()/... on the PendingProcess builder.
 */

/**
 * Callback handed the result and the exception just before a failure is
 * thrown - Laravel's `throw(fn ($result, $exception) => ...)` hook.
 */
export type ProcessFailureCallback = (result: ProcessResult, exception: Error) => void;

export interface ProcessResult {
  /** The command line that was executed */
  command(): string;

  /** Whether the process exited with code 0 */
  successful(): boolean;

  /** Whether the process did not exit with code 0 */
  failed(): boolean;

  /** The exit code, or null when the process never produced one */
  exitCode(): number | null;

  /** Everything the process wrote to stdout */
  output(): string;

  /** Whether stdout contains the given string */
  seeInOutput(needle: string): boolean;

  /** Everything the process wrote to stderr */
  errorOutput(): string;

  /** Whether stderr contains the given string */
  seeInErrorOutput(needle: string): boolean;

  /** Throw a ProcessFailedException unless the process succeeded */
  throw(callback?: ProcessFailureCallback): ProcessResult;

  /** Throw only when the given condition holds */
  throwIf(condition: boolean, callback?: ProcessFailureCallback): ProcessResult;
}
