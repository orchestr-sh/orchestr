/**
 * QueueRoutes - class-based queue routing registry
 *
 * Central store for Laravel 13's `Queue::route(...)` rules: a job class gets a
 * default connection/queue once, and every dispatch through the queue manager
 * picks it up without any call site repeating the routing.
 *
 * ```typescript
 * Queue.route(ProcessPodcast, { connection: 'redis', queue: 'podcasts' });
 * ```
 *
 * Resolution walks the job instance's real class inheritance chain (concrete
 * class first, then each superclass), so the most specific registration wins.
 * A route registered against a base class applies to its subclasses - the
 * Laravel-compatible inheritance behaviour - and string targets only ever match
 * class names found on that chain: a name registered for *deserialization*
 * with `QueueManager.registerJob()` is a different registry and can never
 * route jobs by its alias.
 *
 * Both `QueueManager` and `QueueFake` resolve through this single registry, so
 * class routes behave identically against real drivers and test fakes.
 */

import type { Job } from './Job';

/**
 * Where a routed job class should be dispatched by default. Either half may
 * be omitted; an omitted half keeps the usual resolution (instance value,
 * then connection default).
 */
export interface QueueRouteOptions {
  connection?: string;
  queue?: string;
}

/**
 * What a route can target: the job class constructor (preferred - identity
 * matching through the inheritance chain; abstract base classes included,
 * since routes are never instantiated), its class name, or an array of either.
 */
export type JobRouteTarget = (abstract new (...args: any[]) => Job) | string;

/**
 * A job routed through the queue manager. Any class shape is accepted for the
 * lookup itself; wrapper jobs (CallQueuedListener, SendQueuedMailable, ...)
 * route exactly like user jobs.
 */
export type QueueRoutedJob = object;

export class QueueRoutes {
  /**
   * Registered routes, keyed by constructor (identity match) or class name
   * string. Single map: functions and strings are distinct keys, and within
   * one chain step an identity registration wins over a name registration.
   */
  protected static routes: Map<Function | string, QueueRouteOptions> = new Map();

  /**
   * Register the queue route for one or more job classes.
   *
   * Accepts the options object form `route(Job, { connection, queue })` and
   * Laravel's positional form `route(Job, queue, connection)`.
   *
   * @param target - Job class constructor, class name, or an array of either
   * @param options - Route options, or the queue name in positional form
   * @param connection - Connection name for the positional form
   */
  static route(
    target: JobRouteTarget | JobRouteTarget[],
    options: QueueRouteOptions | string = {},
    connection?: string
  ): void {
    const route = QueueRoutes.normalize(options, connection);

    for (const entry of Array.isArray(target) ? target : [target]) {
      QueueRoutes.routes.set(entry, route);
    }
  }

  /**
   * Resolve the route for a job instance by walking its actual class
   * inheritance chain. The most specific registration wins.
   *
   * @returns A copy of the route options, so callers can never mutate the
   * registered rule, or null when the job class is not routed.
   */
  static resolve(job: QueueRoutedJob): QueueRouteOptions | null {
    if (QueueRoutes.routes.size === 0) {
      return null;
    }

    for (const ctor of QueueRoutes.classChain(job)) {
      const route = QueueRoutes.routes.get(ctor) ?? (ctor.name ? QueueRoutes.routes.get(ctor.name) : undefined);

      if (route !== undefined) {
        return { ...route };
      }
    }

    return null;
  }

  /**
   * Remove the route registration(s) for the given class(es)/name(s)
   */
  static forget(target: JobRouteTarget | JobRouteTarget[]): void {
    for (const entry of Array.isArray(target) ? target : [target]) {
      QueueRoutes.routes.delete(entry);
    }
  }

  /**
   * Remove every registered route (test isolation)
   */
  static flush(): void {
    QueueRoutes.routes.clear();
  }

  /**
   * Snapshot of the registrations, for introspection and debugging
   */
  static all(): Array<{ target: JobRouteTarget; options: QueueRouteOptions }> {
    return Array.from(QueueRoutes.routes.entries()).map(([target, options]) => ({
      target: target as JobRouteTarget,
      options: { ...options },
    }));
  }

  /**
   * Normalize the options-object and positional forms into one route,
   * rejecting an empty registration rather than silently no-oping.
   */
  protected static normalize(options: QueueRouteOptions | string, connection?: string): QueueRouteOptions {
    const route: QueueRouteOptions =
      typeof options === 'string'
        ? { queue: options, connection }
        : { queue: options.queue, connection: options.connection };

    if (!route.connection && !route.queue) {
      throw new Error('Queue.route(...) requires at least one of connection or queue.');
    }

    return route;
  }

  /**
   * The job class and each of its superclasses, most specific first:
   * Sub -> Base -> Job -> ... stopping before the function root.
   */
  protected static classChain(job: QueueRoutedJob): Array<Function> {
    const chain: Array<Function> = [];
    let ctor: any = job?.constructor;

    while (typeof ctor === 'function' && ctor !== Function.prototype) {
      chain.push(ctor);
      ctor = Object.getPrototypeOf(ctor);
    }

    return chain;
  }
}
