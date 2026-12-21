/**
 * Log Context Repository - the async-scoped context bag
 *
 * Laravel: Illuminate\Log\Context\Repository
 *
 * PHP gets request isolation for free (every request is a fresh process), so
 * Laravel's repository is plain instance state held by a `scoped()` container
 * binding. A Node server has the opposite problem: one process, many live
 * requests at once. This port therefore keeps every value inside a per-async
 * *scope* object supplied by `AsyncLocalStorage`:
 *
 * - code running inside a `scope()` (an HTTP request, a queued job) sees and
 *   mutates that scope's bag - concurrent scopes can never observe or clobber
 *   each other;
 * - code outside any scope (boot-time configuration, console scripts, unit
 *   tests) falls back to the repository instance's ambient bag, which behaves
 *   like Laravel's plain instance state.
 *
 * `scope()` clones the current bag for its callback and discards the clone
 * afterwards, so additions, pushes, and increments made inside a scope are
 * undone on return, on throw, and on rejected promises - Laravel's
 * try/finally restore, expressed as async-context propagation.
 *
 * Two bags exist side by side, exactly like Laravel: the *normal* bag reaches
 * every log record through the `ContextLogProcessor` and travels with queued
 * jobs; the *hidden* bag is only reachable through the `*Hidden` APIs and is
 * never rendered into context output or error messages.
 *
 * @example
 * ```typescript
 * await Context.add('request_id', crypto.randomUUID());
 * logger.info('signed in');                 // record.context has request_id
 *
 * await Context.scope(
 *   async () => { await Context.add('job', 'sending'); ... },
 *   { step: 'checkout' }
 * );                                         // both changes rolled back here
 * ```
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { DispatcherContract } from '@/Events/Contracts/Dispatcher';
import type {
  ContextKeyOrValues,
  ContextRepositoryContract,
  HydrationFailureCallback,
  SerializedLogContext,
} from '@/Log/Context/Contracts/ContextRepository';
import { ContextDehydrating } from '@/Log/Context/Events/ContextDehydrating';
import { ContextHydrated } from '@/Log/Context/Events/ContextHydrated';

/**
 * The mutable state one async scope owns. `data` and `hidden` are Maps so
 * arbitrary keys (including `__proto__`) cannot corrupt prototype state.
 */
interface ContextBag {
  data: Map<string, any>;
  hidden: Map<string, any>;
}

/**
 * One store per process: every Repository instance reads its values through
 * it, which is what keeps facade, helper, and directly-constructed instances
 * observing the same scope while a scope is active.
 */
const storage = new AsyncLocalStorage<ContextBag>();

/**
 * Laravel's `value()` helper, inlined to keep this module import-light:
 * functions are invoked, anything else passes through.
 */
function resolveValue<T>(value: T | ((...args: any[]) => T)): T {
  return typeof value === 'function' ? (value as (...args: any[]) => T)() : value;
}

/**
 * Laravel's `(int)` cast: truncates numbers, maps non-numeric values to 0.
 */
function toInteger(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : 0;
}

function normalizeKeys(keys: string | string[]): string[] {
  return Array.isArray(keys) ? keys : [keys];
}

/**
 * `in_array(..., $strict: false)` semantics without coercing through `==`
 * across reference types: primitives compare with standard JS coercion,
 * everything else falls back to identity.
 */
function looselyEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }

  if (a === null || b === null || a === undefined || b === undefined) {
    return a === b || (a == null && b == null);
  }

  if (typeof a === 'object' || typeof b === 'object') {
    return false;
  }

  // eslint-disable-next-line eqeqeq
  return a == b;
}

function newBag(): ContextBag {
  return { data: new Map(), hidden: new Map() };
}

function cloneBag(bag: ContextBag): ContextBag {
  return { data: new Map(bag.data), hidden: new Map(bag.hidden) };
}

