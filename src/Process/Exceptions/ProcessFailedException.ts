/**
 * ProcessFailedException
 *
 * Thrown by ProcessResult::throw()/throwIf() when a process exited with a
 * non-zero code. Carries the failing result so callers (and Laravel's
 * exception handler integrations) can inspect command, streams and exit
 * code. Mirrors Illuminate\Process\Exceptions\ProcessFailedException.
 */

import type { ProcessResult } from '../Contracts/ProcessResult';

export class ProcessFailedException extends Error {
  /**
   * The failed process result
   */
  readonly result: ProcessResult;

  constructor(result: ProcessResult) {
    super(buildFailureMessage(result));

    this.name = 'ProcessFailedException';
    this.result = result;
  }
}

/**
 * Same composition as Laravel's exception: the command line, the exit
 * code, and whichever streams actually captured something.
 */
function buildFailureMessage(result: ProcessResult): string {
  let error = `The command "${result.command()}" failed.` + `\n\nExit Code: ${result.exitCode() ?? ''}`;

  const output = result.output();

  if (output !== '') {
    error += `\n\nOutput:\n================\n${output}`;
  }

  const errorOutput = result.errorOutput();

  if (errorOutput !== '') {
    error += `\n\nError Output:\n================\n${errorOutput}`;
  }

  return error;
}
