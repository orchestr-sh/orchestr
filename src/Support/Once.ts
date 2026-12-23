/**
 * Once Class
 *
 * A TypeScript port of `Illuminate\Support\Once`: run a callback at most once and
 * keep handing back that first result, no matter how many times the value is
 * requested afterwards.
 *
 * Laravel keys its memo table by the *call site*, which PHP reads from a
 * backtrace. JavaScript has no equivalent, so the port makes the `Once` instance
 * itself the stable scope: `value()` without a key stores a single result, which
 * is what a per-object memo needs even though callers rebuild a fresh closure on
 * every attempt. An explicit key addresses separate slots on the same instance,
 * and the global `once()` helper keys by callback identity so unrelated call sites
 * never collide.
 *
 * @example
 * ```typescript
 * class Report {
 *   private memo = new Once<string>();
 *
 *   rows(): string {
 *     // The closure is new every call, the instance is not: one run only.
 *     return this.memo.value(() => this.expensive());
 *   }
 * }
 *
 * const once = new Once<number>();
 * let runs = 0;
 *
 * once.value(() => ++runs); // 1
 * once.value(() => ++runs); // 1 - `runs` is still 1
 *
 * once(() => 'a', 'key'); // 'a' - global helper, keyed slot
 * Once.flush(); // tests start from a clean slate
 * ```
 *
 * Laravel: Illuminate\Support\Once
 */

/** A memo slot, so a cached `undefined` still counts as resolved */
interface Slot<T = any> {
  value: T;
}

export class Once<T = any> {
  /** The current globally used instance */
  protected static global: Once | null = null;

  /** Whether once memoisation is enabled at all */
  protected static enabled: boolean = true;

  /** Slots addressed by an explicit key */
  protected keyed: Map<unknown, Slot> = new Map();

  /** The single value captured by an unkeyed call */
  protected single: Slot | null = null;

  /** A callback handed to the constructor, run on the first `value()` */
  protected pending: (() => T) | null = null;

  /**
   * Create a new once instance
   * Laravel: Once::__construct()
   *
   * Passing a callback pre-arms the instance: the callback is not run here, it
   * is resolved the first time `value()` is called.
   */
  constructor(callback?: () => T) {
    if (callback !== undefined) {
      this.pending = callback;
    }
  }

  /**
   * The shared instance backing the `once()` helper
   * Laravel: Once::instance()
   */
  static instance<T = any>(): Once<T> {
    if (Once.global === null) {
      Once.global = new Once<T>();
    }

    return Once.global as Once<T>;
  }

  /**
   * Get the memoised value, running the callback only the first time
   * Laravel: Once::value()
   *
   * @param callback - the work to run at most once
   * @param key - address a separate slot on this instance
   */
  value(callback?: () => T, key?: unknown): T {
    const callable = callback ?? this.pending;

    if (callable === null || callable === undefined) {
      throw new Error('Once requires a callback to resolve its value.');
    }

    if (!Once.enabled) {
      return callable();
    }

    if (key !== undefined) {
      const cached = this.keyed.get(key);

      if (cached !== undefined) {
        return cached.value as T;
      }

      const slot: Slot = { value: callable() };

      this.keyed.set(key, slot);

      return slot.value as T;
    }

    if (this.single === null) {
      this.single = { value: callable() };
    }

    return this.single.value as T;
  }

  /**
   * Whether a value has already been memoised, for the given key or unkeyed
   */
  has(key?: unknown): boolean {
    return key === undefined ? this.single !== null : this.keyed.has(key);
  }

  /**
   * Clear the values memoised by this instance
   */
  forget(): void {
    this.keyed.clear();
    this.single = null;
  }

  /**
   * Re-enable memoisation after `disable()`
   * Laravel: Once::enable()
   */
  static enable(): void {
    Once.enabled = true;
  }

  /**
   * Run every callback immediately, without caching
   * Laravel: Once::disable()
   */
  static disable(): void {
    Once.enabled = false;
  }

  /**
   * Whether once memoisation is active
   */
  static isEnabled(): boolean {
    return Once.enabled;
  }

  /**
   * Drop the global instance so tests start from a clean slate
   * Laravel: Once::flush()
   */
  static flush(): void {
    Once.global = null;
    Once.enabled = true;
  }
}
