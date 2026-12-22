/**
 * VerifyCsrfToken middleware - compatibility alias
 *
 * The CSRF middleware moved to the framework HTTP layer as
 * `PreventRequestForgery` (Laravel 13), where token verification is joined by
 * `Sec-Fetch-Site` origin checks. This module keeps the historical exports
 * working: `VerifyCsrfToken` and `makeVerifyCsrfToken()` are the same
 * middleware, so `kernel.use(StartSession, VerifyCsrfToken)` and
 * `makeVerifyCsrfToken({ except: [...] })` continue to behave exactly as
 * before - now also passing same-origin unsafe requests without a token.
 *
 * Laravel: Illuminate\Foundation\Http\Middleware\VerifyCsrfToken
 *
 * @deprecated Import PreventRequestForgery / makePreventRequestForgery from
 * '@/Foundation/Http/Middleware/PreventRequestForgery' instead.
 */

import type { RequestForgeryOptions } from '@/Foundation/Http/Middleware/PreventRequestForgery';
import type { Middleware } from '@/Routing/Pipeline';
import {
  makePreventRequestForgery,
  PreventRequestForgeryMiddleware,
  XSRF_COOKIE_NAME,
} from '@/Foundation/Http/Middleware/PreventRequestForgery';

export { XSRF_COOKIE_NAME };

/**
 * The options the CSRF middleware binds itself with
 * Laravel: VerifyCsrfToken's instance configuration
 */
export type CsrfOptions = RequestForgeryOptions;

/**
 * Build a CSRF middleware; the options bind it explicitly, otherwise it reads
 * its exclusions from the `csrf` configuration at request time
 * Laravel: VerifyCsrfToken
 *
 * @deprecated Use makePreventRequestForgery
 */
export function makeVerifyCsrfToken(options: CsrfOptions = {}): Middleware {
  return makePreventRequestForgery(options);
}

/**
 * The container/config-driven CSRF middleware, ready for the Kernel's global
 * stack or a route group
 * Laravel: Kernel::$middleware[] / the 'web' group
 *
 * @deprecated Use PreventRequestForgeryMiddleware
 */
export const VerifyCsrfToken: Middleware = PreventRequestForgeryMiddleware;
