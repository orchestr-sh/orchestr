/**
 * Sleep Class
 *
 * A TypeScript port of `Illuminate\Support\Sleep`: describe a delay as an
 * expression, then either really wait for it or fake sleeping so tests record the
 * requested durations and assert on them instead of burning wall-clock time.
 *
 * PHP performs the sleep in `__destruct()`. JavaScript has no deterministic
 * destructor hook, so a `Sleep` instance is a thenable: awaiting it (or calling
 * `then()` / `perform()`) runs the sleep, while the unit methods only build the
 * duration up - exactly Laravel's `Sleep::for(1)->second()->and(500)->milliseconds()`
 * chain.
 *
 * Durations are stored in microseconds, the unit Laravel's intervals cascade in.
 *
 * @example
 * ```typescript
 * await Sleep.for(250).milliseconds(); // really waits a quarter second
 * await Sleep.usleep(1_500); // 1.5 ms
 *
 * Sleep.fake();
 *
 * await Sleep.for(1).seconds().and(500).milliseconds(); // recorded, no waiting
 *
 * Sleep.assertSleptTimes(1);
 * Sleep.assertSlept(1_500_000); // microseconds
 * Sleep.assertSequence([Sleep.for(1).seconds().and(500).milliseconds()]);
 *
 * Sleep.fake(false); // back to real sleeping
 * ```
 *
 * Laravel: Illuminate\Support\Sleep
 */

import { Macroable } from './Traits/Macroable';

/** A duration expressed in whichever units are natural for the caller */
export interface SleepInterval {
  years?: number;
  months?: number;
  weeks?: number;
  days?: number;
  hours?: number;
  minutes?: number;
  seconds?: number;
  milliseconds?: number;
  microseconds?: number;
}

/** Anything that can express a duration: a pending count or a full interval */
export type SleepDurationLike = number | SleepInterval;

/** How many microseconds each unit covers */
const MICROS: Record<keyof Required<SleepInterval>, number> = {
  years: 365 * 24 * 60 * 60 * 1_000_000,
  months: 30 * 24 * 60 * 60 * 1_000_000,
  weeks: 7 * 24 * 60 * 60 * 1_000_000,
  days: 24 * 60 * 60 * 1_000_000,
  hours: 60 * 60 * 1_000_000,
  minutes: 60 * 1_000_000,
  seconds: 1_000_000,
  milliseconds: 1_000,
  microseconds: 1,
};

/** Units largest first, for cascading a duration into readable text */
const UNITS = Object.keys(MICROS) as Array<keyof Required<SleepInterval>>;

/** Anything an assertion can expect a recorded sleep against */
export type SleepExpectation = Sleep | number | ((sleep: Sleep) => boolean);

/**
 * The read-only view of a sleep handed to `then()` callbacks
 *
 * Naming the parameter structurally keeps `Sleep`'s `then()` signature from
 * referring to `Sleep` itself, which is what makes an instance awaitable.
 */
export interface SleepLike {
  /** The total duration to sleep, in microseconds */
  readonly duration: number;

  /** The duration in whole microseconds */
  readonly totalMicroseconds: number;

  /** The duration in milliseconds */
  readonly totalMilliseconds: number;

  /** The duration in seconds */
  readonly totalSeconds: number;

  /** Whether two sleeps cover the same duration */
  equalTo(other: SleepLike | number): boolean;

  /** A cascaded, human readable form of the duration */
  forHumans(): string;
}

export class Sleep extends Macroable implements SleepLike {
  /** The fake sleep callbacks registered through `whenFakingSleep()` */
  public static fakeSleepCallbacks: Array<(duration: Sleep) => void> = [];

  /** Whether sleeping should be recorded instead of performed */
  protected static faked: boolean = false;

  /** The sequence of sleep durations encountered while faking */
  protected static recorded: Sleep[] = [];

  /** The total duration to sleep, in microseconds */
  public duration: number = 0;

  /** The pending duration still waiting for a unit */
  protected pending: number | null = null;

