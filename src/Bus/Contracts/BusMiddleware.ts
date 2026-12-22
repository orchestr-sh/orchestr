/**
 * Bus Middleware Contract
 *
 * Command middleware piped through `Bus.pipeThrough(...)`. It wraps the
 * *dispatch* of a command - the command plus a `next` callback flow through
 * the bus pipeline, exactly like Laravel's `$this->pipeline->send($command)
 * ->through($this->pipes)->then($callback)` in `Illuminate\Bus\Dispatcher`.
 *
 * This is deliberately distinct from per-job *worker* middleware
 * (`JobMiddleware`, which receives the driver-level job and a zero-arg
 * `next()` while a worker executes it). Bus middleware runs at dispatch time
 * for both synchronous and queued dispatch: calling `next(command)` continues
 * the routing, so a queueable job is still pushed onto its queue instead of
 * being executed inline.
 *
 * @example
 * ```typescript
 * Bus.pipeThrough([
 *   (command, next) => {
 *     trace.push(`before:${command.constructor.name}`);
 *     return next(command);
 *   },
 * ]);
 * ```
 */

/**
 * Continue the pipeline, optionally with a (mutated or replaced) command.
 * Omitting the argument forwards the command this middleware received.
 */
export type BusMiddlewareNext = (command?: any) => any;

/**
 * Class-based command middleware (Laravel: object pipes with a handle method).
 */
export interface BusMiddleware {
  handle(command: any, next: BusMiddlewareNext): any;
}

/**
 * Callable object pipes (Laravel supports __invoke objects too).
 */
export interface BusMiddlewareInvokable {
  __invoke(command: any, next: BusMiddlewareNext): any;
}

/**
 * A single pipe: an instance, a closure, a container-bound class (constructor
 * reference resolved with dependency injection), or a container binding name.
 */
export type BusMiddlewarePipe =
  | BusMiddleware
  | BusMiddlewareInvokable
  | ((command: any, next: BusMiddlewareNext) => any)
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  | Function
  | string;
