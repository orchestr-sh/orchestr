/**
 * ProcessPoolResults
 *
 * The keyed result set an invoked pool resolves to. Mirrors
 * Illuminate\Process\ProcessPoolResults: pool results stay addressable
 * under the keys they were declared with (numeric positions for plain
 * command lists, strings for `as('name')` entries), `successful()` /
 * `failed()` summarise the whole run, and the set iterates in the
 * declaration order the commands were registered in.
 */

import type { ProcessResult as ProcessResultContract } from './Contracts/ProcessResult';
import type { PoolKey } from './Pool';

export class ProcessPoolResults implements Iterable<[PoolKey, ProcessResultContract]> {
  constructor(protected readonly results: Map<PoolKey, ProcessResultContract>) {}

  /**
   * Determine if all of the processes in the pool were successful.
   */
  successful(): boolean {
    for (const result of this.results.values()) {
      if (result.failed()) {
        return false;
      }
    }

    return true;
  }

  /**
   * Determine if any of the processes in the pool failed.
   */
  failed(): boolean {
    return !this.successful();
  }

  /**
   * Get the result registered under the given key. Numeric and string
   * forms of the same key resolve interchangeably.
   */
  get(key: PoolKey): ProcessResultContract | undefined {
    if (this.results.has(key)) {
      return this.results.get(key);
    }

    const stringified = String(key);

    if (this.results.has(stringified)) {
      return this.results.get(stringified);
    }

    const numeric = Number(key);

    return Number.isInteger(numeric) ? this.results.get(numeric) : undefined;
  }

  /**
   * Determine whether a result was registered under the given key.
   */
  has(key: PoolKey): boolean {
    return this.get(key) !== undefined;
  }

  /**
   * The results as a plain object keyed by the original keys.
   */
  all(): Record<string, ProcessResultContract> {
    const results: Record<string, ProcessResultContract> = {};

    for (const [key, result] of this.results) {
      results[String(key)] = result;
    }

    return results;
  }

  /**
   * The declared keys, in registration order.
   */
  keys(): PoolKey[] {
    return [...this.results.keys()];
  }

  /**
   * The results, in registration order.
   */
  values(): ProcessResultContract[] {
    return [...this.results.values()];
  }

  /**
   * Get the total number of results.
   */
  count(): number {
    return this.results.size;
  }

  /**
   * Iterate the pool results as [key, result] pairs, Laravel's foreach
   * over the ArrayAccess object.
   */
  [Symbol.iterator](): Iterator<[PoolKey, ProcessResultContract]> {
    return this.results[Symbol.iterator]();
  }
}
