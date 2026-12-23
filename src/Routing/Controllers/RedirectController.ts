/**
 * RedirectController - the invokable action behind Route::redirect()
 *
 * Laravel registers redirect routes with a controller string action and the
 * destination/status as route *defaults*, which keeps them serializable for
 * route caching; Orchestr mirrors that shape: the Router binds this class
 * under its name in the container and the redirect route carries
 * `defaults('destination', ...)` / `defaults('status', ...)`.
 *
 * Laravel: Illuminate\Routing\RedirectController
 */

import type { Request } from '../Request';
import type { Route } from '../Route';
import { RedirectResponse } from '../Responses/RedirectResponse';

export class RedirectController {
  /**
   * Redirect to the destination and status carried in the route defaults
   */
  public __invoke(request: Request): RedirectResponse {
    const route = request.route() as Route | undefined;
    const destination = String(route?.parameter('destination') ?? '/');
    const status = Number(route?.parameter('status') ?? 302);

    return new RedirectResponse(destination, status);
  }
}