export class Repository implements ContextRepositoryContract {
  /**
   * Laravel: Repository::$handleUnserializeExceptionsUsing - a static, because
   * hydration failures must be handled the same way no matter which instance
   * happens to restore a payload.
   */
  private static hydrationFailureHandler: HydrationFailureCallback | null = null;

  /**
   * The bag used whenever no async scope is active (console scripts, tests,
   * boot-time defaults). Request and job code never touches it: the HTTP
   * kernel and queue worker always run inside a `scope()`.
   */
  protected ambient: ContextBag = newBag();

  constructor(protected events: DispatcherContract) {}

  // -------------------------------------------------------------------------
  // Scope plumbing
  // -------------------------------------------------------------------------

  /**
   * The bag the current async scope owns, falling back to this instance's
   * ambient bag outside any scope.
   */
  protected bag(): ContextBag {
    return storage.getStore() ?? this.ambient;
  }

  // -------------------------------------------------------------------------
  // Normal bag
  // -------------------------------------------------------------------------

  /**
   * Determine if the given key exists.
   * Laravel: Repository::has()
   */
  has(key: string): boolean {
    return this.bag().data.has(key);
  }

  /**
   * Determine if the given key is missing.
   * Laravel: Repository::missing()
   */
  missing(key: string): boolean {
    return !this.has(key);
  }

  /**
   * Retrieve all the context data. Hidden values are never included; copies
   * are returned so callers cannot mutate the live bag through the result.
   * Laravel: Repository::all()
   */
  all(): Record<string, any> {
    return Object.fromEntries(this.bag().data);
  }

  /**
   * Retrieve the given key's value.
   * Laravel: Repository::get()
   */
  get<T = any>(key: string, defaultValue?: T | ((...args: any[]) => T)): T {
    const value = this.bag().data.get(key);

    // Laravel's `??` falls through both null and undefined to the default.
    return value === undefined || value === null ? resolveValue(defaultValue as T) : (value as T);
  }

  /**
   * Retrieve the given key's value and then forget it.
   * Laravel: Repository::pull()
   */
  pull<T = any>(key: string, defaultValue?: T | ((...args: any[]) => T)): T {
    const value = this.get<T>(key, defaultValue);

    this.forget(key);

    return value;
  }

  /**
   * Retrieve only the values of the given keys.
   * Laravel: Repository::only()
   */
  only(keys: string | string[]): Record<string, any> {
    const bag = this.bag();

    return Object.fromEntries(
      normalizeKeys(keys)
        .filter((key) => bag.data.has(key))
        .map((key) => [key, bag.data.get(key)])
    );
  }

  /**
   * Retrieve all values except those with the given keys.
   * Laravel: Repository::except()
   */
  except(keys: string | string[]): Record<string, any> {
    const excluded = new Set(normalizeKeys(keys));

    return Object.fromEntries([...this.bag().data].filter(([key]) => !excluded.has(key)));
  }

  /**
   * Add a context value, or an object of values.
   * Laravel: Repository::add()
   */
  add(key: ContextKeyOrValues, value?: any): this {
    const bag = this.bag();

    if (typeof key === 'object' && key !== null) {
      for (const [k, v] of Object.entries(key)) {
        bag.data.set(k, v);
      }
    } else {
      bag.data.set(key, value);
    }

    return this;
  }

  /**
   * Add a context value if it does not exist yet.
   * Laravel: Repository::addIf()
   */
  addIf(key: string, value: any): this {
    if (!this.has(key)) {
      this.add(key, value);
    }

    return this;
  }

  /**
   * Add a context value if it does not exist yet, and return the value.
   * Closures are resolved lazily (Laravel's `value()`), and the stored value
   * is returned either way.
   * Laravel: Repository::remember()
   */
  remember<T = any>(key: string, value: T | ((...args: any[]) => T)): T {
    if (this.has(key)) {
      return this.get<T>(key);
    }

    const resolved = resolveValue(value);
    this.add(key, resolved);

    return resolved;
  }

