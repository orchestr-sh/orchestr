/**
 * Benchmark Class
 *
 * A TypeScript port of `Illuminate\Support\Benchmark`: measure how long work takes
 * without the surrounding test or command having to read a clock.
 *
 * `value()` answers "what did this return and how long did it take", `measure()`
 * answers "how long does this take on average over N runs". Both report
 * milliseconds from a monotonic clock, and both have async twins because JavaScript
 * work frequently returns a promise: awaiting inside the callback would otherwise
 * measure the microtask that scheduled it rather than the work itself.
 *
 * @example
 * ```typescript
 * const [result, milliseconds] = Benchmark.value(() => expensive());
 *
 * const [awaited, took] = await Benchmark.valueAsync(async () => await expensive());
 *
 * const averages = await Benchmark.measureAsync(
 *   { first: () => a(), second: () => b() },
 *   10
 * );
 * // { first: 0.42, second: 1.13 }
 * ```
 *
 * Laravel: Illuminate\Support\Benchmark
 */

/** A callback that may hand back a promise */
export type Benchmarkable<T = any> = () => T | Promise<T>;

/** The measured pair Laravel's `Benchmark::value()` returns */
export type BenchmarkResult<T = any> = [value: T, duration: number];

/** One or many callbacks to measure, Laravel's array-of-benchmarkables shape */
export type Benchmarkables = Benchmarkable | Record<string, Benchmarkable> | Benchmarkable[];

/** Monotonic milliseconds, the same clock the rest of Support reads */
function hrtime(): number {
  return performance.now();
}

/**
 * Normalise the accepted benchmarkable shapes into a name-keyed record
 */
function toRecord(benchmarkables: Benchmarkables): Record<string, Benchmarkable> {
  if (typeof benchmarkables === 'function') {
    return { '0': benchmarkables };
  }

  if (Array.isArray(benchmarkables)) {
    return Object.fromEntries(benchmarkables.map((callback, index) => [String(index), callback]));
  }

  return benchmarkables;
}

export class Benchmark {
  /**
   * Measure a callback once and return its value plus the duration in
   * milliseconds
   * Laravel: Benchmark::value()
   *
   * Use `valueAsync()` when the callback returns a promise.
   */
  static value<T>(callback: () => T): BenchmarkResult<T> {
    const start = hrtime();
    const result = callback();

    return [result, hrtime() - start];
  }

  /**
   * Measure an async callback once and return its resolved value plus the
   * duration in milliseconds
   * Laravel: Benchmark::value()
   */
  static async valueAsync<T>(callback: Benchmarkable<T>): Promise<BenchmarkResult<Awaited<T>>> {
    const start = hrtime();
    const result = await callback();

    return [result as Awaited<T>, hrtime() - start];
  }

  /**
   * Measure a callback, or a set of callbacks, over the given number of
   * iterations and return the average milliseconds
   * Laravel: Benchmark::measure()
   *
   * A single callback yields a number, a record yields a record of averages, and an
   * array yields an array - the same shape Laravel returns.
   */
  static measure(benchmarkables: Benchmarkable, iterations?: number): number;
  static measure(benchmarkables: Record<string, Benchmarkable>, iterations?: number): Record<string, number>;
  static measure(benchmarkables: Benchmarkable[], iterations?: number): number[];
  static measure(benchmarkables: Benchmarkables, iterations: number = 1): number | Record<string, number> | number[] {
    const averages = Benchmark.averageSync(toRecord(benchmarkables), iterations);

    if (typeof benchmarkables === 'function') {
      return averages['0'];
    }

    if (Array.isArray(benchmarkables)) {
      return Object.keys(averages).map((key) => averages[key]);
    }

    return averages;
  }

  /**
   * `measure()` for callbacks that return promises
   * Laravel: Benchmark::measure()
   */
  static async measureAsync(benchmarkables: Benchmarkable, iterations?: number): Promise<number>;
  static async measureAsync(
    benchmarkables: Record<string, Benchmarkable>,
    iterations?: number
  ): Promise<Record<string, number>>;
  static async measureAsync(benchmarkables: Benchmarkable[], iterations?: number): Promise<number[]>;
  static async measureAsync(
    benchmarkables: Benchmarkables,
    iterations: number = 1
  ): Promise<number | Record<string, number> | number[]> {
    const averages = await Benchmark.averageAsync(toRecord(benchmarkables), iterations);

    if (typeof benchmarkables === 'function') {
      return averages['0'];
    }

    if (Array.isArray(benchmarkables)) {
      return Object.keys(averages).map((key) => averages[key]);
    }

    return averages;
  }

  /**
   * Run every callback `iterations` times and average the milliseconds each took
   */
  private static averageSync(callbacks: Record<string, Benchmarkable>, iterations: number): Record<string, number> {
    const results: Record<string, number> = {};
    const times = Math.max(1, Math.floor(iterations));

    for (const [key, callback] of Object.entries(callbacks)) {
      let total = 0;

      for (let index = 0; index < times; index++) {
        const start = hrtime();

        callback();

        total += hrtime() - start;
      }

      results[key] = total / times;
    }

    return results;
  }

  /**
   * The async twin of `averageSync()`: each iteration is awaited, so promises
   * measure the work instead of the microtask that scheduled it
   */
  private static async averageAsync(
    callbacks: Record<string, Benchmarkable>,
    iterations: number
  ): Promise<Record<string, number>> {
    const results: Record<string, number> = {};
    const times = Math.max(1, Math.floor(iterations));

    for (const [key, callback] of Object.entries(callbacks)) {
      let total = 0;

      for (let index = 0; index < times; index++) {
        const start = hrtime();

        await callback();

        total += hrtime() - start;
      }

      results[key] = total / times;
    }

    return results;
  }
}
