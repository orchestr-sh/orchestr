/**
 * Macroable Trait
 *
 * A TypeScript port of `Illuminate\Support\Traits\Macroable`: it lets any class
 * gain new methods at runtime without subclassing, which is how Laravel ships
 * extension points for `Route`, `Str`, `Fluent`, the container and most of the
 * other support classes.
 *
 * PHP implements the feature through `__call()` / `__callStatic()`. JavaScript
 * has no equivalent hook, so the port keeps a per-class macro table and, when a
 * macro name does not collide with a real member, installs a small dispatcher
 * method on the prototype. The consequence is the same either way:
 *
 * - macros are callable as ordinary methods (`user.greet()`),
 * - `this` inside a macro is the calling instance (or the class for statics),
 * - subclasses inherit their parents' macros and may shadow them,
 * - `flushMacros()` removes everything the class registered.
 *
 * @example
 * ```typescript
 * class User extends Macroable {
 *   constructor(public name: string) {
 *     super();
 *   }
 * }
 *
 * User.macro('greet', function (this: User) {
 *   return `Hello, ${this.name}`;
 * });
 *
 * new User('Sam').greet(); // 'Hello, Sam'
 * User.hasMacro('greet'); // true
 * User.flushMacros();
 * ```
 */

/** A macro: any function, which receives the calling instance as `this` */
export type Macro = (...args: any[]) => any;

/**
 * The static surface `applyMacroable()` / the `Macroable` base class add to a class
 */
export interface MacroableStatics {
  /** Register a custom macro */
  macro(name: string, macro: Macro): void;

  /** Register every method of the given object / class as a macro */
  mixin(mixin: object, replace?: boolean): void;

  /** Determine whether a macro is registered on the class or its parents */
  hasMacro(name: string): boolean;

  /** Remove every macro registered directly on the class */
  flushMacros(): void;
}

/**
 * Marks the dispatcher methods this trait installs, so they can be told apart
 * from real class members when macros are registered or flushed
 */
const DISPATCHER = Symbol.for('orchestr.macro.dispatcher');

/** Per-class macro tables; the constructor chain provides inheritance */
const registries = new WeakMap<Function, Map<string, Macro>>();

/**
 * The macro table owned by a class (never inherited), created on demand
 */
function ownMacros(cls: Function): Map<string, Macro> {
  let macros = registries.get(cls);

  if (macros === undefined) {
    macros = new Map();
    registries.set(cls, macros);
  }

  return macros;
}

/**
 * A class followed by every ancestor constructor, nearest first
 */
function constructorChain(cls: any): Function[] {
  const chain: Function[] = [];

  let current = cls;

  while (typeof current === 'function') {
    chain.push(current);
    current = Object.getPrototypeOf(current);
  }

  return chain;
}

/**
 * Find the macro registered for a name, honouring subclass overrides
 */
function findMacro(cls: any, name: string): Macro | undefined {
  for (const candidate of constructorChain(cls)) {
    const macro = registries.get(candidate)?.get(name);

    if (macro !== undefined) {
      return macro;
    }
  }

  return undefined;
}

/**
 * The class name used in error messages - Laravel's `static::class`
 */
function className(cls: any): string {
  return (cls as any)?.name ?? String(cls);
}

/**
 * Whether a prototype member is one of the dispatchers installed here
 */
function isDispatcher(value: any): boolean {
  return typeof value === 'function' && (value as any)[DISPATCHER] === true;
}

/**
 * Install the dispatcher method that makes a macro callable as a real method.
 *
 * A class member that already exists wins, exactly like PHP: `__call()` never
 * runs for defined methods, so a macro may not shadow `handle()` or `get()`.
 */