  /**
   * Forget the given context key (or keys).
   * Laravel: Repository::forget()
   */
  forget(key: string | string[]): this {
    const bag = this.bag();

    for (const k of normalizeKeys(key)) {
      bag.data.delete(k);
    }

    return this;
  }

  /**
   * Push the given values onto the key's stack.
   * Laravel: Repository::push()
   *
   * @throws Error when the key holds a value that is not a list
   */
  push(key: string, ...values: any[]): this {
    const bag = this.bag();
    const stack = bag.data.get(key);

    if (!this.isStackable(bag, key)) {
      throw new Error(`Unable to push value onto context stack for key [${key}].`);
    }

    bag.data.set(key, [...(Array.isArray(stack) ? stack : []), ...values]);

    return this;
  }

  /**
   * Pop the latest value from the key's stack.
   * Laravel: Repository::pop()
   *
   * @throws Error when the key is not a stack or the stack is empty
   */
  pop(key: string): any {
    const bag = this.bag();
    const stack = bag.data.get(key);

    if (!this.isStackable(bag, key) || !Array.isArray(stack) || stack.length === 0) {
      throw new Error(`Unable to pop value from context stack for key [${key}].`);
    }

    // Replace rather than mutate: the scope clone shares array values with its
    // parent bag, and Laravel's value-copy semantics mean the parent stack is
    // untouched by a pop inside a nested scope.
    const [value] = stack.slice(-1);
    bag.data.set(key, stack.slice(0, -1));

    return value;
  }

  /**
   * Determine if the given value is in the given stack. A function acts as a
   * truth test over the stack items (Laravel resolves closures through
   * Collection::contains).
   * Laravel: Repository::stackContains()
   *
   * @throws Error when the key is not a stack
   */
  stackContains(key: string, value: any, strict: boolean = false): boolean {
    return this.containsIn(this.bag().data, key, value, strict);
  }

  /**
   * Increment a context counter (starting from 0).
   * Laravel: Repository::increment()
   */
  increment(key: string, amount: number = 1): this {
    return this.add(key, toInteger(this.get(key, 0)) + toInteger(amount));
  }

  /**
   * Decrement a context counter.
   * Laravel: Repository::decrement()
   */
  decrement(key: string, amount: number = 1): this {
    return this.increment(key, toInteger(amount) * -1);
  }

  // -------------------------------------------------------------------------
  // Hidden bag
  // -------------------------------------------------------------------------

  /**
   * Determine if the given key exists within the hidden context data.
   * Laravel: Repository::hasHidden()
   */
  hasHidden(key: string): boolean {
    return this.bag().hidden.has(key);
  }

  /**
   * Determine if the given key is missing from the hidden context data.
   * Laravel: Repository::missingHidden()
   */
  missingHidden(key: string): boolean {
    return !this.hasHidden(key);
  }

  /**
   * Retrieve all the hidden context data. This is one of the explicit hidden
   * APIs - ordinary `all()` and the log processor never surface it.
   * Laravel: Repository::allHidden()
   */
  allHidden(): Record<string, any> {
    return Object.fromEntries(this.bag().hidden);
  }

  /**
   * Retrieve the given key's hidden value.
   * Laravel: Repository::getHidden()
   */
  getHidden<T = any>(key: string, defaultValue?: T | ((...args: any[]) => T)): T {
    const value = this.bag().hidden.get(key);

    return value === undefined || value === null ? resolveValue(defaultValue as T) : (value as T);
  }

  /**
   * Retrieve the given key's hidden value and then forget it.
   * Laravel: Repository::pullHidden()
   */
  pullHidden<T = any>(key: string, defaultValue?: T | ((...args: any[]) => T)): T {
    const value = this.getHidden<T>(key, defaultValue);

    this.forgetHidden(key);

    return value;
  }

