/**
 * Conditionable Trait
 *
 * A TypeScript port of `Illuminate\Support\Traits\Conditionable`: `when()` and
 * `unless()` run a callback against an object only when a condition holds, and
 * hand the object back so fluent chains keep working.
 *
 * The trait ships in three shapes, because JavaScript has no `use Trait;`:
 *
 * - the free functions `when(target, ...)` / `unless(target, ...)`, which work on
 *   *any* object without touching its class;
 * - the `Conditionable` base class, or `applyConditionable(cls)` for a class that
 *   already has a base, which expose `obj.when(...)` / `obj.unless(...)`;
 * - `applyCondition(negate, target, args)` for classes such as `Fluent` and
 *   `Pipeline` that declare the two methods themselves.
 *
 * Laravel returns the target whenever the callback yields nothing, so
 * `$query->when($c, fn ($q) => $q->where(...))` keeps chaining. This port keeps
 * that rule with `callback(...) ?? target`, which makes the return value
 * consistent: a callback result is always the result of `when()`, anything else is
 * the object itself.
 *
 * Like Laravel, calling `when()` with a condition but no callback returns a
 * `HigherOrderWhenProxy`: subsequent calls only reach the target while the
 * condition holds.
 *
 * @example
 * ```typescript
 * class Query extends Conditionable {
 *   wheres: string[] = [];
 *
 *   where(column: string): this {
 *     this.wheres.push(column);
 *     return this;
 *   }
 * }
 *
 * const query = new Query();
 *
 * query.when(true, (q) => q.where('active'));
 * query.when(false, (q) => q.where('inactive'), (q) => q.where('archived'));
 * query.when(false).where('never applied');
 * ```
 *
 * Laravel: Illuminate\Support\Traits\Conditionable
 */

/** Anything that can name a condition: a value or a resolver of one */
export type ConditionValue = any;

/** A callback applied to the conditioned object */
export type ConditionCallback<TObj = any, TValue = any, TResult = any> = (target: TObj, value: TValue) => TResult;

/**
 * Laravel: `Illuminate\Support\HigherOrderWhenProxy`
 *
 * The condition state behind a `when()` / `unless()` call that was made without a
 * callback. Member access on the proxy either forwards to the target or
 * short-circuits back to it, so the rest of the chain continues unconditionally.
 */
export class HigherOrderWhenProxy<TObj = any> {
  /** The object being conditionally operated on */
  readonly target?: TObj;

  /** Whether the proxy currently lets calls through to the target */
  condition: boolean = true;

  /** Whether a condition has been captured yet */
  hasCondition: boolean = false;

  /** Whether a captured value should be negated (the `unless()` flavour) */
  negateConditionOnCapture: boolean = false;

  constructor(target?: TObj) {
    this.target = target;
  }
}

/**
 * Resolve a condition value, running closures the way Laravel's `value()` does
 */
function resolveValue<T>(value: T | ((target: any) => T), target: any): T {
  return typeof value === 'function' ? (value as (target: any) => T)(target) : value;
}

/**
 * Truthiness with PHP's semantics: `'0'` is falsy in Laravel, even though
 * JavaScript treats the non-empty string as truthy.
 */
function truthy(value: any): boolean {
  if (value === '0') {
    return false;
  }

  return Boolean(value);
}

/**
 * Capture a condition onto the proxy state
 * Laravel: HigherOrderWhenProxy::condition()
 */
function capture(state: HigherOrderWhenProxy, condition: boolean): HigherOrderWhenProxy {
  state.condition = condition;
  state.hasCondition = true;

  return state;
}

/**
 * Build the JavaScript proxy that carries a `HigherOrderWhenProxy` state
 *
 * JavaScript cannot tell a property read from a method call the way PHP's
 * `__get` / `__call` do, so function-valued members resolve to functions that
 * perform the conditional call, and plain members resolve to their value.
 */
function higherOrder(target: any, state: HigherOrderWhenProxy): any {
  const proxy: any = new Proxy(state, {
    get(holder: any, property: string | symbol) {
      if (property === 'condition') {
        return (condition: boolean) => {
          capture(state, condition);

          return proxy;
        };
      }

      if (property === 'negateConditionOnCapture') {
        return () => {
          state.negateConditionOnCapture = true;

          return proxy;
        };
      }

      if (typeof property === 'symbol') {
        const member = (target as any)[property];

        return typeof member === 'function' ? member.bind(target) : member;
      }

      const member = (target as any)[property];
      const callable = typeof member === 'function';

      if (!state.hasCondition) {
        // Nothing was passed to `when()`, so this very access (or call) is the
        // condition, like PHP's `__get` / `__call` capture path.
        if (callable) {
          return (...args: any[]) => {
            const response = member.apply(target, args);

            capture(state, truthy(state.negateConditionOnCapture ? !response : response));

            return proxy;
          };
        }

        capture(state, truthy(state.negateConditionOnCapture ? !member : member));

        return proxy;
      }

      if (!state.condition) {
        // The chain ends here: hand back the raw target, like PHP's
        // `return $this->target;`.
        return callable ? () => target : target;
      }

      if (callable) {
        return (...args: any[]) => {
          const response = member.apply(target, args);

          return response === target ? proxy : response;
        };
      }

      return member;
    },
    has(_holder, property) {
      return property in (target as any);
    },
    getPrototypeOf() {
      return Object.getPrototypeOf(target);
    },
  });

  return proxy;
}

