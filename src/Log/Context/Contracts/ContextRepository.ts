/**
 * ContextRepository contract
 *
 * The full surface of the log context repository: normal and hidden bags,
 * async scoping, and the dehydration round trip. The `Context` facade, the
 * `context()` helper and every framework integration (logger, queue, HTTP
 * kernel) depend on this interface rather than the concrete `Repository`, so
 * subsystems like Queue and Foundation never import the Log/Context module at
 * runtime - only these types.
 *
 * Laravel: Illuminate\Log\Context\Repository (the class the facade points at;
 * Orchestr extracts the interface so the queue/kernel seams can stay
 * type-only dependencies)
 */

/**
 * What `Repository.dehydrate()` produces: every context value serialized to a
 * JSON string, so the snapshot is safe to embed in a queued job payload.
 * `hydrate()` accepts the same shape (or null).
 *
 * Laravel: the array returned by Repository::dehydrate()
 */
export interface SerializedLogContext {
  data: Record<string, string>;
  hidden: Record<string, string>;
}

/**
 * Payload key the context snapshot rides on inside a serialized job payload.
 * Laravel: the 'illuminate:log:context' key added by Queue::createPayloadUsing
 */
export const LOG_CONTEXT_PAYLOAD_KEY = 'illuminate:log:context';

/**
 * Rescue callback for values that fail to hydrate back from a serialized
 * payload. Receives the failure, the key, the raw stored value and whether the
 * value came from the hidden bag.
 *
 * Laravel: the callable passed to Repository::handleUnserializeExceptionsUsing()
 */
export type HydrationFailureCallback = (error: Error, key: string, value: unknown, hidden: boolean) => unknown;

/**
 * A key, or a bag of keys mapped to values, wherever Laravel's `add()` family
 * accepts both shapes.
 */
export type ContextKeyOrValues = string | Record<string, any>;

export interface ContextRepositoryContract {
  // -------------------------------------------------------------------------
  // Normal bag
  // -------------------------------------------------------------------------

  /** Determine if the given key exists */
  has(key: string): boolean;

  /** Determine if the given key is missing */
  missing(key: string): boolean;

  /** Retrieve all the (non-hidden) context data */
  all(): Record<string, any>;

  /** Retrieve the given key's value */
  get<T = any>(key: string, defaultValue?: T | ((...args: any[]) => T)): T;

  /** Retrieve the given key's value and then forget it */
  pull<T = any>(key: string, defaultValue?: T | ((...args: any[]) => T)): T;

  /** Retrieve only the values of the given keys */
  only(keys: string | string[]): Record<string, any>;

  /** Retrieve all values except those with the given keys */
  except(keys: string | string[]): Record<string, any>;

  /** Add a context value (or an object of values) */
  add(key: ContextKeyOrValues, value?: any): this;

  /** Add a context value if it does not exist yet */
  addIf(key: string, value: any): this;

  /** Add a context value if it does not exist yet, and return the value */
  remember<T = any>(key: string, value: T | ((...args: any[]) => T)): T;

  /** Forget the given context key (or keys) */
  forget(key: string | string[]): this;

  /** Push the given values onto the key's stack */
  push(key: string, ...values: any[]): this;

  /** Pop the latest value from the key's stack */
  pop(key: string): any;

  /** Determine if the given value is in the given stack */
  stackContains(key: string, value: any, strict?: boolean): boolean;

  /** Increment a context counter */
  increment(key: string, amount?: number): this;

  /** Decrement a context counter */
  decrement(key: string, amount?: number): this;

  // -------------------------------------------------------------------------
  // Hidden bag
  // -------------------------------------------------------------------------

  /** Determine if the given key exists within the hidden context data */
  hasHidden(key: string): boolean;

  /** Determine if the given key is missing from the hidden context data */
  missingHidden(key: string): boolean;

  /** Retrieve all the hidden context data */
  allHidden(): Record<string, any>;

  /** Retrieve the given key's hidden value */
  getHidden<T = any>(key: string, defaultValue?: T | ((...args: any[]) => T)): T;

  /** Retrieve the given key's hidden value and then forget it */
  pullHidden<T = any>(key: string, defaultValue?: T | ((...args: any[]) => T)): T;

  /** Retrieve only the hidden values of the given keys */
  onlyHidden(keys: string | string[]): Record<string, any>;

  /** Retrieve all hidden values except those with the given keys */
  exceptHidden(keys: string | string[]): Record<string, any>;

  /** Add a hidden context value (or an object of values) */
  addHidden(key: ContextKeyOrValues, value?: any): this;

  /** Add a hidden context value if it does not exist yet */
  addHiddenIf(key: string, value: any): this;

  /** Add a hidden context value if it does not exist yet, and return the value */
  rememberHidden<T = any>(key: string, value: T | ((...args: any[]) => T)): T;

  /** Forget the given hidden context key (or keys) */
  forgetHidden(key: string | string[]): this;

  /** Push the given values onto the key's hidden stack */
  pushHidden(key: string, ...values: any[]): this;

  /** Pop the latest value from the key's hidden stack */
  popHidden(key: string): any;

  /** Determine if the given value is in the given hidden stack */
  hiddenStackContains(key: string, value: any, strict?: boolean): boolean;

  /** Increment a hidden context counter */
  incrementHidden(key: string, amount?: number): this;

  /** Decrement a hidden context counter */
  decrementHidden(key: string, amount?: number): this;

  // -------------------------------------------------------------------------
  // Scoping, flushing and the dehydration round trip
  // -------------------------------------------------------------------------

  /**
   * Run the callback with the given context values and restore the original
   * context state when it returns, throws, or rejects.
   */
  scope<T>(callback: () => T, data?: Record<string, any>, hidden?: Record<string, any>): T;

  /** Determine if the repository is empty */
  isEmpty(): boolean;

  /** Flush all context data (normal and hidden) */
  flush(): this;

  /** Register a callback that runs with the outbound copy when context is about to be dehydrated */
  dehydrating(callback: (context: ContextRepositoryContract) => unknown): this;

  /** Register a callback that runs with the repository when context has been hydrated */
  hydrated(callback: (context: ContextRepositoryContract) => unknown): this;

  /** Handle hydration failures using the given callback (pass null to clear) */
  handleUnserializeExceptionsUsing(callback: HydrationFailureCallback | null): this;

  /**
   * Serialize the current context for transport (queued job payloads).
   * Returns null when the context is empty.
   * @internal
   */
  dehydrate(): Promise<SerializedLogContext | null>;

  /**
   * Replace the current context with a previously dehydrated snapshot.
   * @internal
   */
  hydrate(context?: Partial<SerializedLogContext> | null): Promise<this>;
}
