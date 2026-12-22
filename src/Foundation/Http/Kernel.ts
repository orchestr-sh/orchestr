import { IncomingMessage, ServerResponse, createServer, Server } from 'http';
import type { DeferredCallbackRegistryContract } from '@/Concurrency/Contracts/DeferredCallbackRegistry';
import type { CookieQueueingFactory } from '@/Cookie/Contracts/QueueingFactory';
import type { Handler } from '@/Foundation/Exceptions';
import type { ContextRepositoryContract } from '@/Log/Context/Contracts/ContextRepository';
import type { Middleware, MiddlewareArgument } from '@/Routing/Pipeline';
import { Application } from '@/Foundation/Application';
import { resolveExceptionHandler } from '@/Foundation/Exceptions';
import { Pipeline } from '@/Routing/Pipeline';
import { Request } from '@/Routing/Request';
import { Response } from '@/Routing/Response';
import { Router } from '@/Routing/Router';

/**
 * HTTP Kernel - Handles incoming HTTP requests
 * Laravel's Illuminate\Foundation\Http\Kernel
 */
export class Kernel {
  protected app: Application;
  protected router: Router;
  protected middleware: MiddlewareArgument[] = [];
  protected server?: Server;
  protected exceptionHandler?: Handler;

  constructor(app: Application) {
    this.app = app;
    this.router = app.make<Router>('router');
    // The same container-resolved handler serves Kernel.handle() and
    // Router.dispatch(), so both answer errors identically
    this.exceptionHandler = resolveExceptionHandler(app);
  }

  /**
   * Handle an incoming HTTP request
   * Laravel: $kernel->handle($request)
   *
   * Laravel gets request isolation from process isolation: each request boots
   * a fresh scoped log-context Repository. One Node server serves many live
   * requests at once, so the kernel wraps the entire request (routing,
   * middleware, exception handling included) in a fresh log-context async
   * scope instead: values added during the request are visible to everything
   * the request does - logging, queued dispatches - and are dropped when it
   * finishes, so concurrent and subsequent requests never observe them.
   *
   * When the Concurrency component is registered, the request additionally
   * runs inside a deferred-callback scope: work parked with
   * `Concurrency.defer(...)` executes only after the response has been sent
   * (once the pipeline resolves, everything has been flushed to the
   * transport), exactly once, and only for the request that deferred it -
   * Laravel's terminate-after-response behaviour with per-request isolation.
   * Callbacks still skipped on 4xx/5xx responses are the ones not marked
   * `always` (Laravel: the same status gate in its deferred flush).
   */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const context = this.logContext();
    const deferred = this.deferredCallbacks();

    const run = () =>
      context ? context.scope(() => this.handleWithinContext(req, res)) : this.handleWithinContext(req, res);

    if (deferred) {
      return deferred.scope(run, () => res.statusCode < 400);
    }