function installDispatcher(cls: Function, name: string): void {
  const prototype = (cls as any).prototype;

  if (prototype !== undefined && prototype !== null) {
    const existing = prototype[name];

    if (existing === undefined || isDispatcher(existing)) {
      defineDispatcher(prototype, name, (instance, args) => macroCall(instance, name, args));
    }
  }

  // PHP reaches static macros through `__callStatic()`; the constructor gets the
  // same treatment here, minus the collision with real statics.
  const staticMember = (cls as any)[name];

  if (staticMember === undefined || isDispatcher(staticMember)) {
    defineDispatcher(cls, name, (_thisArg, args) => staticMacroCall(cls, name, args));
  }
}

/**
 * Define one dispatcher, binding the call back through the macro registry
 */
function defineDispatcher(owner: any, name: string, invoke: (self: any, args: any[]) => any): void {
  const dispatcher: Macro = function (this: any, ...args: any[]) {
    return invoke(this, args);
  };

  Object.defineProperty(dispatcher, DISPATCHER, { value: true, enumerable: false });

  Object.defineProperty(owner, name, {
    value: dispatcher,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

/**
 * Remove the dispatchers for a name from the class' own prototype and statics
 */
function removeDispatchers(cls: Function, name: string): void {
  const prototype = (cls as any).prototype;

  if (prototype !== undefined && isDispatcher(prototype[name])) {
    delete prototype[name];
  }

  if (isDispatcher((cls as any)[name])) {
    delete (cls as any)[name];
  }
}

/**
 * Register a custom macro on a class
 * Laravel: Macroable::macro()
 */
export function registerMacro(cls: Function, name: string, macro: Macro): void {
  if (typeof name !== 'string' || name === '') {
    throw new Error('A macro name must be a non-empty string.');
  }

  if (name === 'constructor') {
    throw new Error('The macro name [constructor] is reserved.');
  }

  if (typeof macro !== 'function') {
    throw new Error(`The macro [${name}] must be a callable.`);
  }

  ownMacros(cls).set(name, macro);

  installDispatcher(cls, name);
}

/**
 * Determine whether a macro is registered on the class or any of its parents
 * Laravel: Macroable::hasMacro()
 */
export function hasMacro(cls: any, name: string): boolean {
  return findMacro(cls, name) !== undefined;
}

/**
 * Look a macro up without calling it
 */
export function getMacro(cls: any, name: string): Macro | undefined {
  return findMacro(cls, name);
}

/**
 * Remove every macro registered directly on a class - inherited macros stay
 * Laravel: Macroable::flushMacros()
 */
export function flushMacros(cls: Function): void {
  const macros = registries.get(cls);

  if (macros === undefined) {
    return;
  }

  for (const name of macros.keys()) {
    removeDispatchers(cls, name);
  }

  registries.delete(cls);
}

/**
 * The callable methods of a mixin source: an object's own function-valued
 * properties plus its (own and inherited) prototype methods, which is what
 * PHP's reflection over public / protected methods yields.
 */
function mixinMethods(mixin: any): Array<[string, Macro]> {
  const found: Array<[string, Macro]> = [];
  const seen = new Set<string>();

  const collect = (source: object): void => {
    for (const key of [...Object.getOwnPropertyNames(source), ...Object.getOwnPropertySymbols(source)]) {
      if (typeof key === 'symbol' || seen.has(key) || key === 'constructor') {
        continue;
      }

      const descriptor = Object.getOwnPropertyDescriptor(source, key);

      // Accessors may throw on read; only plain value methods are mixed in.
      if (descriptor === undefined || typeof descriptor.value !== 'function') {
        continue;
      }

      seen.add(key);
      found.push([key, descriptor.value as Macro]);
    }
  };

  collect(mixin);

  let prototype = Object.getPrototypeOf(mixin);

  while (prototype !== null && prototype !== Object.prototype) {
    collect(prototype);
    prototype = Object.getPrototypeOf(prototype);
  }

  return found;
}

/**
 * Mix another object into a class: every method of the object becomes a macro
 * Laravel: Macroable::mixin()
 */
export function mixinMacros(cls: Function, mixin: object, replace: boolean = true): void {
  if (mixin === null || mixin === undefined) {
    throw new Error('A mixin target is required.');
  }

  for (const [name, method] of mixinMethods(mixin)) {
    if (!replace && hasMacro(cls, name)) {
      continue;
    }

    registerMacro(cls, name, method);
  }
}

/**
 * Call a macro with an object as its `$this`
 * Laravel: Macroable::__call()
 *
 * The macro is resolved from the instance' own class chain, so an instance of a
 * subclass sees the macro its parent registered (or its own override).
 */
export function macroCall(instance: any, name: string, args: any[] = []): any {
  const cls = typeof instance === 'function' ? instance : instance?.constructor;
  const macro = findMacro(cls, name);

  if (macro === undefined) {
    throw new Error(`Method ${className(cls)}::${name} does not exist.`);
  }

  return macro.apply(instance, args);
}

/**
 * Call a macro statically, with the class itself as `$this`
 * Laravel: Macroable::__callStatic()
 */
export function staticMacroCall(cls: any, name: string, args: any[] = []): any {
  const macro = findMacro(cls, name);

  if (macro === undefined) {
    throw new Error(`Method ${className(cls)}::${name} does not exist.`);
  }

  return macro.apply(cls, args);
}

/**
 * Give an existing class the macro API without forcing it to extend
 * `Macroable`. Statics are installed non-enumerable and inherited through the
 * class chain, so `SomeClass.macro(...)` works exactly as in Laravel.
 *
 * Laravel: applying `use Macroable;` to a class
 */
export function applyMacroable<T extends Function>(cls: T): T & MacroableStatics {
  const target = cls as T & MacroableStatics;

  const definitions: Record<keyof MacroableStatics, PropertyDescriptor> = {
    macro: {
      value: function (this: Function, name: string, macro: Macro): void {
        registerMacro(this, name, macro);
      },
      writable: true,
      enumerable: false,
      configurable: true,
    },
    hasMacro: {
      value: function (this: Function, name: string): boolean {
        return hasMacro(this, name);
      },
      writable: true,
      enumerable: false,
      configurable: true,
    },
    flushMacros: {
      value: function (this: Function): void {
        flushMacros(this);
      },
      writable: true,
      enumerable: false,
      configurable: true,
    },
    mixin: {
      value: function (this: Function, mixin: object, replace: boolean = true): void {
        mixinMacros(this, mixin, replace);
      },
      writable: true,
      enumerable: false,
      configurable: true,
    },
  };

  for (const [name, descriptor] of Object.entries(definitions)) {
    // Never overwrite a class' own implementation of these names.
    if (!Object.prototype.hasOwnProperty.call(target, name)) {
      Object.defineProperty(target, name, descriptor);
    }
  }

  return target;
}

/**
 * Macroable - base class flavour of the trait
 *
 * Extend it to hand a class the `macro` / `hasMacro` / `flushMacros` / `mixin`
 * statics, plus `macroCall()` for explicit dynamic dispatch.
 */
export class Macroable {
  /**
   * Register a custom macro
   * Laravel: Macroable::macro()
   */
  static macro(this: Function, name: string, macro: Macro): void {
    registerMacro(this, name, macro);
  }

  /**
   * Determine whether a macro is registered
   * Laravel: Macroable::hasMacro()
   */
  static hasMacro(this: Function, name: string): boolean {
    return hasMacro(this, name);
  }

  /**
   * Remove every macro registered on this class
   * Laravel: Macroable::flushMacros()
   */
  static flushMacros(this: Function): void {
    flushMacros(this);
  }

  /**
   * Mix another object's methods into this class
   * Laravel: Macroable::mixin()
   */
  static mixin(this: Function, mixin: object, replace: boolean = true): void {
    mixinMacros(this, mixin, replace);
  }

  /**
   * Dynamically call a macro by name, with this instance as `$this`
   * Laravel: Macroable::__call()
   */
  macroCall(name: string, ...args: any[]): any {
    return macroCall(this, name, args);
  }
}
