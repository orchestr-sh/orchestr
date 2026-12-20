/**
 * AddQueuedCookiesToResponse middleware
 *
 * Carries every cookie the jar queued - from a controller, a guard, or
 * another middleware - onto the response, without any of them needing the
 * transport. Attaching happens through the `Response.beforeSend` seam, so the
 * cookies are read at header-flush time: whatever the route queued while
 * running is still picked up, cookies set directly on the response are kept,
 * and each queued cookie is written exactly once. Draining the queue in the
 * same step is what keeps request two from starting with request one's
 * cookies still parked.
 *
 * Laravel: Illuminate\Cookie\Middleware\AddQueuedCookiesToResponse
 *
 * @example
 * ```typescript
 * kernel.use(AddQueuedCookiesToResponse);
 *
 * router.get('/theme', (req, res) => {
 *   cookie().queue('theme', 'dark', 60 * 24);
 *
 *   return res.send('ok'); // the cookie arrives with this response
 * });
 * ```
 */

import type { CookieQueueingFactory } from '@/Cookie/Contracts/QueueingFactory';
import type { Middleware } from '@/Routing/Pipeline';
import { getGlobalApp } from '@/Support/helpers';

/**
 * The application's cookie jar; null when the CookieServiceProvider (or an
 * equivalent binding) is not registered
 */
export function resolveCookieJar(): CookieQueueingFactory | null {
  const app = getGlobalApp();

  if (!app || !app.bound('cookie')) {
    return null;
  }

  try {
    return app.make<CookieQueueingFactory>('cookie');
  } catch {
    return null;
  }
}

/**
 * Build the middleware over an explicit jar - the seam for tests and for apps
 * that keep their own CookieJar instance
 */
export function makeAddQueuedCookiesToResponse(jar: () => CookieQueueingFactory | null = resolveCookieJar): Middleware {
  const middleware: Middleware = (req, res, next) => {
    const cookies = jar();

    if (cookies) {
      res.beforeSend(() => {
        // Snapshot then drain: the response gets each queued cookie once and
        // the queue starts empty for the next request
        for (const cookie of cookies.getQueuedCookies()) {
          res.cookie(cookie);
        }

        cookies.flushQueuedCookies();
      });
    }

    return next();
  };

  return middleware;
}

/**
 * The container-resolved cookie middleware, ready for the Kernel's global
 * stack or a route group
 * Laravel: Kernel::$middleware's AddQueuedCookiesToResponse entry
 */
export const AddQueuedCookiesToResponse: Middleware = (req, res, next) =>
  makeAddQueuedCookiesToResponse()(req, res, next);
