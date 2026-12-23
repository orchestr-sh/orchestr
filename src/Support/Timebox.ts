/**
 * Timebox Class
 *
 * A TypeScript port of `Illuminate\Support\Timebox`: run a callback inside a
 * duration budget and let the work inside decide when enough is enough.
 *
 * Laravel only pads short callbacks up to the given microsecond minimum and stops
 * padding once `returnEarly()` is called. Because JavaScript cannot interrupt a
 * running function, the port adds the cooperative half of the same idea: a box
 * reports `elapsed`, `remaining` and `timedOut` so loops can bail out on their own,
 * and `return(value)` lets the work settle `call()` immediately with a result
 * without killing anything that is still in flight.
 *
 * @example
 * ```typescript
 * const box = new Timebox(5_000); // five milliseconds
 *
 * const hits = await box.call(async (t) => {
 *   const results: string[] = [];
 *
 *   while (!t.timedOut && results.length < 10) {
 *     results.push(await fetchNext());
 *   }
 *
 *   return results;
 * });
 *
 * box.elapsed; // microseconds spent
 * box.remaining; // 0 once the budget is gone
 *
 * // Return before the budget: nothing is padded, the pending work is left alone
 * await box.call((t) => {
 *   t.return('good enough');
 * });
 * ```
 *
 * Laravel: Illuminate\Support\Timebox
 */

import { Sleep } from './Sleep';

/** What a running `call()` settles to */
interface Outcome {
  /** Whether the box was returned from before the callback finished */
  early: boolean;

  /** The value the callback resolved to */
  value?: any;

  /** Whether the callback threw */
  failed?: boolean;

  /** The error the callback rejected with */
  error?: unknown;
}

export class Timebox {
  /** Whether the timebox is allowed to return early */
  public earlyReturn: boolean = false;

  /** The duration budget in microseconds */
  public duration: number = 0;

  /** Whether `return()` was called, ending the box cooperatively */
  public returned: boolean = false;

  /** The value handed to `return()`, which `call()` then resolves to */
  public returnValue: any = undefined;

  /** Monotonic microsecond stamp of the current run, -1 before the first one */
  protected startedAt: number = -1;

  /** Stamp taken when the run ended, so elapsed/remaining stay readable */
  protected finishedAt: number | null = null;

  /** Settles `call()` while the callback is still running */
  protected earlyResolve?: (outcome: Outcome) => void;

  /**
   * Create a new timebox
   *
   * Laravel's Timebox takes no budget and receives one per `call()`; a constructor
   * budget here lets a box be reused while still reporting elapsed time.
   */
  constructor(microseconds?: number) {
    if (microseconds !== undefined) {
      this.duration = microseconds;
    }
  }

  /**
   * Invoke the given callback within the specified timebox minimum
   * Laravel: Timebox::call()
   *
   * The callback runs with this timebox as its argument. Its own return value is
   * what `call()` resolves to, unless the callback settled the box through
   * `return()` first - then that verdict wins and the pending work is left to run
   * on its own.
   */
  async call<TResult = any>(
    callback: (timebox: Timebox) => TResult | Promise<TResult>,
    microseconds?: number
  ): Promise<TResult> {
    const budget = microseconds ?? this.duration;

    this.duration = budget;
    this.startedAt = now();
    this.finishedAt = null;
    this.returned = false;
    this.returnValue = undefined;

    try {
      const early = new Promise<Outcome>((resolve) => {
        this.earlyResolve = resolve;
      });

      const running = (async () => await callback(this))().then(
        (value): Outcome => ({ early: false, value }),
        (error): Outcome => ({ early: false, failed: true, error })
      );

      const outcome = await Promise.race([running, early]);

      this.earlyResolve = undefined;

      if (outcome.failed && !outcome.early) {
        if (!this.earlyReturn) {
          await this.pad(budget);
        }

        throw outcome.error;
      }

      if (!this.returned && !this.earlyReturn) {
        await this.pad(budget);
      }

      return (outcome.early ? this.returnValue : outcome.value) as TResult;
    } finally {
      this.earlyResolve = undefined;
      this.finishedAt = now();
    }
  }

  /**
   * End the box with a value, without waiting for the callback to finish
   *
   * Cooperative by design: whatever the callback is still doing keeps running, the
   * process is never killed - only `call()` stops waiting for it.
   */
  return(value?: any): this {
    const resolve = this.earlyResolve;

    this.returned = true;
    this.returnValue = value;
    this.earlyResolve = undefined;
    this.earlyReturn = true;

    // A synchronous callback has nothing to interrupt yet, so the box just
    // remembers the verdict and `call()` hands it back.
    if (resolve !== undefined) {
      resolve({ early: true, value });
    }

    return this;
  }

  /**
   * Indicate that the timebox can return early
   * Laravel: Timebox::returnEarly()
   */
  returnEarly(): this {
    this.earlyReturn = true;

    return this;
  }

  /**
   * Indicate that the timebox cannot return early
   * Laravel: Timebox::dontReturnEarly()
   */
  dontReturnEarly(): this {
    this.earlyReturn = false;

    return this;
  }

  /**
   * Microseconds spent inside the box so far
   *
   * Live while `call()` runs, frozen at the moment the run ended.
   */
  get elapsed(): number {
    if (this.startedAt < 0) {
      return 0;
    }

    return Math.max(0, (this.finishedAt ?? now()) - this.startedAt);
  }

  /**
   * Microseconds left in the budget
   */
  get remaining(): number {
    return Math.max(0, this.duration - this.elapsed);
  }

  /**
   * Whether the budget has been used up
   */
  get timedOut(): boolean {
    return this.duration > 0 && this.elapsed >= this.duration;
  }

  /**
   * Invoke a callback within a timebox of the given microseconds
   * Laravel: (new Timebox)->call($callback, $microseconds)
   */
  static async call<TResult = any>(
    callback: (timebox: Timebox) => TResult | Promise<TResult>,
    microseconds: number
  ): Promise<TResult> {
    return new Timebox(microseconds).call(callback, microseconds);
  }

  /**
   * Sleep the remainder of the budget, the way Laravel keeps a timebox from
   * returning before its minimum.
   *
   * Timers land a little early, so the remainder is re-measured until the budget is
   * met; a faked sleep does not move the clock, so it pads exactly once.
   */
  protected async pad(microseconds: number): Promise<void> {
    const passes = Sleep.isFaked() ? 1 : 8;

    for (let pass = 0; pass < passes && this.elapsed < microseconds; pass++) {
      await Sleep.usleep(Math.max(0, Math.floor(microseconds - this.elapsed)));
    }
  }
}

/**
 * Monotonic microseconds
 */
function now(): number {
  return performance.now() * 1000;
}
