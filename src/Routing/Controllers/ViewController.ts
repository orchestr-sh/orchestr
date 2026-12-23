/**
 * ViewController - the invokable action behind Route::view()
 *
 * Laravel registers view routes with a controller string action and the
 * view/data/status/headers as route defaults so the route survives
 * serialization for route caching; Orchestr mirrors that shape: the Router
 * binds this class under its name in the container and the view route
 * carries those defaults.
 *
 * The action returns the View (rendered by the Router's response pipeline)
 * when a view factory is registered, and a plain HTML stand-in otherwise -
 * matching the historical fallback behaviour of Route::view().
 *
 * Laravel: Illuminate\Routing\ViewController
 */

import type { Application } from '@/Foundation/Application';
import type { ViewFactory } from '@/View/ViewFactory';
import type { Request } from '../Request';
import type { Response } from '../Response';
import type { Route } from '../Route';
import { ResponseObject } from '../Responses/ResponseObject';

export class ViewController {
  constructor(private app: Application) {}

  /**
   * Render the view named in the route defaults with the accompanying data
   */
  public __invoke(request: Request, response: Response): any {
    const route = request.route() as Route | undefined;
    const view = String(route?.parameter('view') ?? '');
    const data = (route?.parameter('data') ?? {}) as Record<string, any>;
    const status = Number(route?.parameter('status') ?? 200);
    const headers = (route?.parameter('headers') ?? {}) as Record<string, string>;

    if (this.app.bound('view')) {
      // The router renders a returned View onto the response; the declared
      // status and headers are applied to the transport beforehand
      response.status(status);

      for (const [name, value] of Object.entries(headers)) {
        response.header(name, value);
      }

      return this.app.make<ViewFactory>('view').make(view, data);
    }

    return new ResponseObject(
      `<html><body><h1>View: ${view}</h1><pre>${JSON.stringify(data, null, 2)}</pre></body></html>`,
      status,
      { 'Content-Type': 'text/html', ...headers }
    );
  }
}
