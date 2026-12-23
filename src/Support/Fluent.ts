/**
 * Fluent Class
 *
 * A TypeScript port of `Illuminate\Support\Fluent`: a plain bag of attributes
 * that can be read as properties, written as array entries, serialised to JSON,
 * and extended at runtime.
 *
 * Laravel leans on `__get`, `__set`, `__isset`, `__unset` and `__call` for the
 * dynamic half of that API. JavaScript only gets those hooks through a `Proxy`,
 * so the constructor hands back a proxy over the instance: real class members
 * (`get`, `set`, `toArray`, ...) always win, and only unknown names fall through
 * to the attribute bag.
 *
 * Attribute values that are functions are callable directly, which is what makes
 * a fluent object a tiny command object:
 *
 * @example
 * ```typescript
 * const join = new Fluent({ type: 'left', on: (column: string) => `${column} is not null` });
 *
 * join.type; // 'left'
 * join['table'] = 'users';
 * join.on('email'); // 'email is not null'
 *
 * join.__call('where', 'active'); // records `where: 'active'` and returns the fluent object
 * join.toArray(); // { type: 'left', table: 'users', where: 'active', on: [Function] }
 * join.toJson(); // '{"type":"left","table":"users","where":"active"}'
 * ```
 *
 * Laravel: Illuminate\Support\Fluent
 */

import { applyCondition } from './Traits/Conditionable';
import { Macroable, macroCall } from './Traits/Macroable';

/** The attribute bag shape a fluent object accepts */
export type FluentAttributes = Record<string, any>;

export class Fluent<TAttributes extends FluentAttributes = FluentAttributes> extends Macroable {
  /**
   * All of the attributes set on the fluent instance
   * Laravel: Fluent::$attributes
   *
   * Held as a plain record: the generic parameter only describes what callers
   * read, while writes happen through the untyped bag.
   */
  protected attributes: Record<string, any> = {};

  /**
   * Attributes are dynamic, so any name may be read or written
   */
  [key: string]: any;

  /**
   * Create a new fluent instance
   * Laravel: Fluent::__construct()
   */
  constructor(attributes: TAttributes = {} as TAttributes) {
    super();

    this.fill(attributes);

    return Fluent.proxy(this);
  }

  /**
   * Create a new fluent instance
   * Laravel: Fluent::make()
   */
  static make<T extends FluentAttributes>(attributes: T = {} as T): Fluent<T> {
    return new this(attributes);
  }

  /**
   * Fill the fluent instance with an object of attributes
   * Laravel: Fluent::fill()
   */
  fill(attributes: TAttributes): this {
    for (const key of Object.keys(attributes)) {
      this.attributes[key] = attributes[key];
    }

    return this;
  }

  /**
   * Get an attribute from the fluent instance
   * Laravel: Fluent::get()
   *
   * Returns `null` for a missing attribute unless a default is given; the
   * default may be a closure, matching Laravel's `value()` handling.
   */
  get(key: string, defaultValue?: any): any {
    if (!Object.prototype.hasOwnProperty.call(this.attributes, key)) {
      return typeof defaultValue === 'function' ? defaultValue() : (defaultValue ?? null);
    }

    return this.attributes[key];
  }

  /**
   * Set an attribute on the fluent instance
   * Laravel: Fluent::set()
   */
  set(key: string, value: any = null): this {
    this.attributes[key] = value;

    return this;
  }