  /**
   * Retrieve only the hidden values of the given keys.
   * Laravel: Repository::onlyHidden()
   */
  onlyHidden(keys: string | string[]): Record<string, any> {
    const bag = this.bag();

    return Object.fromEntries(
      normalizeKeys(keys)
        .filter((key) => bag.hidden.has(key))
        .map((key) => [key, bag.hidden.get(key)])
    );
  }

  /**
   * Retrieve all hidden values except those with the given keys.
   * Laravel: Repository::exceptHidden()
   */
  exceptHidden(keys: string | string[]): Record<string, any> {
    const excluded = new Set(normalizeKeys(keys));

    return Object.fromEntries([...this.bag().hidden].filter(([key]) => !excluded.has(key)));
  }

  /**
   * Add a hidden context value, or an object of values.
   * Laravel: Repository::addHidden()
   */
  addHidden(key: ContextKeyOrValues, value?: any): this {
    const bag = this.bag();

    if (typeof key === 'object' && key !== null) {
      for (const [k, v] of Object.entries(key)) {
        bag.hidden.set(k, v);
      }
    } else {
      bag.hidden.set(key, value);
    }

    return this;
  }

  /**
   * Add a hidden context value if it does not exist yet.
   * Laravel: Repository::addHiddenIf()
   */
  addHiddenIf(key: string, value: any): this {
    if (!this.hasHidden(key)) {
      this.addHidden(key, value);
    }

    return this;
  }

  /**
   * Add a hidden context value if it does not exist yet, and return the value.
   * Laravel: Repository::rememberHidden()
   */
  rememberHidden<T = any>(key: string, value: T | ((...args: any[]) => T)): T {
    if (this.hasHidden(key)) {
      return this.getHidden<T>(key);
    }

    const resolved = resolveValue(value);
    this.addHidden(key, resolved);

    return resolved;
  }

  /**
   * Forget the given hidden context key (or keys).
   * Laravel: Repository::forgetHidden()
   */
  forgetHidden(key: string | string[]): this {
    const bag = this.bag();

    for (const k of normalizeKeys(key)) {
      bag.hidden.delete(k);
    }

    return this;
  }

  /**
   * Push the given values onto the key's hidden stack.
   * Laravel: Repository::pushHidden()
   *
   * @throws Error when the key holds a value that is not a list
   */
  pushHidden(key: string, ...values: any[]): this {
    const bag = this.bag();
    const stack = bag.hidden.get(key);

    if (!this.isHiddenStackable(bag, key)) {
      throw new Error(`Unable to push value onto hidden context stack for key [${key}].`);
    }

    bag.hidden.set(key, [...(Array.isArray(stack) ? stack : []), ...values]);

    return this;
  }

  /**
   * Pop the latest value from the key's hidden stack.
   * Laravel: Repository::popHidden()
   *
   * @throws Error when the key is not a stack or the stack is empty
   */
  popHidden(key: string): any {
    const bag = this.bag();
    const stack = bag.hidden.get(key);

    if (!this.isHiddenStackable(bag, key) || !Array.isArray(stack) || stack.length === 0) {
      throw new Error(`Unable to pop value from hidden context stack for key [${key}].`);
    }

    const [value] = stack.slice(-1);
    bag.hidden.set(key, stack.slice(0, -1));

    return value;
  }

  /**
   * Determine if the given value is in the given hidden stack.
   * Laravel: Repository::hiddenStackContains()
   *
   * @throws Error when the key is not a stack
   */
  hiddenStackContains(key: string, value: any, strict: boolean = false): boolean {
    return this.containsIn(this.bag().hidden, key, value, strict);
  }

  /**
   * Increment a hidden context counter. Orchestr completes the hidden bag
   * with the counter helpers Laravel only ships for the normal bag.
   */
  incrementHidden(key: string, amount: number = 1): this {
    return this.addHidden(key, toInteger(this.getHidden(key, 0)) + toInteger(amount));
  }

  /**
   * Decrement a hidden context counter.
   */
  decrementHidden(key: string, amount: number = 1): this {
    return this.incrementHidden(key, toInteger(amount) * -1);
  }

