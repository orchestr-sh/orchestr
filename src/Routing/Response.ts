import { ServerResponse } from 'http';
import type { CookieOptions } from '@/Cookie/Cookie';
import type { ViewFactory } from '@/View/ViewFactory';
import { Cookie } from '@/Cookie/Cookie';
import { serializeCookies } from '@/Cookie/serialize';
import { getGlobalApp } from '@/Support/helpers';

// Lazily resolve the ViewFactory from the container at call time
function resolveViewFactory(): ViewFactory | null {
  try {
    const app = getGlobalApp();
    if (app) {
      return app.make('view') as ViewFactory;
    }
  } catch {
    // View system not registered
  }
  return null;
}

/**
 * Response - Laravel's HTTP Response wrapper
 * Illuminate\Http\Response
 */
export class Response {
  public raw: ServerResponse;
  public finished: boolean = false;
  private statusCode: number = 200;
  private responseHeaders: Record<string, string> = {};
  private cookies: Cookie[] = [];
  private beforeSendCallbacks: Array<() => void> = [];
  private cookieTransformers: Array<(cookies: Cookie[]) => Cookie[]> = [];

  constructor(res: ServerResponse) {
    this.raw = res;
  }

  /**
   * Register a callback that runs immediately before the response headers
   * are written. Middleware that finishes its work after the route action
   * - session saving, queued cookies - uses this seam to still influence a
   * response the destination has already produced but not yet sent.
   * Laravel: the framework preparing/modifying the response before send
   */
  beforeSend(callback: () => void): this {
    this.beforeSendCallbacks.push(callback);
    return this;
  }

  /**
   * Register a cookie transformation applied to every cookie this response
   * carries - queued and directly set alike - after all beforeSend callbacks
   * have finished writing cookies and just before the headers are built. The
   * EncryptCookies middleware uses this seam so a cookie queued late in the
   * request is still encrypted exactly once on its way out.
   * Laravel: EncryptCookies rewriting the response's cookie bag
   */
  transformCookies(transform: (cookies: Cookie[]) => Cookie[]): this {
    this.cookieTransformers.push(transform);
    return this;
  }

  /**
   * Set the response status code
   * Laravel: response()->status(404)
   */
  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  /**
   * Set a header on the response
   * Laravel: response()->header('Content-Type', 'application/json')
   */
  header(name: string, value: string): this {
    this.responseHeaders[name] = value;
    return this;
  }

  /**
   * Set multiple headers
   */
  headers(headers: Record<string, string>): this {
    Object.assign(this.responseHeaders, headers);
    return this;
  }

  /**
   * Set a cookie on the response, replacing one already set for the same
   * name, path and domain so a cookie never appears twice
   * Laravel: response()->cookie('name', 'value')
   *
   * The jar's queued cookies arrive through the same door, which is what
   * makes a queued cookie and a directly set one serialize identically.
   */
  cookie(cookie: Cookie): this;
  cookie(name: string, value: string, options?: CookieOptions): this;
  cookie(nameOrCookie: string | Cookie, value: string = '', options: CookieOptions = {}): this {
    const cookie = nameOrCookie instanceof Cookie ? nameOrCookie : new Cookie(nameOrCookie, value, options);

    // Browsers key cookies by name, path and domain: a second write for the
    // same target replaces the first instead of shadowing it
    this.cookies = this.cookies.filter((existing) => !existing.sameTarget(cookie));
    this.cookies.push(cookie);

    return this;
  }

  /**
   * Write headers to the response
   */
  private writeHeaders(): void {
    // Give late middleware a final chance to touch headers and cookies;
    // callbacks run once, immediately before the header flush
    const callbacks = this.beforeSendCallbacks;
    this.beforeSendCallbacks = [];

    for (const callback of callbacks) {
      callback();
    }

    // Cookie transformations run last, over every cookie the callbacks and
    // the route left behind; each applies once so the same response can never
    // be double-transformed
    const transformers = this.cookieTransformers;
    this.cookieTransformers = [];

    for (const transform of transformers) {
      this.cookies = transform(this.cookies);
    }

    this.raw.statusCode = this.statusCode;

    // Write custom headers
    for (const [name, value] of Object.entries(this.responseHeaders)) {
      this.raw.setHeader(name, value);
    }

    // Write cookies; anything the transport already carries is kept, so a
    // cookie written straight onto the ServerResponse survives alongside the
    // ones this response collected
    if (this.cookies.length > 0) {
      const cookieHeaders = serializeCookies(this.cookies);
      const carried = this.raw.getHeader('Set-Cookie');
      const previous = carried === undefined ? [] : Array.isArray(carried) ? carried : [carried];

      this.raw.setHeader('Set-Cookie', [...previous.map(String), ...cookieHeaders]);
    }
  }

  /**
   * Send a response
   * Laravel: response('Hello World')
   */
  send(data: any): void {
    if (this.finished) {
      return;
    }

    this.writeHeaders();

    if (data === null || data === undefined) {
      this.raw.end();
    } else if (typeof data === 'string' || Buffer.isBuffer(data)) {
      this.raw.end(data);
    } else if (typeof data === 'object') {
      this.json(data);
      return;
    } else {
      this.raw.end(String(data));
    }

    this.finished = true;
  }

  /**
   * Send a JSON response
   * Laravel: response()->json(['key' => 'value'])
   */
  json(data: any, statusCode?: number): void {
    if (this.finished) {
      return;
    }

    if (statusCode) {
      this.statusCode = statusCode;
    }

    // An explicitly set Content-Type (a JSON:API response's
    // application/vnd.api+json, say) survives; json() only supplies the
    // default when nothing else claimed the header.
    if (this.responseHeaders['Content-Type'] === undefined) {
      this.header('Content-Type', 'application/json');
    }

    this.writeHeaders();

    this.raw.end(JSON.stringify(data));
    this.finished = true;
  }

  /**
   * Send a redirect response
   * Laravel: redirect('/path')
   */
  redirect(url: string, statusCode: number = 302): void {
    if (this.finished) {
      return;
    }

    this.statusCode = statusCode;
    this.header('Location', url);
    this.writeHeaders();

    this.raw.end();
    this.finished = true;
  }

  /**
   * Send a download response
   * Laravel: response()->download($path)
   */
  download(data: Buffer | string, filename: string): void {
    if (this.finished) {
      return;
    }

    this.header('Content-Disposition', `attachment; filename="${filename}"`);
    this.header('Content-Type', 'application/octet-stream');
    this.send(data);
  }

  /**
   * Send a view response.
   * Laravel: response()->view('welcome', ['name' => 'John'])
   *
   * Resolves the view via the ViewFactory registered in the container,
   * then renders it asynchronously and sends the resulting HTML.
   */
  async view(template: string, data: Record<string, any> = {}): Promise<void> {
    const factory = resolveViewFactory();

    if (factory) {
      const viewInstance = factory.make(template, data);
      const html = await viewInstance.render();
      this.header('Content-Type', 'text/html');
      this.send(html);
    } else {
      // Fallback when the view system is not registered
      this.header('Content-Type', 'text/html');
      this.send(`<html><body><h1>View: ${template}</h1><pre>${JSON.stringify(data, null, 2)}</pre></body></html>`);
    }
  }
}

/**
 * Cookie options - the attribute bag the Cookie value object is built from.
 * Re-exported here so code that has always taken its cookie types from the
 * response keeps working.
 */
export type { CookieOptions } from '@/Cookie/Cookie';