  /**
   * Determine whether the fluent instance has a non-null attribute
   * Laravel: Fluent::has() / Fluent::offsetExists()
   *
   * Mirrors PHP's `isset()`: a key holding `null` is not considered present.
   */
  has(key: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.attributes, key) && this.attributes[key] !== null;
  }

  /**
   * Get an attribute, distinguishing a stored `null` from a missing key
   * Laravel: Fluent::value()
   */
  value(key: string, defaultValue?: any): any {
    if (Object.prototype.hasOwnProperty.call(this.attributes, key)) {
      return this.attributes[key];
    }

    return typeof defaultValue === 'function' ? defaultValue() : (defaultValue ?? null);
  }

  /**
   * Get the attributes from the fluent instance (the live bag)
   * Laravel: Fluent::getAttributes()
   */
  getAttributes(): TAttributes {
    return this.attributes as TAttributes;
  }

  /**
   * Convert the fluent instance to a plain object
   * Laravel: Fluent::toArray()
   */
  toArray(): TAttributes {
    return { ...this.attributes } as TAttributes;
  }

  /**
   * Convert the object into something JSON serializable
   * Laravel: Fluent::jsonSerialize()
   */
  jsonSerialize(): TAttributes {
    return this.toArray();
  }

  /**
   * The hook `JSON.stringify` consults, wired to `jsonSerialize()`
   */
  toJSON(): TAttributes {
    return this.jsonSerialize();
  }

  /**
   * Convert the fluent instance to JSON
   * Laravel: Fluent::toJson()
   *
   * Functions cannot be represented in JSON, so stored closures are dropped the
   * way `json_encode` drops them.
   */
  toJson(space: number = 0): string {
    return JSON.stringify(this.jsonSerialize(), undefined, space);
  }

  /**
   * Convert the fluent instance to pretty printed JSON
   * Laravel: Fluent::toPrettyJson()
   */
  toPrettyJson(space: number = 4): string {
    return this.toJson(space);
  }

  /**
   * Determine whether the fluent instance is empty
   * Laravel: Fluent::isEmpty()
   */
  isEmpty(): boolean {
    return Object.keys(this.attributes).length === 0;
  }

  /**
   * Determine whether the fluent instance is not empty
   * Laravel: Fluent::isNotEmpty()
   */
  isNotEmpty(): boolean {
    return !this.isEmpty();
  }

  /**
   * Determine if the given offset exists
   * Laravel: Fluent::offsetExists()
   */
  offsetExists(key: string): boolean {
    return this.has(key);
  }

  /**
   * Get the value for a given offset
   * Laravel: Fluent::offsetGet()
   */
  offsetGet(key: string): any {
    return this.value(key);
  }

  /**
   * Set the value at the given offset
   * Laravel: Fluent::offsetSet()
   */
  offsetSet(key: string, value: any): void {
    this.attributes[key] = value;
  }

  /**
   * Unset the value at the given offset
   * Laravel: Fluent::offsetUnset()
   */
  offsetUnset(key: string): void {
    delete this.attributes[key];
  }

  /**
   * Handle dynamic calls to the fluent instance
   * Laravel: Fluent::__call()
   *
   * Resolution order: a registered macro, then a stored closure, then Laravel's
   * attribute-recording behaviour (`name()` stores `true`, `name($value)` stores
   * the value) with the fluent object returned for chaining.
   */
  __call(method: string, ...parameters: any[]): any {
    const cls = this.constructor as typeof Fluent;

    if (cls.hasMacro(method)) {
      return macroCall(this, method, parameters);
    }

    const stored = this.attributes[method];

    if (typeof stored === 'function') {
      return (stored as (...args: any[]) => any)(...parameters);
    }

    return this.set(method, parameters.length > 0 ? parameters[0] : true);
  }

  /**
   * Apply the callback if the given value is (or resolves to) truthy
   * Laravel: Conditionable::when()
   */
  when(...args: any[]): any {
    return applyCondition(false, this, args);
  }

  /**
   * Apply the callback if the given value is (or resolves to) falsy
   * Laravel: Conditionable::unless()
   */
  unless(...args: any[]): any {
    return applyCondition(true, this, args);
  }

  /**
   * The proxy that gives the instance its magic property / array access
   */
  private static proxy<T extends FluentAttributes>(instance: Fluent<T>): Fluent<T> {
    return new Proxy(instance, {
      get(target, property, receiver) {
        if (typeof property === 'symbol' || Reflect.has(target, property)) {
          return Reflect.get(target, property, receiver);
        }

        return target.value(property);
      },
      set(target, property, value, receiver) {
        if (typeof property === 'symbol' || Reflect.has(target, property)) {
          return Reflect.set(target, property, value, target);
        }

        target.offsetSet(property, value);

        return true;
      },
      has(target, property) {
        if (typeof property === 'symbol') {
          return Reflect.has(target, property);
        }

        return Reflect.has(target, property) || target.offsetExists(property);
      },
      deleteProperty(target, property) {
        if (typeof property === 'symbol') {
          return Reflect.deleteProperty(target, property);
        }

        target.offsetUnset(property);

        return true;
      },
      ownKeys(target) {
        return Reflect.ownKeys(target.attributes);
      },
      getOwnPropertyDescriptor(target, property) {
        if (typeof property === 'symbol' || Reflect.has(target, property)) {
          return Reflect.getOwnPropertyDescriptor(target, property);
        }

        if (!Reflect.has(target.attributes, property)) {
          return undefined;
        }

        return { value: target.attributes[property], writable: true, enumerable: true, configurable: true };
      },
    }) as Fluent<T>;
  }
}

/**
 * Resolve a fluent object from anything that looks like an attribute bag
 * Laravel: the `fluent()` helper
 */
export function fluent<T extends FluentAttributes>(attributes: T | Fluent<T> = {} as T): Fluent<T> {
  return attributes instanceof Fluent ? attributes : new Fluent<T>(attributes);
}
