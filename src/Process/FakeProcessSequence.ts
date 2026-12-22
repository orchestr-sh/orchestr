/**
 * FakeProcessSequence
 *
 * An ordered script of fakes for one command pattern: each matching
 * invocation takes the next result or lifecycle description, and an
 * exhausted sequence either answers with a default (`whenEmpty`) or fails
 * loudly. Mirrors Illuminate\Process\FakeProcessSequence.
 *
 * Laravel advances one shared cursor per sequence object. Because a
 * sequence here is driven by the factory's fake table, state is kept per
 * registered command pattern: registering the same sequence under two
 * patterns gives each pattern its own position, and re-registering a
 * pattern (a second `fake()` call) rewinds it so tests stay isolated.
 *
 * @example
 * ```typescript
 * Process.fake({
 *   'git push *': Process.sequence()
 *     .push(Process.result('', '', 1))      // first push fails
 *     .push('Everything up-to-date'),       // the retry succeeds
 * });
 * ```
 */

import type { ProcessResult as ProcessResultContract } from './Contracts/ProcessResult';
import { FakeProcessDescription } from './FakeProcessDescription';
import { FakeProcessResult } from './FakeProcessResult';

/** Anything a sequence may answer with before the factory normalises it */
export type FakeProcessSequenceItem =
  | FakeProcessResult
  | FakeProcessDescription
  | FakeProcessSequence
  | ProcessResultContract
  | Error
  | string
  | string[]
  | number;

/** Fallback values may also be given as thunks, like Laravel's `value()` */
export type FakeProcessEmptyValue = FakeProcessSequenceItem | (() => FakeProcessSequenceItem);

/** Context used when a sequence is advanced outside of a fake table */
export const DEFAULT_SEQUENCE_CONTEXT = '*';

export class FakeProcessSequence {
  /**
   * The queued process results and descriptions
   */
  protected processes: FakeProcessSequenceItem[];

  /**
   * Whether running out of entries throws instead of answering a default
   */
  protected failWhenEmpty = true;

  /**
   * The answer given once the sequence is empty, when not failing
   */
  protected emptyProcess?: FakeProcessEmptyValue;

  /**
   * How far each registered command pattern has advanced
   */
  protected readonly cursors = new Map<string, number>();

  constructor(processes: FakeProcessSequenceItem[] = []) {
    this.processes = [...processes];
  }

  /**
   * Push a new process result, description or shorthand onto the sequence
   */
  push(process: FakeProcessSequenceItem): this {
    this.processes.push(this.toProcessEntry(process));

    return this;
  }

  /**
   * Make the sequence return a default instead of failing once emptied
   */
  whenEmpty(process: FakeProcessEmptyValue): this {
    this.failWhenEmpty = false;

    this.emptyProcess = typeof process === 'function' ? process : this.toProcessEntry(process);

    return this;
  }

  /**
   * Make the sequence return an empty successful result once emptied
   */
  dontFailWhenEmpty(): this {
    return this.whenEmpty(new FakeProcessResult());
  }

  /**
   * Whether the given command pattern has consumed every queued entry
   */
  isEmpty(context: string = DEFAULT_SEQUENCE_CONTEXT): boolean {
    return (this.cursors.get(context) ?? 0) >= this.processes.length;
  }

  /**
   * Take the entry queued for the given command pattern, advancing it
   *
   * @throws {Error} when the pattern has consumed everything and the sequence fails when empty
   */
  next(context: string = DEFAULT_SEQUENCE_CONTEXT): FakeProcessSequenceItem {
    const index = this.cursors.get(context) ?? 0;

    if (index >= this.processes.length) {
      if (this.failWhenEmpty) {
        throw new Error('A process was invoked, but the process result sequence is empty.');
      }

      const fallback = this.emptyProcess ?? new FakeProcessResult();

      return typeof fallback === 'function' ? fallback() : fallback;
    }

    this.cursors.set(context, index + 1);

    return this.processes[index];
  }

  /**
   * Rewind every command pattern back to the start of the sequence
   */
  reset(): this {
    this.cursors.clear();

    return this;
  }

  /**
   * Laravel's FakeProcessSequence::toProcessResult - shorthand payloads
   * become results, everything else is kept for the factory to resolve.
   */
  protected toProcessEntry(process: FakeProcessSequenceItem): FakeProcessSequenceItem {
    return typeof process === 'string' || Array.isArray(process) ? new FakeProcessResult('', 0, process) : process;
  }
}
