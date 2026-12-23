/**
 * Pipeline Class
 *
 * A TypeScript port of `Illuminate\Pipeline\Pipeline`: the onion the framework
 * runs everything through - HTTP middleware, job middleware, and any userland flow
 * that wants layers around a destination.
 *
 * `send(passable)` names what travels, `through([...])` / `pipe(...)` stack the
 * layers, and `then(destination)` runs them innermost-first so every layer can act
 * before it calls `next(passable)` and after. A layer that never calls `next`
 * short-circuits the run, and whatever it returns becomes the result.
 *
 * Pipes take the shapes Laravel takes: closures, objects with a `handle` method (or
 * whatever `via()` names), invokable objects, `[instance, 'method']` callable pairs,
 * container binding names, and `Name:arg1,arg2` parameterised names.
 *
 * @example
 * ```typescript
 * const result = await new Pipeline()
 *   .send({ hits: [] as string[] })
 *   .through([
 *     (passable, next) => {
 *       passable.hits.push('outer:before');
 *       const outcome = next(passable);
 *       passable.hits.push('outer:after');
 *       return outcome;
 *     },
 *   ])
 *   .then((passable) => {
 *     passable.hits.push('destination');
 *     return passable.hits;
 *   });
 * // ['outer:before', 'destination', 'outer:after']
 * ```
 *
 * Laravel: Illuminate\Pipeline\Pipeline
 */

import type { Container } from '@/Container/Container';
import { applyCondition } from './Traits/Conditionable';
import { Macroable } from './Traits/Macroable';

/** The continuation a pipe receives: call it to carry on through the pipeline */
export type PipeNext<TPassable = any> = (passable?: TPassable) => any;

/** A pipe written as a closure */
export type PipeClosure<TPassable = any> = (passable: TPassable, next: PipeNext<TPassable>, ...args: any[]) => any;

/** An object pipe: Laravel's middleware class instance */
export interface PipeObject<TPassable = any> {
  handle?: (passable: TPassable, next: PipeNext<TPassable>, ...args: any[]) => any;
  __invoke?: (passable: TPassable, next: PipeNext<TPassable>, ...args: any[]) => any;
  [key: string]: any;
}

/** A pipe definition */
export type PipeDefinition<TPassable = any> =
  | PipeClosure<TPassable>
  | PipeObject<TPassable>
  | (new (...args: any[]) => PipeObject<TPassable>)
  | string
  | [object, string];

/** A normalised pipe, ready to run */
type ResolvedPipe<TPassable = any> = (passable: TPassable, next: PipeNext<TPassable>) => any;

export class Pipeline<TPassable = any, TResult = any> extends Macroable {
  /** The container implementation */
  protected containerInstance?: Container;

  /** The object being passed through the pipeline */
  protected passable?: TPassable;

  /** The array of class pipes */
  protected pipesList: PipeDefinition<TPassable>[] = [];

  /** The method to call on each pipe */
  protected method: string = 'handle';

  /** Runs after the pipeline ends, whatever the outcome */
  protected finallyCallback?: (passable: TPassable) => any;

  /**
   * Create a new class instance
   * Laravel: Pipeline::__construct()
   */
  constructor(container?: Container) {
    super();

    this.containerInstance = container;
  }

  /**
   * Set the object being sent through the pipeline
   * Laravel: Pipeline::send()
   */
  send(passable: TPassable): this {
    this.passable = passable;

    return this;
  }

  /**
   * Set the array of pipes
   * Laravel: Pipeline::through()
   */
  through(pipes: PipeDefinition<TPassable>[] | PipeDefinition<TPassable>): this {
    this.pipesList =
      Array.isArray(pipes) && !Pipeline.isCallablePair(pipes)
        ? [...(pipes as PipeDefinition<TPassable>[])]
        : [pipes as PipeDefinition<TPassable>];

    return this;
  }

  /**
   * Push additional pipes onto the pipeline
   * Laravel: Pipeline::pipe()
   */
  pipe(...pipes: Array<PipeDefinition<TPassable> | PipeDefinition<TPassable>[]>): this {
    for (const each of pipes) {
      if (Array.isArray(each) && !Pipeline.isCallablePair(each)) {
        this.pipesList.push(...each);
      } else {
        this.pipesList.push(each as PipeDefinition<TPassable>);
      }
    }

    return this;
  }

  /**
   * Set the method to call on the pipes
   * Laravel: Pipeline::via()
   */
  via(method: string): this {
    this.method = method;

    return this;
  }

  /**
   * Run the pipeline with a final destination callback
   * Laravel: Pipeline::then()
   */
  async then(destination: (passable: TPassable) => any): Promise<TResult> {
    let stack: PipeNext<TPassable> = async (passable) => {
      try {
        return await destination(passable as TPassable);
      } catch (error) {
        return this.handleException(passable, error);
      }
    };

    for (const pipe of [...this.pipes()].reverse()) {
      const next = stack;

      stack = async (passable) => {
        try {
          return await this.runPipe(pipe, passable as TPassable, next);
        } catch (error) {
          return this.handleException(passable, error);
        }
      };
    }

    try {
      return (await stack(this.passable)) as TResult;
    } finally {
      if (this.finallyCallback !== undefined) {
        await this.finallyCallback(this.passable as TPassable);
      }
    }
  }

  /**
   * Run the pipeline and return the result
   * Laravel: Pipeline::thenReturn()
   */
  async thenReturn(): Promise<TResult> {
    return this.then((passable) => passable) as Promise<TResult>;
  }