/**
 * Rebuild Laravel's `func_num_args()` signal from typed parameters
 *
 * The trait branches on how many arguments arrived - none captures the condition
 * from the first member access, one switches the proxy on or off, two or more
 * apply a branch - so the omitted case has to be reconstructed from the shape of
 * the call.
 */
function conditionArgs(value: any, callback?: unknown, defaultCallback?: unknown): any[] {
  if (value === undefined && callback === undefined && defaultCallback === undefined) {
    return [];
  }

  if (callback === undefined) {
    return [value];
  }

  return defaultCallback === undefined ? [value, callback] : [value, callback, defaultCallback];
}

/**
 * The shared engine behind `when()` and `unless()`
 *
 * Exported for classes such as `Fluent` and `Pipeline` that implement the trait
 * surface directly instead of extending `Conditionable`.
 */
export function applyCondition(negate: boolean, target: any, args: any[]): any {
  const state = new HigherOrderWhenProxy(target);

  if (negate) {
    state.negateConditionOnCapture = true;
  }

  if (args.length === 0) {
    return higherOrder(target, state);
  }

  const resolved = resolveValue(args[0], target);
  const passes = negate ? !truthy(resolved) : truthy(resolved);

  const [, callback, defaultCallback] = args;

  if (args.length === 1) {
    return higherOrder(target, capture(state, passes));
  }

  if (passes && typeof callback === 'function') {
    return (callback(target, resolved) ?? target) as any;
  }

  if (!passes && typeof defaultCallback === 'function') {
    return (defaultCallback(target, resolved) ?? target) as any;
  }

  return target;
}

/**
 * Apply the callback if the given value is (or resolves to) truthy
 * Laravel: Conditionable::when()
 */
export function when<TObj, TValue = any, TResult = any>(
  target: TObj,
  value?: ConditionValue,
  callback?: ConditionCallback<TObj, TValue, TResult>,
  defaultCallback?: ConditionCallback<TObj, TValue, any>
): TObj | TResult | HigherOrderWhenProxy<TObj> {
  return applyCondition(false, target, conditionArgs(value, callback, defaultCallback));
}

/**
 * Apply the callback if the given value is (or resolves to) falsy
 * Laravel: Conditionable::unless()
 */
export function unless<TObj, TValue = any, TResult = any>(
  target: TObj,
  value?: ConditionValue,
  callback?: ConditionCallback<TObj, TValue, TResult>,
  defaultCallback?: ConditionCallback<TObj, TValue, any>
): TObj | TResult | HigherOrderWhenProxy<TObj> {
  return applyCondition(true, target, conditionArgs(value, callback, defaultCallback));
}

/**
 * The instance surface the trait adds
 */
export interface ConditionableInstance {
  /** Apply the callback if the given value resolves to truthy */
  when(
    value?: ConditionValue,
    callback?: ConditionCallback<any, any, any>,
    defaultCallback?: ConditionCallback<any, any, any>
  ): any;

  /** Apply the callback if the given value resolves to falsy */
  unless(
    value?: ConditionValue,
    callback?: ConditionCallback<any, any, any>,
    defaultCallback?: ConditionCallback<any, any, any>
  ): any;
}

/**
 * Conditionable - base class flavour of the trait
 *
 * Extend it (or run `applyConditionable(YourClass)`) to give every instance
 * `when()` / `unless()`.
 */
export class Conditionable implements ConditionableInstance {
  /**
   * Apply the callback if the given "value" is (or resolves to) truthy
   * Laravel: Conditionable::when()
   */
  when<TValue = any, TResult = any>(
    value?: ConditionValue,
    callback?: ConditionCallback<this, TValue, TResult>,
    defaultCallback?: ConditionCallback<this, TValue, any>
  ): this | TResult | HigherOrderWhenProxy<this> {
    return applyCondition(false, this, conditionArgs(value, callback, defaultCallback));
  }

  /**
   * Apply the callback if the given "value" is (or resolves to) falsy
   * Laravel: Conditionable::unless()
   */
  unless<TValue = any, TResult = any>(
    value?: ConditionValue,
    callback?: ConditionCallback<this, TValue, TResult>,
    defaultCallback?: ConditionCallback<this, TValue, any>
  ): this | TResult | HigherOrderWhenProxy<this> {
    return applyCondition(true, this, conditionArgs(value, callback, defaultCallback));
  }
}

/**
 * Add `when()` / `unless()` to an existing class without subclassing
 * Laravel: applying `use Conditionable;` to a class
 */
export function applyConditionable<T extends Function>(cls: T): T {
  const prototype = (cls as any).prototype;

  if (prototype === undefined || prototype === null) {
    return cls;
  }

  const definitions: Record<string, (...args: any[]) => any> = {
    when: function (this: any, ...args: any[]) {
      return applyCondition(false, this, args);
    },
    unless: function (this: any, ...args: any[]) {
      return applyCondition(true, this, args);
    },
  };

  for (const [name, value] of Object.entries(definitions)) {
    // A class that already implements the name keeps its own behaviour.
    if (prototype[name] === undefined) {
      Object.defineProperty(prototype, name, {
        value,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
  }

  return cls;
}