  /** Whether this instance should actually sleep */
  protected shouldSleep: boolean = true;

  /** Whether the sleep has already been performed (`then()` guards re-runs) */
  protected slept: boolean = false;

  /** The callback deciding whether to keep sleeping */
  protected whileCallback?: () => boolean | Promise<boolean>;

  /**
   * Create a new sleep instance
   * Laravel: Sleep::__construct()
   */
  constructor(duration: SleepDurationLike) {
    super();

    if (typeof duration === 'number') {
      this.pending = duration;
    } else {
      const micros = Sleep.intervalMicros(duration);

      this.duration = micros < 0 ? 0 : micros;
    }
  }

  /**
   * Sleep for the given duration
   * Laravel: Sleep::for()
   *
   * A plain number is a *pending* value which, like Laravel, needs a unit before
   * the instance can sleep. An interval object is already complete.
   */
  static for(duration: SleepDurationLike): Sleep {
    return new this(duration);
  }

  /**
   * Sleep until the given timestamp
   * Laravel: Sleep::until()
   */
  static until(timestamp: Date | number | string): Sleep {
    const target = timestamp instanceof Date ? timestamp.getTime() : new Date(timestamp as string | number).getTime();

    if (Number.isNaN(target)) {
      throw new Error(`Unable to interpret [${String(timestamp)}] as a moment in time.`);
    }

    // Negative targets mean "no time left", matching Laravel's clamped interval.
    return new this({ microseconds: Math.max(0, target - Date.now()) * 1000 });
  }

  /**
   * Sleep for the given number of microseconds
   * Laravel: Sleep::usleep()
   */
  static usleep(microseconds: number): Sleep {
    return new this(microseconds).microseconds();
  }

  /**
   * Sleep for the given number of seconds
   * Laravel: Sleep::sleep()
   */
  static sleep(seconds: number): Sleep {
    return new this(seconds).seconds();
  }

  /**
   * The total microseconds an interval covers
   */
  protected static intervalMicros(interval: SleepInterval): number {
    let total = 0;

    for (const unit of UNITS) {
      total += (interval[unit] ?? 0) * MICROS[unit];
    }

    return total;
  }

  /**
   * Resolve the pending duration into the next unit
   * Laravel: Sleep::pullPending()
   */
  protected pullPending(unit: keyof Required<SleepInterval>): this {
    if (this.pending === null) {
      this.shouldSleep = false;

      throw new Error('No duration specified.');
    }

    const amount = this.pending < 0 ? 0 : this.pending;

    this.pending = null;
    this.duration += amount * MICROS[unit];

    return this;
  }

  /** Laravel: Sleep::minutes() */
  minutes(): this {
    return this.pullPending('minutes');
  }

  /** Laravel: Sleep::minute() */
  minute(): this {
    return this.minutes();
  }

  /** Laravel: Sleep::seconds() */
  seconds(): this {
    return this.pullPending('seconds');
  }

  /** Laravel: Sleep::second() */
  second(): this {
    return this.seconds();
  }

  /** Laravel: Sleep::milliseconds() */
  milliseconds(): this {
    return this.pullPending('milliseconds');
  }

  /** Laravel: Sleep::millisecond() */
  millisecond(): this {
    return this.milliseconds();
  }

  /** Laravel: Sleep::microseconds() */
  microseconds(): this {
    return this.pullPending('microseconds');
  }

  /** Laravel: Sleep::microsecond() */
  microsecond(): this {
    return this.microseconds();
  }

  /**
   * Add additional time to sleep for
   * Laravel: Sleep::and()
   */
  and(duration: number): this {
    this.pending = duration;

    return this;
  }

  /**
   * Sleep while a given callback returns true
   * Laravel: Sleep::while()
   */
  while(callback: () => boolean | Promise<boolean>): this {
    this.whileCallback = callback;

    return this;
  }

