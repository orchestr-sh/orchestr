/**
 * ShareErrorsFromSession middleware
 *
 * Makes the validation errors flashed by the previous request available to
 * every view as the `errors` variable, hydrating the session payload into a
 * ViewErrorBag so `@error`, `$errors->first('email')` and named-bag lookups
 * all read the same containers (DRY). Runs after StartSession.
 *
 * Laravel: Illuminate\View\Middleware\ShareErrorsFromSession
 */

import type { Middleware } from '@/Routing/Pipeline';
import type { ViewFactory } from '@/View/ViewFactory';
import { getGlobalApp } from '@/Support/helpers';
import { ViewErrorBag } from '@/Support/ViewErrorBag';

/**
 * Build the sharing middleware for a specific view factory - the seam for
 * testing and for apps managing their own factory instance
 */
export function makeShareErrorsFromSession(factory: ViewFactory): Middleware {
  const middleware: Middleware = (req, _res, next) => {
    const errors = req.hasSession() ? ViewErrorBag.from(req.session().get('errors')) : new ViewErrorBag();

    factory.share('errors', errors);

    return next();
  };

  return middleware;
}

/**
 * The container-resolved middleware, ready for the Kernel's global stack
 * or the 'web' group; no-ops until the view services are registered
 * Laravel: the middleware alias 'ShareErrorsFromSession'
 */
export const ShareErrorsFromSession: Middleware = (req, res, next) => {
  const app = getGlobalApp();

  if (!app || !app.bound('view')) {
    return next();
  }

  return makeShareErrorsFromSession(app.make<ViewFactory>('view'))(req, res, next);
};