  // -------------------------------------------------------------------------
  // Scoping, flushing, emptiness
  // -------------------------------------------------------------------------

  /**
   * Run the callback with the given context values and restore the original
   * context state when it returns, throws, or rejects.
   *
   * The scope receives a clone of the current bag with `data`/`hidden` merged
   * on top; everything the callback mutates lives only inside that clone, so
   * restoration is automatic at every exit path - and async work started
   * inside the scope keeps its own isolated view.
   * Laravel: Repository::scope()
   */
  scope<T>(callback: () => T, data: Record<string, any> = {}, hidden: Record<string, any> = {}): T {
    const bag = cloneBag(this.bag());

    this.mergeInto(bag, data, hidden);

    return storage.run(bag, callback);
  }

  /**
   * Determine if the repository is empty (both bags).
   * Laravel: Repository::isEmpty()
   */
  isEmpty(): boolean {
    const bag = this.bag();

    return bag.data.size === 0 && bag.hidden.size === 0;
  }

  /**
   * Flush all context data, normal and hidden. Inside a scope this clears
   * only that scope's bag.
   * Laravel: Repository::flush()
   */
  flush(): this {
    const bag = this.bag();

    bag.data.clear();
    bag.hidden.clear();

    return this;
  }

  // -------------------------------------------------------------------------
  // Dehydration / hydration
  // -------------------------------------------------------------------------

  /**
   * Execute the given callback when context is about to be dehydrated. The
   * callback receives the outbound repository copy, so listeners can adjust
   * what travels without touching the live scope.
   * Laravel: Repository::dehydrating()
   */
  dehydrating(callback: (context: ContextRepositoryContract) => unknown): this {
    this.events.listen(ContextDehydrating, (event: any) => callback(event.context));

    return this;
  }

  /**
   * Execute the given callback when context has been hydrated.
   * Laravel: Repository::hydrated()
   */
  hydrated(callback: (context: ContextRepositoryContract) => unknown): this {
    this.events.listen(ContextHydrated, (event: any) => callback(event.context));

    return this;
  }

  /**
   * Handle hydration failures using the given callback; pass null to clear.
   * Laravel: Repository::handleUnserializeExceptionsUsing()
   */
  handleUnserializeExceptionsUsing(callback: HydrationFailureCallback | null): this {
    Repository.hydrationFailureHandler = callback;

    return this;
  }

  /**
   * Serialize the current context for transport.
   *
   * A throwaway copy of the repository is dispatched through the
   * `ContextDehydrating` event (Laravel parity: listeners edit the outbound
   * copy), then every value is JSON-encoded per key so `hydrate()` can rescue
   * individual failures. Closures and other values JSON cannot represent are
   * rejected here - queued payloads travel through the job's plain JSON
   * serialization path, so they must not carry callables or class internals,
   * and hidden values are never named in the failure text.
   * Laravel: Repository::dehydrate()
   *
   * @internal
   * @returns the snapshot, or null when the context is empty
   */
  async dehydrate(): Promise<SerializedLogContext | null> {
    const instance = new (this.constructor as new (events: DispatcherContract) => Repository)(this.events);

    instance.ambient = cloneBag(this.bag());

    return storage.run(instance.ambient, async () => {
      await this.events.dispatch(new ContextDehydrating(instance));

      if (instance.isEmpty()) {
        return null;
      }

      return {
        data: Repository.serializeBag(instance.all(), false),
        hidden: Repository.serializeBag(instance.allHidden(), true),
      };
    });
  }