  /**
   * Only sleep when the given condition is true
   * Laravel: Sleep::when()
   */
  when(condition: boolean | ((sleep: Sleep) => boolean)): this {
    this.shouldSleep = Boolean(typeof condition === 'function' ? condition(this) : condition);

    return this;
  }

  /**
   * Don't sleep when the given condition is true
   * Laravel: Sleep::unless()
   */
  unless(condition: boolean | ((sleep: Sleep) => boolean)): this {
    return this.when(!(typeof condition === 'function' ? condition(this) : condition));
  }

  /**
   * Perform the sleep, then return the callback's result
   * Laravel: Sleep::then()
   *
   * A second argument means the promise protocol is driving this call (`await`
   * hands in both handlers), in which case the instance settles to `undefined`
   * instead of resolving to itself - resolving to a thenable would loop.
   *
   * The return types stay concrete (rather than generic over the callback) so
   * awaiting a `Sleep` does not have to resolve a self-referential type.
   */
  then(callback: (sleep: SleepLike) => any): Promise<any>;
  then(): Promise<void>;
  then(callback: ((sleep: SleepLike) => any) | undefined, onRejected: unknown): Promise<void>;
  then(callback?: (sleep: SleepLike) => any, onRejected?: unknown): Promise<any> {
    // Under the promise protocol the first two arguments are the settle handlers,
    // so they must be invoked and the instance must never resolve to itself.
    if (typeof onRejected === 'function') {
      return this.perform().then(
        () => (typeof callback === 'function' ? callback(undefined as any) : undefined),
        (error) => (typeof onRejected === 'function' ? (onRejected as (e: unknown) => unknown)(error) : undefined)
      );
    }

    return this.perform().then(() => (callback === undefined ? undefined : callback(this)));
  }

  /**
   * Run the sleep now
   * Laravel: Sleep::goodnight()
   *
   * A unit never consumed (`Sleep.for(5)`) is the "Unknown duration unit." case
   * Laravel raises when the object is destroyed. Faked sleeps are recorded even at
   * zero duration, so `assertInsomniac()` can see them.
   */
  async perform(): Promise<void> {
    if (this.slept || !this.shouldSleep) {
      return;
    }

    this.slept = true;

    if (this.pending !== null) {
      throw new Error('Unknown duration unit.');
    }

    if (Sleep.faked) {
      Sleep.recorded.push(this);

      for (const callback of [...Sleep.fakeSleepCallbacks]) {
        callback(this);
      }

      return;
    }

    do {
      await delay(this.duration);
    } while (this.whileCallback !== undefined && (await this.whileCallback()));
  }

  /**
   * Stay awake and capture any attempts to sleep
   * Laravel: Sleep::fake()
   */
  static fake(value: boolean = true): void {
    Sleep.faked = value;
    Sleep.recorded = [];
    Sleep.fakeSleepCallbacks = [];
  }

  /**
   * Whether sleeping is currently faked
   */
  static isFaked(): boolean {
    return Sleep.faked;
  }

  /**
   * The durations recorded while faking, oldest first
   * Laravel: Sleep::$sequence
   */
  static sequence(): Sleep[] {
    return [...Sleep.recorded];
  }

  /**
   * Assert a given amount of sleeping occurred a specific number of times
   * Laravel: Sleep::assertSlept()
   *
   * The expectation is a duration in microseconds or a callback inspecting each
   * recorded sleep.
   */
  static assertSlept(expected: number | ((sleep: Sleep) => boolean), times: number = 1): void {
    const matches = Sleep.recorded.filter((sleep) =>
      typeof expected === 'function' ? Boolean(expected(sleep)) : sleep.duration === expected
    );

    if (matches.length !== times) {
      throw new Error(
        `The expected sleep was found [${matches.length}] times instead of [${times}]. ` +
          `Slept: ${Sleep.describeRecorded()}`
      );
    }
  }