    return run();
  }

  /**
   * The log-context repository the kernel opens a request scope with, when
   * ContextServiceProvider is registered. Type-only contract dependency, so
   * Foundation never imports the Log subsystem at runtime.
   */
  private logContext(): ContextRepositoryContract | null {
    if (!this.app.bound('log.context')) {
      return null;
    }

    return this.app.make<ContextRepositoryContract>('log.context');
  }

  /**
   * The deferred-callback registry the kernel opens a request scope with, when
   * ConcurrencyServiceProvider is registered. Type-only contract dependency,
   * so Foundation never imports the Concurrency subsystem at runtime.
   * Laravel: DeferredCallbackCollection resolved during Kernel::terminate()
   */
  private deferredCallbacks(): DeferredCallbackRegistryContract | null {
    if (!this.app.bound('concurrency.deferred')) {
      return null;
    }

    return this.app.make<DeferredCallbackRegistryContract>('concurrency.deferred');
  }

  private async handleWithinContext(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const request = new Request(req);
    const response = new Response(res);

    try {
      // Parse request body - Laravel's Symfony layer fills the parameter and
      // file bags for any method that carries a body, DELETE included
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
        await request.parseBody();
      }

      // Run global middleware then dispatch to router
      await this.sendRequestThroughRouter(request, response);
    } catch (error) {
      // Report through and render with the shared exception handler; errors
      // already answered by the Router never surface here
      await this.getExceptionHandler().handle(request, error, response);
    } finally {
      // Node servers outlive individual requests, so `scoped()` bindings
      // reset here the way Laravel's scoped container resets between
      // requests: every request gets a fresh scope.
      this.app.forgetScopedInstances();

      // ...and so does the cookie jar: whatever a request queued but never
      // got to send cannot ride along on the next one
      this.forgetQueuedCookies();
    }
  }

  /**
   * Drop any cookies still parked in the application's jar once the request
   * is over. The middleware already empties it onto the response; this is the
   * safety net for requests that ended before headers were written.
   * Laravel: the per-request container holding a per-request jar
   */
  private forgetQueuedCookies(): void {
    if (!this.app.resolved('cookie')) {
      return;
    }

    try {
      this.app.make<CookieQueueingFactory>('cookie').flushQueuedCookies();
    } catch {
      // A jar that cannot be resolved has nothing to clean up
    }
  }

  /**
   * Send the request through the router
   */
  private async sendRequestThroughRouter(request: Request, response: Response): Promise<void> {
    const pipeline = new Pipeline(request, response);

    await pipeline.through(this.router.resolveMiddleware(this.middleware)).run(async () => {
      await this.router.dispatch(request, response);
    });
  }

  /**
   * The shared exception handler, resolved from the container
   * Laravel: Kernel::getExceptionHandler() via the contract binding
   */
  public getExceptionHandler(): Handler {
    this.exceptionHandler ??= resolveExceptionHandler(this.app);
    return this.exceptionHandler;
  }

  /**
   * Drop the memoised exception handler so the next handle resolves the
   * container's current binding again - the seam tests use after swapping
   * the handler (withoutExceptionHandling)
   */
  public forgetExceptionHandler(): void {
    this.exceptionHandler = undefined;
  }

  /**
   * Add global middleware to the Kernel's stack; the stack runs once around
   * every request instead of middleware being declared per route. Entries are
   * middleware functions or registered alias/group names.
   * Laravel: Kernel::$middleware
   */
  public use(middleware: MiddlewareArgument | MiddlewareArgument[]): this {
    const middlewares = Array.isArray(middleware) ? middleware : [middleware];
    this.middleware.push(...middlewares);
    return this;
  }

  /**
   * Insert middleware at the front of the Kernel's global stack - the seam
   * framework middleware like CORS uses to run before every app-registered
   * global middleware, so preflight requests never touch session or CSRF
   * Laravel: the ordered Kernel::$middleware array
   */
  public prepend(middleware: MiddlewareArgument | MiddlewareArgument[]): this {
    const middlewares = Array.isArray(middleware) ? middleware : [middleware];
    this.middleware.unshift(...middlewares);
    return this;
  }

  /**
   * The Kernel's global middleware stack, in registration order
   */
  public getMiddleware(): MiddlewareArgument[] {
    return [...this.middleware];
  }

  /**
   * Register a named middleware alias usable by global middleware, route
   * groups and ->middleware('name')
   * Laravel: Router::aliasMiddleware() (synced from the Kernel)
   */
  public middlewareAlias(name: string, middleware: Middleware): this {
    this.router.aliasMiddleware(name, middleware);
    return this;
  }

  /**
   * Register a named group of middleware that expands wherever the group
   * name is referenced
   * Laravel: Router::middlewareGroup() (synced from the Kernel)
   */
  public middlewareGroup(name: string, middleware: MiddlewareArgument[]): this {
    this.router.middlewareGroup(name, middleware);
    return this;
  }

  /**
   * Set the relative ordering used to sort gathered middleware
   * Laravel: Router::middlewarePriority() (synced from the Kernel)
   */
  public middlewarePriority(middleware: MiddlewareArgument[]): this {
    this.router.middlewarePriority(middleware);
    return this;
  }

  /**
   * Add middleware to the start of a middleware group, creating the group
   * when it does not exist yet
   * Laravel: Router::prependMiddlewareToGroup()
   */
  public prependMiddlewareToGroup(name: string, ...middleware: MiddlewareArgument[]): this {
    this.router.prependMiddlewareToGroup(name, ...middleware);
    return this;
  }

  /**
   * Add middleware to the end of a middleware group, creating the group when
   * it does not exist yet
   * Laravel: Router::appendMiddlewareToGroup()
   */
  public appendMiddlewareToGroup(name: string, ...middleware: MiddlewareArgument[]): this {
    this.router.appendMiddlewareToGroup(name, ...middleware);
    return this;
  }

  /**
   * Start the HTTP server
   * Laravel equivalent: php artisan serve
   */
  public listen(port: number = 3000, host: string = 'localhost', callback?: () => void): Server {
    this.server = createServer((req, res) => {
      this.handle(req, res);
    });

    this.server.listen(port, host, () => {
      console.log(`Server running at http://${host}:${port}/`);
      if (callback) callback();
    });

    return this.server;
  }

  /**
   * Stop the HTTP server
   */
  public close(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.server) {
        this.server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      } else {
        resolve();
      }
    });
  }

  /**
   * Get the application instance
   */
  public getApplication(): Application {
    return this.app;
  }
}