  /**
   * Replace the current scope's context with a previously dehydrated snapshot
   * and dispatch `ContextHydrated`. Always flushes first, so a job without a
   * snapshot starts clean instead of inheriting the ambient scope.
   * Laravel: Repository::hydrate()
   *
   * @internal
   */
  async hydrate(context?: Partial<SerializedLogContext> | null): Promise<this> {
    const data = Repository.hydrateBag(context?.data ?? {}, false);
    const hidden = Repository.hydrateBag(context?.hidden ?? {}, true);

    await this.events.dispatch(new ContextHydrated(this.flush().add(data).addHidden(hidden)));

    return this;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Merge a plain object into a bag (normal or hidden).
   */
  private mergeInto(bag: ContextBag, data: Record<string, any>, hidden: Record<string, any>): void {
    for (const [key, value] of Object.entries(data)) {
      bag.data.set(key, value);
    }

    for (const [key, value] of Object.entries(hidden)) {
      bag.hidden.set(key, value);
    }
  }

  /**
   * Determine if a normal key can be used as a stack: unset, or a list.
   * Laravel: Repository::isStackable()
   */
  private isStackable(bag: ContextBag, key: string): boolean {
    return !bag.data.has(key) || Array.isArray(bag.data.get(key));
  }

  /**
   * Determine if a hidden key can be used as a stack.
   * Laravel: Repository::isHiddenStackable()
   */
  private isHiddenStackable(bag: ContextBag, key: string): boolean {
    return !bag.hidden.has(key) || Array.isArray(bag.hidden.get(key));
  }

  /**
   * Shared stackContains / hiddenStackContains body: throws when the key holds
   * a non-list value, reports false for unset or empty stacks, and treats a
   * function argument as a truth test over the items (Laravel resolves
   * closures through Collection::contains).
   */
  private containsIn(map: Map<string, any>, key: string, value: any, strict: boolean): boolean {
    if (map.has(key) && !Array.isArray(map.get(key))) {
      throw new Error(`Given key [${key}] is not a stack.`);
    }

    const stack = map.get(key);

    if (!Array.isArray(stack) || stack.length === 0) {
      return false;
    }

    if (typeof value === 'function') {
      return stack.some((item: any) => Boolean(value(item)));
    }

    return strict ? stack.includes(value) : stack.some((item: any) => looselyEqual(item, value));
  }

  /**
   * Encode each outbound value as a JSON string, key by key.
   */
  private static serializeBag(bag: Record<string, any>, hidden: boolean): Record<string, string> {
    const out: Record<string, string> = {};

    for (const [key, value] of Object.entries(bag)) {
      if (typeof value === 'function' || typeof value === 'symbol') {
        throw new Error(
          `Context ${hidden ? 'hidden key' : 'key'} [${key}] cannot be serialized for the queue; context values must be JSON-safe data, not closures or class instances.`
        );
      }

      try {
        const json = JSON.stringify(value);
        // undefined, and any value JSON.stringify refuses to represent,
        // round-trips as null (JSON has no undefined).
        out[key] = json === undefined ? 'null' : json;
      } catch (error) {
        throw new Error(
          `Context ${hidden ? 'hidden key' : 'key'} [${key}] cannot be serialized for the queue: ${
            hidden ? 'hidden value omitted' : (error as Error).message
          }`
        );
      }
    }

    return out;
  }

  /**
   * Decode each stored value, routing failures through the rescue hook or a
   * key-only error message (hidden raw values never reach the exception).
   */
  private static hydrateBag(bag: Record<string, unknown>, hidden: boolean): Record<string, any> {
    const out: Record<string, any> = {};

    for (const [key, raw] of Object.entries(bag)) {
      try {
        if (typeof raw !== 'string') {
          throw new Error('Expected a serialized string.');
        }

        out[key] = JSON.parse(raw);
      } catch (error) {
        const handler = Repository.hydrationFailureHandler;

        if (handler) {
          out[key] = handler(error as Error, key, raw, hidden);
          continue;
        }

        const message = `Unable to hydrate ${hidden ? 'hidden context' : 'context'} value for key [${key}].`;

        // Hidden raw text may itself contain the secret it guards, so it is
        // deliberately left off the cause chain of hidden failures.
        throw hidden ? new Error(message) : new Error(message, { cause: error });
      }
    }

    return out;
  }
}