  /**
   * Set a callback to run after the pipeline ends, whatever the outcome
   * Laravel: Pipeline::finally()
   */
  finally(callback: (passable: TPassable) => any): this {
    this.finallyCallback = callback;

    return this;
  }

  /**
   * Get the array of configured pipes
   * Laravel: Pipeline::pipes()
   */
  protected pipes(): PipeDefinition<TPassable>[] {
    return this.pipesList;
  }

  /**
   * Whether an array is Laravel's `[instance, 'method']` callable pair rather
   * than a list of pipes
   */
  private static isCallablePair(value: any[]): boolean {
    return value.length === 2 && typeof value[0] === 'object' && typeof value[1] === 'string';
  }

  /**
   * Run one pipe, handing it the continuation
   */
  protected async runPipe(
    pipe: PipeDefinition<TPassable>,
    passable: TPassable,
    next: PipeNext<TPassable>
  ): Promise<any> {
    return this.handleCarry(await this.resolvePipe(pipe)(passable, next));
  }

  /**
   * Normalise any accepted pipe shape into a `(passable, next)` closure
   * Laravel: Pipeline::carry()
   */
  protected resolvePipe(pipe: PipeDefinition<TPassable>): ResolvedPipe<TPassable> {
    // A closure pipe is the middleware itself.
    if (typeof pipe === 'function' && !this.isPipeClass(pipe)) {
      return pipe as ResolvedPipe<TPassable>;
    }

    // `[instance, 'method']` mirrors PHP callable arrays.
    if (Array.isArray(pipe)) {
      const [instance, method] = pipe;

      return (passable, next) => this.invokeOn(instance, method, passable, next);
    }

    // A string names a container binding, optionally with `Name:arg1,arg2`.
    if (typeof pipe === 'string') {
      return (passable, next) => {
        const [name, parameters] = this.parsePipeString(pipe);
        const instance = this.getContainer().make<PipeObject<TPassable>>(name);

        return this.invokeOn(instance, this.method, passable, next, parameters);
      };
    }

    // A class resolves through the container before it runs.
    if (typeof pipe === 'function') {
      return (passable, next) => {
        const instance = this.getContainer().make<PipeObject<TPassable>>(
          pipe as new (...args: any[]) => PipeObject<TPassable>
        );

        return this.invokeOn(instance, this.method, passable, next);
      };
    }

    // An object is already an instance: call its pipe method, or fall back to
    // `__invoke` the way Laravel falls back to calling the object itself.
    return (passable, next) => this.invokeOn(pipe, this.method, passable, next);
  }

  /**
   * Whether a function is a middleware class rather than a closure
   */
  protected isPipeClass(fn: any): boolean {
    const prototype = fn?.prototype;

    return (
      prototype !== undefined &&
      prototype !== null &&
      (typeof prototype[this.method] === 'function' || typeof prototype.__invoke === 'function')
    );
  }

  /**
   * Call a pipe's method, falling back to `__invoke` the way Laravel's
   * `method_exists(...) ? ... : $pipe(...$parameters)` does
   */
  protected invokeOn(
    instance: any,
    method: string,
    passable: TPassable,
    next: PipeNext<TPassable>,
    extra: any[] = []
  ): any {
    const parameters = [passable, next, ...extra];

    if (instance !== null && typeof instance[method] === 'function') {
      return instance[method](...parameters);
    }

    if (typeof instance === 'function') {
      return instance(...parameters);
    }

    if (typeof instance?.__invoke === 'function') {
      return instance.__invoke(...parameters);
    }

    throw new Error(`Pipe [${this.describe(instance, method)}] must expose a ${method}() method.`);
  }

  /**
   * Parse full pipe string to get name and parameters
   * Laravel: Pipeline::parsePipeString()
   */
  protected parsePipeString(pipe: string): [string, string[]] {
    const [name, rest] = pipe.split(':', 2);

    return [name, rest === undefined || rest === '' ? [] : rest.split(',')];
  }

  /**
   * Get the container instance
   * Laravel: Pipeline::getContainer()
   */
  protected getContainer(): Container {
    if (this.containerInstance === undefined || this.containerInstance === null) {
      throw new Error('A container instance has not been passed to the Pipeline.');
    }

    return this.containerInstance;
  }

  /**
   * Set the container instance
   * Laravel: Pipeline::setContainer()
   */
  setContainer(container: Container): this {
    this.containerInstance = container;

    return this;
  }

  /**
   * Handle the value returned from each pipe before passing it to the next
   * Laravel: Pipeline::handleCarry()
   */
  protected handleCarry(carry: any): any {
    return carry;
  }

  /**
   * Handle an exception raised anywhere in the pipeline
   * Laravel: Pipeline::handleException()
   *
   * The generic pipeline re-throws, so failures reach the caller; subclasses
   * (Laravel's routing pipeline, for one) catch and convert them.
   */
  protected handleException(_passable: any, error: unknown): never {
    throw error;
  }

  /**
   * A readable label for error messages
   */
  protected describe(instance: any, method: string): string {
    const name =
      typeof instance === 'function' ? instance.name || 'anonymous' : (instance?.constructor?.name ?? String(instance));

    return `${name}::${method}`;
  }

  /**
   * Apply the callback if the given value is (or resolves to) truthy
   * Laravel: Conditionable::when() (Pipeline uses the trait)
   */
  when(...args: any[]): any {
    return applyCondition(false, this, args);
  }

  /**
   * Apply the callback if the given value is (or resolves to) falsy
   * Laravel: Conditionable::unless() (Pipeline uses the trait)
   */
  unless(...args: any[]): any {
    return applyCondition(true, this, args);
  }
}
