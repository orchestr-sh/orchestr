/**
 * Pipeline - Command Middleware Pipeline
 *
 * A generic (non-HTTP) pipeline following Laravel's
 * Illuminate\Pipeline\Pipeline semantics: `send(passable)->through(pipes)
 * ->then(destination)`. The bus runs every dispatch through it so command
 * middleware registered with `Bus.pipeThrough(...)` executes in declared
 * (onion) order around the actual dispatch.
 *
 * Pipes accept every shape Laravel accepts: closures, middleware instances
 * with `handle(passable, next)`, invokable objects, container-bound classes,
 * and container binding names. A pipe that never calls `next` short-circuits
 * the dispatch and its return value becomes the dispatch result; a pipe may
 * also replace the command by calling `next(otherCommand)`.
 *
 * A fresh instance is built per dispatch (unlike PHP, one Node loop serves
 * concurrent dispatches, so pipeline state must never be shared).
 */

import type { Container } from '@/Container/Container';
import type {
  BusMiddleware,
  BusMiddlewareInvokable,
  BusMiddlewareNext,
  BusMiddlewarePipe,
} from './Contracts/BusMiddleware';

/**
 * A pipe normalised to a `(passable, next)` closure
 */
type ResolvedPipe = (passable: any, next: BusMiddlewareNext) => any;

export class Pipeline<TPassable = any> {
  protected passable?: TPassable;
  protected pipes: BusMiddlewarePipe[] = [];

  constructor(protected container?: Container) {}

  /**
   * Set the passable the pipeline should send through the pipes
   */
  send(passable: TPassable): this {
    this.passable = passable;
    return this;
  }

  /**
   * Set the pipes the passable travels through
   */
  through(pipes: BusMiddlewarePipe[]): this {
    this.pipes = [...pipes];
    return this;
  }

  /**
   * Run the pipeline, resolving to the destination's (or a short-circuiting
   * pipe's) return value.
   */
  async then(destination: (passable: TPassable) => any): Promise<any> {
    let carry: (passable: TPassable) => Promise<any> = async (passable) => destination(passable);

    for (let index = this.pipes.length - 1; index >= 0; index--) {
      const pipe = this.resolvePipe(this.pipes[index]);
      const downstream = carry;

      carry = async (passable) =>
        pipe(passable, async (modified?: any) =>
          downstream((modified === undefined ? passable : modified) as TPassable)
        );
    }

    return carry(this.passable as TPassable);
  }

  /**
   * Normalise one pipe definition into a `(passable, next)` closure.
   */
  protected resolvePipe(pipe: BusMiddlewarePipe): ResolvedPipe {
    if (typeof pipe === 'string') {
      return this.fromInstance(this.makePipe(pipe, `middleware [${pipe}]`));
    }

    if (typeof pipe === 'function') {
      // A class (prototype exposes handle/__invoke) resolves through the
      // container; a plain closure is the middleware itself.
      if (this.isPipeClass(pipe)) {
        return this.fromInstance(
          this.makePipe(pipe as new (...args: any[]) => BusMiddleware, (pipe as any).name || 'pipe')
        );
      }

      return pipe as ResolvedPipe;
    }

    return this.fromInstance(pipe as BusMiddleware | BusMiddlewareInvokable);
  }

  /**
   * Whether a function is a middleware class rather than a closure
   */
  protected isPipeClass(fn: any): boolean {
    const proto = fn?.prototype;

    return proto !== undefined && (typeof proto.handle === 'function' || typeof proto.__invoke === 'function');
  }

  /**
   * Build a pipe class / binding through the container (DI)
   */
  protected makePipe(concrete: any, label: string): BusMiddleware | BusMiddlewareInvokable {
    if (!this.container) {
      throw new Error(`Command middleware [${label}] requires the bus pipeline to have a container.`);
    }

    return this.container.make<BusMiddleware | BusMiddlewareInvokable>(concrete);
  }

  /**
   * Bind an instance pipe to its handle/__invoke method
   */
  protected fromInstance(instance: BusMiddleware | BusMiddlewareInvokable): ResolvedPipe {
    if (typeof (instance as BusMiddleware).handle === 'function') {
      const middleware = instance as BusMiddleware;
      return (passable, next) => middleware.handle(passable, next);
    }

    if (typeof (instance as BusMiddlewareInvokable).__invoke === 'function') {
      const invokable = instance as BusMiddlewareInvokable;
      return (passable, next) => invokable.__invoke(passable, next);
    }

    throw new Error('Command middleware must expose a handle(command, next) or __invoke(command, next) method.');
  }
}
