/**
 * FakeProcessDescription
 *
 * The asynchronous half of process faking: instead of one canned result it
 * scripts a whole lifecycle - a process id, staged stdout/stderr lines,
 * how many times `running()` should answer true, and the exit code the
 * process eventually reports. Mirrors
 * Illuminate\Process\FakeProcessDescription.
 *
 * Nothing here spawns a child or sleeps: the described lines are released
 * one per `running()` call (or all at once by `wait()`), so tests stay
 * deterministic and instant.
 *
 * @example
 * ```typescript
 * Process.fake({
 *   'deploy *': Process.describe()
 *     .output('building')
 *     .output('uploading')
 *     .runsFor(2)
 *     .exitCode(0),
 * });
 * ```
 */

import type { InvokedProcess as InvokedProcessContract, ProcessOutputStream } from './Contracts/InvokedProcess';
import { FakeProcessResult } from './FakeProcessResult';

/** One described chunk of output, in the order it was written */
export interface FakeProcessOutputChunk {
  type: ProcessOutputStream;
  buffer: string;
}

export class FakeProcessDescription {
  /**
   * The process id reported while the fake runs (Laravel's 1000 default,
   * since there is no real child to own one).
   */
  protected fakeProcessId: number | null = 1000;

  /**
   * All of the process' output, in the order it was described
   */
  protected chunks: FakeProcessOutputChunk[] = [];

  /**
   * The exit code the process reports once it is done
   */
  protected fakeExitCode = 0;

  /**
   * How many times `running()` should answer true
   */
  protected fakeRunIterations = 0;

  /**
   * Specify the process id that should be assigned to the process
   */
  id(processId: number | null): this {
    this.fakeProcessId = processId;

    return this;
  }

  /**
   * Describe a line of standard output
   */
  output(output: string | string[]): this {
    for (const line of Array.isArray(output) ? output : [output]) {
      this.chunks.push({ type: 'out', buffer: rtrimNewline(line) });
    }

    return this;
  }

  /**
   * Describe a line of error output
   */
  errorOutput(output: string | string[]): this {
    for (const line of Array.isArray(output) ? output : [output]) {
      this.chunks.push({ type: 'err', buffer: rtrimNewline(line) });
    }

    return this;
  }

  /**
   * Replace the entire standard output buffer with the given string
   */
  replaceOutput(output: string): this {
    this.chunks = this.chunks.filter((chunk) => chunk.type !== 'out');

    if (output !== '') {
      this.chunks.push({ type: 'out', buffer: rtrimNewline(output) });
    }

    return this;
  }

  /**
   * Replace the entire error output buffer with the given string
   */
  replaceErrorOutput(output: string): this {
    this.chunks = this.chunks.filter((chunk) => chunk.type !== 'err');

    if (output !== '') {
      this.chunks.push({ type: 'err', buffer: rtrimNewline(output) });
    }

    return this;
  }

  /**
   * Specify the process exit code
   */
  exitCode(exitCode: number): this {
    this.fakeExitCode = exitCode;

    return this;
  }

  /**
   * Specify how many times `running()` should answer true
   */
  iterations(iterations: number): this {
    return this.runsFor(iterations);
  }

  /**
   * Specify how many times `running()` should answer true
   */
  runsFor(iterations: number): this {
    this.fakeRunIterations = iterations;

    return this;
  }

  /**
   * The described process id (Laravel's public `$processId`).
   */
  getProcessId(): number | null {
    return this.fakeProcessId;
  }

  /**
   * The described output chunks (Laravel's public `$output`).
   */
  getOutput(): FakeProcessOutputChunk[] {
    return this.chunks;
  }

  /**
   * The described exit code (Laravel's public `$exitCode`).
   */
  getExitCode(): number {
    return this.fakeExitCode;
  }

  /**
   * The described running budget (Laravel's public `$runIterations`).
   */
  getRunIterations(): number {
    return this.fakeRunIterations;
  }

  /**
   * Convert the process description into a process result.
   *
   * The handle is only used so results taken from a fake expose the same
   * `process()` accessor as results taken from a real invocation.
   */
  toProcessResult(command: string, handle?: InvokedProcessContract): FakeProcessResult {
    return new FakeProcessResult(command, this.fakeExitCode, this.resolveOutput(), this.resolveErrorOutput(), handle);
  }

  /**
   * Resolve the standard output as a string
   */
  protected resolveOutput(): string {
    return this.joinChunks('out');
  }

  /**
   * Resolve the error output as a string
   */
  protected resolveErrorOutput(): string {
    return this.joinChunks('err');
  }

  protected joinChunks(type: ProcessOutputStream): string {
    const joined = this.chunks
      .filter((chunk) => chunk.type === type)
      .map((chunk) => chunk.buffer)
      .join('');

    return joined === '' ? '' : rtrimNewline(joined);
  }
}

/**
 * FakeProcessDescription writes every chunk with exactly one trailing
 * newline (an empty line survives as a bare "\n").
 */
function rtrimNewline(value: string): string {
  return value.replace(/\n+$/, '') + '\n';
}