  /**
   * Assert sleeping occurred a given number of times
   * Laravel: Sleep::assertSleptTimes()
   */
  static assertSleptTimes(expected: number): void {
    const count = Sleep.recorded.length;

    if (count !== expected) {
      throw new Error(`Expected [${expected}] sleeps but found [${count}]. Slept: ${Sleep.describeRecorded()}`);
    }
  }

  /**
   * Assert the given sleep sequence was encountered
   * Laravel: Sleep::assertSequence()
   *
   * `null` entries act as wildcards, matching whatever was recorded at that
   * position.
   */
  static assertSequence(sequence: Array<SleepExpectation | null>): void {
    Sleep.assertSleptTimes(sequence.length);

    sequence.forEach((expected, index) => {
      if (expected === null) {
        return;
      }

      const actual = Sleep.recorded[index];

      if (typeof expected === 'function') {
        if (!expected(actual)) {
          throw new Error(
            `Expected a different sleep duration at [${index}] but actually slept for [${actual.forHumans()}].`
          );
        }

        return;
      }

      const micros = typeof expected === 'number' ? expected : expected.duration;

      if (micros !== actual.duration) {
        throw new Error(
          `Expected sleep duration of [${Sleep.describeMicros(micros)}] but actually slept for [${actual.forHumans()}].`
        );
      }
    });
  }

  /**
   * Assert that no sleeping occurred
   * Laravel: Sleep::assertNeverSlept()
   */
  static assertNeverSlept(): void {
    Sleep.assertSleptTimes(0);
  }

  /**
   * Assert that nothing was slept
   * Laravel: Sleep::assertInsomniac()
   */
  static assertInsomniac(): void {
    for (const duration of Sleep.recorded) {
      if (duration.duration !== 0) {
        throw new Error(`Unexpected sleep duration of [${duration.forHumans()}] found.`);
      }
    }
  }

  /**
   * Register a callback invoked whenever a faked sleep is recorded
   * Laravel: Sleep::whenFakingSleep()
   */
  static whenFakingSleep(callback: (duration: Sleep) => void): void {
    Sleep.fakeSleepCallbacks.push(callback);
  }

  /**
   * The duration in whole microseconds
   */
  get totalMicroseconds(): number {
    return this.duration;
  }

  /**
   * The duration in milliseconds
   */
  get totalMilliseconds(): number {
    return this.duration / 1000;
  }

  /**
   * The duration in seconds
   */
  get totalSeconds(): number {
    return this.duration / 1_000_000;
  }

  /**
   * Whether two sleeps cover the same duration
   * Laravel: `$expected->duration->equalTo($actual)`
   */
  equalTo(other: SleepLike | number): boolean {
    return this.duration === (typeof other === 'number' ? other : other.duration);
  }

  /**
   * A cascaded, human readable form of the duration
   * Laravel: CarbonInterval::cascade()->forHumans()
   */
  forHumans(): string {
    return Sleep.describeMicros(this.duration);
  }

  /**
   * The duration, spelled out
   */
  toString(): string {
    return this.forHumans();
  }

  /**
   * Cascade microseconds into unit words, largest unit first
   */
  protected static describeMicros(microseconds: number): string {
    if (microseconds === 0) {
      return '0 microseconds';
    }

    const parts: string[] = [];

    for (const unit of UNITS) {
      const size = MICROS[unit];

      if (microseconds < size) {
        continue;
      }

      const count = Math.floor(microseconds / size);

      microseconds -= count * size;
      parts.push(`${count} ${count === 1 ? unit.replace(/s$/, '') : unit}`);
    }

    return parts.join(' ');
  }

  /**
   * The recorded durations, formatted for assertion messages
   */
  protected static describeRecorded(): string {
    if (Sleep.recorded.length === 0) {
      return 'nothing';
    }

    return `[${Sleep.recorded.map((sleep) => sleep.forHumans()).join(', ')}]`;
  }
}

/**
 * Wait for a number of microseconds, rounded up to the timer resolution
 */
function delay(microseconds: number): Promise<void> {
  const ms = microseconds / 1000;

  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve) => setTimeout(resolve, ms));
}
