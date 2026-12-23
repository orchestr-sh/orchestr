import { createHmac, timingSafeEqual } from 'crypto';
import type { Request } from '@/Routing/Request';
import { MissingAppKeyException } from '@/Encryption/MissingAppKeyException';
import { requireAppKey } from '@/Support/AppKey';
import { Str } from '@/Support/Str';
import { buildQueryString, parseQueryString } from '@/Support/Uri';
import { Route } from './Route';

/**
 * Accepted shapes for named-route parameters: a record keyed by parameter
 * name, a positional array, a single scalar/model, or nothing
 */
export type RouteUrlParameters = Record<string, any> | Array<any> | string | number;

/**
 * Resolves the application key URL signatures are computed with; wired to
 * the container by the Router, injectable for tests
 */
export type UrlSigningKeyResolver = () => string | Buffer | null | undefined;

/**
 * Trim `/` from both ends of a path fragment (PHP trim($value, '/'))
 */
function trimSlashes(value: string): string {
  return value.replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * Controller action accepted by action(): a 'Controller@method' string, or a
 * [class, method] tuple as registered on the route
 */
export type UrlGeneratorAction = string | [new (...args: any[]) => any, string];

/**
 * Optional collaborators the generator consults for absolute URLs: the
 * request in flight (scheme/root/full/current), the full route list (action
 * lookups) and the configured roots/namespaces
 */
export interface UrlGeneratorOptions {
  /** the request currently being dispatched, when one is bound */
  getRequest?: () => Request | null;
  /** every registered route, for action() resolution */
  getAllRoutes?: () => Route[];
  /** prefix for 'Controller@method' strings passed to action(); Laravel: root controller namespace */
  rootNamespace?: string | null;
  /** absolute origin used by asset() instead of the request root; Laravel: URL::useAssetOrigin() */
  assetRoot?: string | null;
}

/**
 * UrlGenerator - builds URLs for named routes
 * Illuminate\Routing\UrlGenerator
 *
 * Kept separate from the Router so route dispatch and URL generation do not
 * grow on one god object: it reads the router's named-route registry and
 * fills `:param` placeholders, appending any unused parameters as a query
 * string. Beyond route URLs it answers the whole application URL surface -
 * to/secure/asset/action/current/previous/full/query - resolving the scheme
 * and root from the bound request unless forceScheme()/forceRootUrl() (or a
 * configured asset origin) pin them.
 */
export class UrlGenerator {
  /** forced root for all generated URLs; Laravel: UrlGenerator::$forcedRoot */
  private forcedRoot: string | null;

  /** forced scheme (with "://") for all generated URLs; Laravel: UrlGenerator::$forceScheme */
  private forcedScheme: string | null;

  /** root used by asset(), independent of the request; Laravel: UrlGenerator::$assetRoot */
  private assetRoot: string | null;

  /** prefix for string actions in action(); Laravel: UrlGenerator::$rootNamespace */
  private rootNamespace: string | null;

  /** parameters merged under every route() call; Laravel: RouteUrlGenerator::$default */
  private defaultParameters: Record<string, any> = {};

  /** request pinned via setRequest(), preferred over the resolver */
  private request?: Request;

  constructor(
    private getNamedRoutes: () => Map<string, Route>,
    private signingKey: UrlSigningKeyResolver = () => null,
    options: UrlGeneratorOptions = {}
  ) {
    this.forcedRoot = null;
    this.forcedScheme = null;
    this.assetRoot = options.assetRoot ?? null;
    this.rootNamespace = options.rootNamespace ?? null;
    this.getRequestResolver = options.getRequest ?? (() => this.request ?? null);
    this.getAllRoutes = options.getAllRoutes ?? (() => []);
  }

  private getRequestResolver: () => Request | null;
  private getAllRoutes: () => Route[];

  /**
   * The request URL generation resolves its root and scheme from
   * Laravel: UrlGenerator::getRequest()
   */
  getRequest(): Request | null {
    return this.request ?? this.getRequestResolver();
  }

  /**
   * Bind the request absolute URLs are generated against
   * Laravel: UrlGenerator::setRequest()
   */
  setRequest(request: Request | null): void {
    this.request = request ?? undefined;
  }

  /**
   * Generate the URL for a named route
   *
   * Relative (root-less) URLs are answered when no request or forced root is
   * bound, which is what standalone route() calls produce; pass absolute=false
   * to force the relative form even with a root configured.
   *
   * Laravel: route('users.show', ['user' => 1])
   */
  route(name: string, parameters: RouteUrlParameters = {}, absolute: boolean = true): string {
    const route = this.getNamedRoutes().get(name);

    if (!route) {
      throw new Error(`Route [${name}] not defined.`);
    }

    return this.toRoute(route, parameters, absolute);
  }

  /**
   * Build the URL for a concrete route instance
   * Laravel: UrlGenerator::toRoute()
   */
  private toRoute(route: Route, parameters: RouteUrlParameters, absolute: boolean): string {
    const values = this.withDefaults(this.normalizeParameters(route, parameters));
    const used = new Set<string>();

    const host = route.domain ? this.fillDomain(route, values, used) : '';
    const path = this.fillPath(route, values, used);
    const query = this.buildQuery(values, used);

    const suffix = query ? `?${query}` : '';

    if (!absolute) {
      return `${path}${suffix}`;
    }

    if (route.domain && host) {
      return `${this.formatScheme()}${host}${path}${suffix}`;
    }

    const root = this.formatRoot(this.formatScheme());

    return root ? `${root}${path}${suffix}` : `${path}${suffix}`;
  }

  /**
   * Generate a signed URL for a named route
   *
   * The signature covers the exact URL (plus an optional `expires`
   * parameter), so any modification - a swapped query value, a second
   * `signature=` pair - invalidates it. Provide an expiry to limit how long
   * the link works.
   *
   * Laravel: URL::signedRoute('unsubscribe', ['user' => 1], now()->addMinutes(30))
   */
  signedRoute(
    name: string,
    parameters: RouteUrlParameters = {},
    expiration: number | Date | null = null,
    absolute: boolean = true
  ): string {
    this.ensureParametersAreNotReserved(parameters);

    let url = this.route(name, parameters, absolute);

    if (expiration !== undefined && expiration !== null) {
      url = this.appendToUrl(url, `expires=${this.expirationSeconds(expiration)}`);
    }

    return this.appendToUrl(url, `signature=${encodeURIComponent(this.sign(url))}`);
  }

  /**
   * Generate a temporary signed URL for a named route
   *
   * Laravel: URL::temporarySignedRoute('newsletter', now()->addMinutes(30))
   */
  temporarySignedRoute(
    name: string,
    expiration: number | Date,
    parameters: RouteUrlParameters = {},
    absolute: boolean = true
  ): string {
    return this.signedRoute(name, parameters, expiration, absolute);
  }

  /**
   * "signature" and "expires" query names are reserved: a route parameter
   * with either name would make the signed URL ambiguous
   * Laravel: UrlGenerator::ensureSignedRouteParametersAreNotReserved()
   */
  private ensureParametersAreNotReserved(parameters: RouteUrlParameters): void {
    if (
      parameters === null ||
      parameters === undefined ||
      Array.isArray(parameters) ||
      typeof parameters !== 'object'
    ) {
      return;
    }

    if (Object.hasOwn(parameters, 'signature')) {
      throw new Error(
        '"Signature" is a reserved parameter when generating signed routes. Please rename your route parameter.'
      );
    }

    if (Object.hasOwn(parameters, 'expires')) {
      throw new Error(
        '"Expires" is a reserved parameter when generating signed routes. Please rename your route parameter.'
      );
    }
  }

  /**
   * Determine whether the request carries a valid signature
   *
   * A request wins when one of its candidate URLs - the raw request target
   * and, with a Host header, its http/https absolute forms - matches the
   * signature it presents, ignoring the signature parameter itself, and
   * when a present `expires` has not passed. Candidates mirror what
   * signedRoute() may have produced for domain or relative routes.
   *
   * Laravel: Request::hasValidSignature() / UrlGenerator::hasValidSignature()
   */
  hasValidSignature(request: Request, ignoreQuery: string[] | ((key: string) => boolean) = []): boolean {
    return this.hasCorrectSignature(request, ignoreQuery) && this.signatureHasNotExpired(request);
  }

  /**
   * Determine if the request has a valid signature for a relative URL
   *
   * Candidate checking already covers the relative form, so this is the
   * intent-revealing alias Laravel exposes for relative signed routes.
   *
   * Laravel: UrlGenerator::hasValidRelativeSignature()
   */
  hasValidRelativeSignature(request: Request, ignoreQuery: string[] | ((key: string) => boolean) = []): boolean {
    return this.hasValidSignature(request, ignoreQuery);
  }

  /**
   * Flatten the accepted parameter shapes into a record keyed by parameter
   * name. Arrays fill the URI parameters positionally; leftovers get numeric
   * keys so they end up in the query string.
   */
  private normalizeParameters(route: Route, parameters: RouteUrlParameters): Record<string, any> {
    if (parameters === undefined || parameters === null) {
      return {};
    }

    if (Array.isArray(parameters)) {
      const names = route.getParameterNames();
      const values: Record<string, any> = {};

      parameters.forEach((value, index) => {
        values[index < names.length ? names[index] : String(index)] = value;
      });

      return values;
    }

    if (typeof parameters === 'object') {
      // A lone model (or any route-key-resolvable object) binds the first parameter
      if (typeof (parameters as any).getRouteKey === 'function') {
        const names = route.getParameterNames();
        return names.length > 0 ? { [names[0]]: parameters } : {};
      }

      return { ...(parameters as Record<string, any>) };
    }

    // Scalars bind the first declared parameter
    const names = route.getParameterNames();
    return names.length > 0 ? { [names[0]]: parameters } : {};
  }

  /**
   * Replace `:param` and `:param?` placeholders in the route URI. Missing
   * optional segments vanish together with their slash; a missing required
   * value is an error. Consumed keys are recorded in `used`.
   */
  private fillPath(route: Route, values: Record<string, any>, used: Set<string>): string {
    let path = '';

    for (const segment of route.uri.split('/').slice(1)) {
      if (segment === '') {
        continue;
      }

      const match = /^:([a-zA-Z_][a-zA-Z0-9_]*)(\?)?$/.exec(segment);

      if (!match) {
        path += `/${segment}`;
        continue;
      }

      const [, name, optional] = match;
      const value = this.takeParameter(values, name, used);

      if (value === undefined) {
        if (optional) {
          continue;
        }

        throw new Error(`Route [${route.name ?? route.uri}] is missing required parameter [${name}].`);
      }

      path += `/${encodeURIComponent(String(value))}`;
    }

    return path === '' ? '/' : path;
  }

  /**
   * Replace `:param` labels in the route's domain constraint
   */
  private fillDomain(route: Route, values: Record<string, any>, used: Set<string>): string {
    return (route.domain ?? '')
      .split('.')
      .map((label) => {
        const match = /^:([a-zA-Z_][a-zA-Z0-9_]*)(\?)?$/.exec(label);

        if (!match) {
          return label;
        }

        const value = this.takeParameter(values, match[1], used);

        if (value === undefined) {
          throw new Error(`Route [${route.name ?? route.uri}] is missing required parameter [${match[1]}].`);
        }

        return encodeURIComponent(String(value));
      })
      .join('.');
  }

  /**
   * Read one parameter, resolving models to their route key, and mark it used
   */
  private takeParameter(values: Record<string, any>, name: string, used: Set<string>): any {
    const resolved = UrlGenerator.resolveValue(values[name]);

    if (resolved !== undefined) {
      used.add(name);
    }

    return resolved;
  }

  /**
   * Route models bind by getRouteKey(); null binds like "absent"
   */
  private static resolveValue(value: any): any {
    if (value === null || value === undefined) {
      return undefined;
    }

    if (typeof value === 'object' && typeof value.getRouteKey === 'function') {
      return value.getRouteKey();
    }

    return value;
  }

  /**
   * Serialize parameters that were not consumed by placeholders into a query
   * string, PHP http_build_query style (arrays and objects nest in brackets)
   */
  private buildQuery(values: Record<string, any>, used: Set<string>): string {
    const unused: Record<string, any> = {};

    for (const [key, value] of Object.entries(values)) {
      if (!used.has(key)) {
        unused[key] = value;
      }
    }

    return UrlGenerator.toQuery(unused);
  }

  /**
   * The shared query-string writer: serialise a parameter record PHP
   * http_build_query style (arrays and objects nest in brackets, models bind
   * by route key). Pagination uses it too, so query-string handling lives in
   * exactly one place.
   * Laravel: UrlGenerator::toQuery()
   */
  static toQuery(parameters: Record<string, any>): string {
    const pairs: string[] = [];

    const append = (key: string, value: any): void => {
      if (value === null || value === undefined) {
        pairs.push(`${encodeURIComponent(key)}=`);
        return;
      }

      if (Array.isArray(value)) {
        value.forEach((item, index) => append(`${key}[${index}]`, item));
        return;
      }

      const resolved = UrlGenerator.resolveValue(value);

      if (typeof resolved === 'object' && resolved !== null) {
        Object.entries(resolved).forEach(([child, childValue]) => append(`${key}[${child}]`, childValue));
        return;
      }

      pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(resolved))}`);
    };

    for (const [key, value] of Object.entries(parameters)) {
      append(key, value);
    }

    return pairs.join('&');
  }

  /**
   * HMAC-SHA256 the URL with the application key, base64url encoded
   * Laravel: UrlGenerator::signatureHasher()->hashRequired()
   */
  private sign(url: string): string {
    const key = requireAppKey(this.signingKey());

    return createHmac('sha256', key).update(url).digest('base64url');
  }

  /**
   * Compare a computed signature with the one presented, in constant time
   * Laravel: hash_equals()
   */
  private signMatches(url: string, signature: string): boolean {
    let computed: string;

    try {
      computed = this.sign(url);
    } catch (error) {
      // A missing app key is a server misconfiguration, not a bad link:
      // surface it instead of reporting someone else's URL as invalid
      if (error instanceof MissingAppKeyException) {
        throw error;
      }

      return false;
    }

    const expected = Buffer.from(computed);
    const presented = Buffer.from(signature);

    return expected.length === presented.length && timingSafeEqual(expected, presented);
  }

  /**
   * The URLs the presented signature could have been computed over
   */
  private hasCorrectSignature(request: Request, ignoreQuery: string[] | ((key: string) => boolean) = []): boolean {
    const signature = request.query.signature;

    if (typeof signature !== 'string' || signature === '') {
      return false;
    }

    const unsigned = this.removeSignature(request.url ?? '/', ignoreQuery);
    const candidates = [unsigned];

    const host = request.header('host');

    if (host && unsigned.startsWith('/')) {
      // A route registered with a domain signs the absolute URL; the
      // request only carries the path, so reconstruct the candidates
      candidates.push(`http://${host}${unsigned}`, `https://${host}${unsigned}`);
    }

    return candidates.some((candidate) => this.signMatches(candidate, signature));
  }

  /**
   * A signature with an `expires` parameter is only valid until then.
   *
   * `expires` must arrive as a single scalar string: an array (`?expires[]=…`
   * smuggling) or any non-string query value is rejected outright instead of
   * coercing to a number.
   * Laravel: UrlGenerator::signatureHasNotExpired()
   */
  private signatureHasNotExpired(request: Request): boolean {
    const expires = request.query.expires;

    if (expires === undefined || expires === null || expires === '') {
      return true;
    }

    if (Array.isArray(expires) || typeof expires !== 'string') {
      return false;
    }

    const seconds = Number(expires);

    if (!Number.isFinite(seconds)) {
      return false;
    }

    return Math.floor(Date.now() / 1000) <= seconds;
  }

  /**
   * Append a query pair, choosing the separator by whether the URL already
   * carries a query string
   */
  private appendToUrl(url: string, pair: string): string {
    return `${url}${url.includes('?') ? '&' : '?'}${pair}`;
  }

  /**
   * Strip the `signature` (and any ignored) parameters from a URL, leaving
   * the rest of the query string byte-for-byte as the client sent it
   * Laravel: UrlGenerator::removeSignatureFromUrl()
   */
  private removeSignature(url: string, ignoreQuery: string[] | ((key: string) => boolean) = []): string {
    const separatorIndex = url.indexOf('?');

    if (separatorIndex === -1) {
      return url;
    }

    const path = url.slice(0, separatorIndex);
    const pairs = url
      .slice(separatorIndex + 1)
      .split('&')
      .filter((pair) => {
        if (pair === '') {
          return false;
        }

        const key = pair.split('=')[0];

        if (key === 'signature') {
          return false;
        }

        if (typeof ignoreQuery === 'function') {
          return !ignoreQuery(key);
        }

        return !ignoreQuery.includes(key);
      });

    return pairs.length > 0 ? `${path}?${pairs.join('&')}` : path;
  }

  /**
   * Render the expiration as unix seconds; numbers are already seconds
   * (unix timestamps), matching the `expires=` query encoding
   */
  private expirationSeconds(expiration: number | Date): number {
    if (expiration instanceof Date) {
      return Math.floor(expiration.getTime() / 1000);
    }

    if (typeof expiration === 'number' && Number.isFinite(expiration)) {
      return Math.floor(expiration);
    }

    throw new TypeError('Signed URL expiration must be a unix timestamp in seconds or a Date.');
  }

  /**
   * Generate an absolute URL to the given path
   *
   * Paths that already look like URLs (scheme, protocol-relative, `#anchor`,
   * mailto:/tel:/sms:) pass through untouched. Extra parameters are appended
   * as rawurlencode'd path segments; a query string on the path is preserved.
   * With no root bound the result is a root-relative path.
   *
   * Laravel: UrlGenerator::to()
   */
  to(path: string, extra: any = [], secure: boolean | null = null): string {
    if (this.isValidUrl(path)) {
      return path;
    }

    const tail = UrlGenerator.formatParameters(extra)
      .map((value) => encodeURIComponent(String(value)))
      .join('/');

    const root = this.formatRoot(this.formatScheme(secure));
    const [cleanPath, query] = this.extractQueryString(path);

    return this.format(root, `/${trimSlashes(`${cleanPath}/${tail}`)}`) + query;
  }

  /**
   * Generate an absolute URL with the given query parameters, merging into
   * whatever the path already carries
   * Laravel: UrlGenerator::query()
   */
  query(path: string, query: Record<string, any> = {}, extra: any = [], secure: boolean | null = null): string {
    const [cleanPath, existingQuery] = this.extractQueryString(path);
    const merged = {
      ...parseQueryString(existingQuery.startsWith('?') ? existingQuery.slice(1) : existingQuery),
      ...query,
    };
    const built = buildQueryString(merged);

    return this.to(built ? `${cleanPath}?${built}` : cleanPath, extra, secure).replace(/\?$/, '');
  }

  /**
   * Generate a secure (https) absolute URL to the given path
   * Laravel: UrlGenerator::secure()
   */
  secure(path: string, parameters: any = []): string {
    return this.to(path, parameters, true);
  }

  /**
   * Generate the URL to an application asset
   *
   * Absolute paths (and URLs) pass through; otherwise the configured asset
   * root, or the request/forced root, is prefixed after stripping any
   * `index.php` the entry point carries.
   *
   * Laravel: UrlGenerator::asset()
   */
  asset(path: string, secure: boolean | null = null): string {
    if (this.isValidUrl(path)) {
      return path;
    }

    const root = this.assetRoot || this.formatRoot(this.formatScheme(secure));

    return Str.finish(UrlGenerator.removeIndex(root), '/') + trimSlashes(path);
  }

  /**
   * Generate the URL to a secure asset
   * Laravel: UrlGenerator::secureAsset()
   */
  secureAsset(path: string): string {
    return this.asset(path, true);
  }

  /**
   * Generate the URL to an asset from a custom root domain such as a CDN
   *
   * An explicitly passed root keeps its own scheme when neither the request
   * nor a forced scheme says otherwise.
   *
   * Laravel: UrlGenerator::assetFrom()
   */
  assetFrom(root: string, path: string, secure: boolean | null = null): string {
    const scheme = this.activeScheme(secure);
    const formatted = scheme === null ? root : this.formatRoot(scheme, root);

    return `${UrlGenerator.removeIndex(formatted)}/${trimSlashes(path)}`;
  }

  /**
   * The scheme in force from an explicit flag, a forced scheme or the
   * bound request; null when none of them speak
   */
  private activeScheme(secure: boolean | null): string | null {
    if (secure !== null && secure !== undefined) {
      return secure ? 'https://' : 'http://';
    }

    if (this.forcedScheme) {
      return this.forcedScheme;
    }

    const request = this.getRequest();

    return request ? `${request.scheme()}://` : null;
  }

  /**
   * Get the URL to a controller action
   * Laravel: UrlGenerator::action()
   */
  action(action: UrlGeneratorAction, parameters: RouteUrlParameters = {}, absolute: boolean = true): string {
    const formatted = this.formatAction(action);
    const route = this.getAllRoutes().find(
      (candidate) =>
        typeof candidate.action !== 'function' &&
        candidate.action !== undefined &&
        this.formatAction(candidate.action as UrlGeneratorAction) === formatted
    );

    if (!route) {
      throw new Error(`Action ${formatted} not defined.`);
    }

    return this.toRoute(route, parameters, absolute);
  }

  /**
   * Normalize an action reference to the comparable `Controller@method` form
   * Laravel: UrlGenerator::formatAction()
   */
  private formatAction(action: UrlGeneratorAction): string {
    let key: string;

    if (Array.isArray(action)) {
      const [target, method] = action;
      const name = typeof target === 'string' ? target : ((target as any)?.name ?? String(target));

      key = `${name}@${method}`;
    } else {
      key = String(action);
    }

    key = key.replace(/^\\+/, '');

    if (this.rootNamespace && !key.startsWith(this.rootNamespace.replace(/^\\+/, ''))) {
      return `${this.rootNamespace.replace(/^\\+/, '')}\\${key}`;
    }

    return key;
  }

  /**
   * Get the current URL for the request (query string excluded)
   * Laravel: UrlGenerator::current()
   */
  current(): string {
    const request = this.getRequest();

    if (!request) {
      return this.to('/');
    }

    return this.to(request.getPath() || '/');
  }

  /**
   * Get the URL for the previous request
   *
   * The Referer header wins; failing that the fallback path (when given) is
   * absolutized, and otherwise the application root is answered.
   *
   * Laravel: UrlGenerator::previous()
   */
  previous(fallback: string | false = false): string {
    const request = this.getRequest();
    const referrer = request?.header('referer');

    if (referrer) {
      return this.to(referrer);
    }

    if (fallback) {
      return this.to(fallback);
    }

    return this.to('/');
  }

  /**
   * Get the full URL for the current request (path plus query string,
   * fragment dropped)
   * Laravel: UrlGenerator::full()
   */
  full(): string {
    const request = this.getRequest();

    if (!request) {
      return this.formatRoot(this.formatScheme()) || '/';
    }

    const target = (request.getUrl() || '/').split('#')[0];

    if (/^https?:\/\//i.test(target)) {
      return target;
    }

    const host = request.host();

    if (!host) {
      return this.to(target);
    }

    const scheme = request.scheme();
    const port = request.port();
    const portPart = (scheme === 'http' && port === 80) || (scheme === 'https' && port === 443) ? '' : `:${port}`;

    return `${scheme}://${host}${portPart}${target.startsWith('/') ? '' : '/'}${target}`;
  }

  /**
   * Get the default scheme for a raw URL
   *
   * Without a bound request an https root from forceRootUrl()/useOrigin()
   * keeps its scheme instead of being downgraded to http.
   *
   * Laravel: UrlGenerator::formatScheme()
   */
  formatScheme(secure: boolean | null = null): string {
    if (secure !== null && secure !== undefined) {
      return secure ? 'https://' : 'http://';
    }

    if (this.forcedScheme) {
      return this.forcedScheme;
    }

    const request = this.getRequest();

    if (request) {
      return `${request.scheme()}://`;
    }

    return this.forcedRoot?.startsWith('https://') ? 'https://' : 'http://';
  }

  /**
   * Get the base URL root, with its scheme swapped to the given one
   * Laravel: UrlGenerator::formatRoot()
   */
  formatRoot(scheme: string, root: string | null = null): string {
    let value = root;

    if (value === null || value === undefined) {
      value = this.forcedRoot || this.requestRoot();
    }

    if (value === null) {
      return '';
    }

    const start = value.startsWith('http://') ? 'http://' : 'https://';

    return value.replace(start, scheme);
  }

  /**
   * The origin of the bound request, empty when none is available
   */
  private requestRoot(): string | null {
    const request = this.getRequest();

    if (!request) {
      return null;
    }

    const host = request.host();

    if (!host) {
      return null;
    }

    const scheme = request.scheme();
    const port = request.port();
    const portPart = (scheme === 'http' && port === 80) || (scheme === 'https' && port === 443) ? '' : `:${port}`;

    return `${scheme}://${host}${portPart}`;
  }

  /**
   * Format the given URL segments into a single URL
   * Laravel: UrlGenerator::format()
   */
  format(root: string, path: string): string {
    const normalized = `/${trimSlashes(path)}`;

    if (!root) {
      return normalized;
    }

    return `${root.replace(/\/+$/, '')}${normalized === '//' ? '/' : normalized}`;
  }

  /**
   * Determine if the given path is already a valid URL
   * Laravel: UrlGenerator::isValidUrl()
   */
  isValidUrl(path: string): boolean {
    if (/^(#|\/\/|https?:\/\/|(mailto|tel|sms):)/.test(path)) {
      return true;
    }

    try {
      new URL(path);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Set the default named parameters used by the URL generator
   * Laravel: UrlGenerator::defaults()
   */
  defaults(defaults: Record<string, any>): void {
    this.defaultParameters = { ...defaults };
  }

  /**
   * The default named parameters currently in effect
   * Laravel: UrlGenerator::getDefaultParameters()
   */
  getDefaultParameters(): Record<string, any> {
    return { ...this.defaultParameters };
  }

  /**
   * Merge the defaults under the given parameter record (explicit values win)
   * Laravel: RouteUrlGenerator::to() array_merge($this->default, $parameters)
   */
  private withDefaults(values: Record<string, any>): Record<string, any> {
    if (Object.keys(this.defaultParameters).length === 0) {
      return values;
    }

    const merged: Record<string, any> = {};

    for (const [key, value] of Object.entries(this.defaultParameters)) {
      if (values[key] === undefined) {
        merged[key] = value;
      }
    }

    return { ...merged, ...values };
  }

  /**
   * Force the scheme for all generated URLs
   * Laravel: UrlGenerator::forceScheme()
   */
  forceScheme(scheme: string | null): void {
    this.forcedScheme = scheme ? `${scheme.replace(/:\/\//, '')}://` : null;
  }

  /**
   * Force the use of the https scheme for all generated URLs
   * Laravel: UrlGenerator::forceHttps()
   */
  forceHttps(force: boolean = true): void {
    if (force) {
      this.forceScheme('https');
    }
  }

  /**
   * Set the URL origin for all generated URLs
   * Laravel: UrlGenerator::useOrigin()
   */
  useOrigin(root: string | null): void {
    this.forcedRoot = root ? root.replace(/\/+$/, '') : null;
  }

  /**
   * Force a root URL for all generated URLs (alias of useOrigin)
   * Laravel: UrlGenerator::forceRootUrl()
   */
  forceRootUrl(root: string | null): void {
    this.useOrigin(root);
  }

  /**
   * Set the URL origin for all generated asset URLs
   * Laravel: UrlGenerator::useAssetOrigin()
   */
  useAssetOrigin(root: string | null): void {
    this.assetRoot = root ? root.replace(/\/+$/, '') : null;
  }

  /**
   * Split a path at its query string, keeping the "?" with the tail
   * Laravel: UrlGenerator::extractQueryString()
   */
  private extractQueryString(path: string): [string, string] {
    const position = path.indexOf('?');

    if (position === -1) {
      return [path, ''];
    }

    return [path.slice(0, position), path.slice(position)];
  }

  /**
   * Flatten extra() parameters to positional segments, binding models by
   * their route key
   * Laravel: UrlGenerator::formatParameters()
   */
  private static formatParameters(extra: any): any[] {
    if (extra === null || extra === undefined) {
      return [];
    }

    const wrapped = Array.isArray(extra) ? extra : typeof extra === 'object' ? Object.values(extra) : [extra];

    return wrapped.map((value) => UrlGenerator.resolveValue(value) ?? '').filter((value) => value !== '');
  }

  /**
   * Strip the front controller from a root for asset paths
   * Laravel: UrlGenerator::removeIndex()
   */
  private static removeIndex(root: string): string {
    return root.includes('index.php') ? root.replaceAll('/index.php', '') : root;
  }
}
