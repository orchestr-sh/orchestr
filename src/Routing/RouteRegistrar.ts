/**
 * RouteRegistrar - the fluent attribute builder returned by the router's
 * group helpers (Route.prefix()/domain()/name()/middleware()/...->group(...))
 *
 * Port of Laravel's Illuminate\Routing\RouteRegistrar. Attributes accumulate
 * on the registrar; verb methods register single routes with them applied
 * (Laravel compiles them into the route action array, Orchestr pushes them as
 * a one-off innermost group frame - the merged result is the same), while
 * group() opens a shared-attribute route group.
 */

import type { MiddlewareArgument } from './Pipeline';
import type { ResourceOptions } from './ResourceRegistrar';
import type { HttpMethod, ResourceController, Route, RouteAction } from './Route';
import type { GroupCanEntry, RouteGroupAttributes } from './RouteGroup';
import type { Router } from './Router';

/**
 * Route-registration verbs the registrar passes straight through to the
 * router with its attributes applied
 * Laravel: RouteRegistrar::$passthru
 */
const PASSTHRU_VERBS = ['get', 'post', 'put', 'patch', 'delete', 'options', 'any'] as const;

/**
 * Attribute keys accepted through registrar.attribute()
 * Laravel: RouteRegistrar::$allowedAttributes
 */
const ALLOWED_ATTRIBUTES = [
  'prefix',
  'middleware',
  'withoutMiddleware',
  'namespace',
  'name',
  'as',
  'domain',
  'scopeBindings',
  'withoutScopedBindings',
  'controller',
  'where',
  'can',
  'missing',
] as const;

export type RegistrarAttribute = (typeof ALLOWED_ATTRIBUTES)[number];

export class RouteRegistrar {
  /**
   * Accumulated group attributes; `withoutMiddleware`/`can` arrive as
   * lists, exactly like the merged frame consumes them
   */
  private attributes: RouteGroupAttributes;
  private router: Router;

  constructor(router: Router, attributes: RouteGroupAttributes = {}) {
    this.router = router;
    this.attributes = normalizeAttributes(attributes);
  }

  /**
   * Set one group attribute. `withoutMiddleware` accumulates (Laravel's
   * excluded_middleware merge); every other key replaces its previous value.
   * Laravel: RouteRegistrar::attribute()
   */
  attribute(key: RegistrarAttribute, value?: any): this {
    if (!(ALLOWED_ATTRIBUTES as readonly string[]).includes(key)) {
      throw new Error(`Attribute [${key}] does not exist.`);
    }

    if (key === 'middleware') {
      this.attributes.middleware = Array.isArray(value) ? value : [value];

      return this;
    }

    // Laravel aliases `name` onto the raw `as` attribute; Orchestr keeps a
    // single accumulated name key both spellings write to
    if (key === 'as') {
      this.attributes.name = value;

      return this;
    }

    if (key === 'withoutMiddleware') {
      const existing = Array.isArray(this.attributes.withoutMiddleware)
        ? this.attributes.withoutMiddleware
        : this.attributes.withoutMiddleware !== undefined
          ? [this.attributes.withoutMiddleware]
          : [];

      this.attributes.withoutMiddleware = [...existing, ...(Array.isArray(value) ? value : [value])];

      return this;
    }

    if (key === 'can') {
      const entries: GroupCanEntry[] = Array.isArray(value) ? value : [[String(value), []]];
      this.attributes.can = [...(this.attributes.can ?? []), ...entries];

      return this;
    }

    if (key === 'scopeBindings') {
      this.attributes.scopeBindings = true;

      return this;
    }

    if (key === 'withoutScopedBindings') {
      this.attributes.scopeBindings = false;

      return this;
    }

    (this.attributes as Record<string, any>)[key] = value;

    return this;
  }

  /**
   * Prefix the URI of every route registered through the registrar
   * Laravel: RouteRegistrar::prefix()
   */
  prefix(prefix: string): this {
    return this.attribute('prefix', prefix);
  }

  /**
   * Constrain every route registered through the registrar to a domain
   * Laravel: RouteRegistrar::domain()
   */
  domain(domain: string): this {
    return this.attribute('domain', domain);
  }

  /**
   * Prefix the name of every route registered through the registrar
   * Laravel: RouteRegistrar::name()
   */
  name(name: string): this {
    return this.attribute('name', name);
  }

  /**
   * Alias of name() - Laravel's raw `as` attribute key
   */
  as(name: string): this {
    return this.attribute('as', name);
  }

  /**
   * Set the namespace for string controller actions
   * Laravel: RouteRegistrar::namespace()
   */
  namespace(namespace: string): this {
    return this.attribute('namespace', namespace);
  }

  /**
   * Bind bare method-name actions to a controller
   * Laravel: RouteRegistrar::controller()
   */
  controller(controller: ResourceController): this {
    return this.attribute('controller', controller);
  }

  /**
   * Add middleware (functions, alias names or group names); repeated calls
   * replace the list, arrays apply in order
   * Laravel: RouteRegistrar::middleware()
   */
  middleware(middleware: MiddlewareArgument | MiddlewareArgument[]): this {
    return this.attribute('middleware', middleware);
  }

  /**
   * Remove middleware from the group's route pipelines; repeated calls
   * accumulate like Laravel's excluded_middleware merge
   * Laravel: RouteRegistrar::withoutMiddleware()
   */
  withoutMiddleware(middleware: MiddlewareArgument | MiddlewareArgument[]): this {
    return this.attribute('withoutMiddleware', middleware);
  }

  /**
   * Enable scoped model binding for the group
   * Laravel: RouteRegistrar::scopeBindings()
   */
  scopeBindings(): this {
    return this.attribute('scopeBindings', true);
  }

  /**
   * Disable scoped model binding inherited from an enclosing group
   * Laravel: RouteRegistrar::withoutScopedBindings()
   */
  withoutScopedBindings(): this {
    return this.attribute('withoutScopedBindings', true);
  }

  /**
   * Constrain parameters of the group's routes
   * Laravel: RouteRegistrar::where()
   */
  where(constraints: Record<string, string>): this {
    return this.attribute('where', constraints);
  }

  /**
   * Gate the group's routes behind the 'can' middleware
   * Laravel: RouteRegistrar::can()
   */
  can(ability: string, models: string | string[] = []): this {
    return this.attribute('can', [[ability, models]]);
  }

  /**
   * Answer the group's missing-model failures with a callback
   * Laravel: RouteRegistrar::missing()
   */
  missing(callback: (request: any, model: Function | undefined, ids: Array<string | number>) => any): this {
    return this.attribute('missing', callback);
  }

  /**
   * Register a GET route with the accumulated attributes
   */
  get(uri: string, action: RouteAction): Route {
    return this.register('get', uri, action);
  }

  /**
   * Register a POST route with the accumulated attributes
   */
  post(uri: string, action: RouteAction): Route {
    return this.register('post', uri, action);
  }

  /**
   * Register a PUT route with the accumulated attributes
   */
  put(uri: string, action: RouteAction): Route {
    return this.register('put', uri, action);
  }

  /**
   * Register a PATCH route with the accumulated attributes
   */
  patch(uri: string, action: RouteAction): Route {
    return this.register('patch', uri, action);
  }

  /**
   * Register a DELETE route with the accumulated attributes
   */
  delete(uri: string, action: RouteAction): Route {
    return this.register('delete', uri, action);
  }

  /**
   * Register an OPTIONS route with the accumulated attributes
   */
  options(uri: string, action: RouteAction): Route {
    return this.register('options', uri, action);
  }

  /**
   * Register an all-verbs route with the accumulated attributes
   */
  any(uri: string, action: RouteAction): Route {
    return this.register('any', uri, action);
  }

  /**
   * Register a route for the given verbs with the accumulated attributes
   * Laravel: RouteRegistrar::match()
   */
  match(methods: HttpMethod[] | string[], uri: string, action: RouteAction): Route {
    return this.router.withAttributes(this.attributes, () => this.router.match(methods, uri, action));
  }

  /**
   * Register resource routes with the registrar's attributes merged in.
   * Laravel: RouteRegistrar::resource() - attributes + options, so registrar
   * middleware/constraints/name reach the generated routes.
   */
  resource(name: string, controller: ResourceController, options: ResourceOptions = {}): Route[] {
    return this.registerResource('resource', name, controller, options);
  }

  /**
   * Register API resource routes with the registrar's attributes merged in
   * Laravel: RouteRegistrar::apiResource()
   */
  apiResource(name: string, controller: ResourceController, options: ResourceOptions = {}): Route[] {
    return this.registerResource('apiResource', name, controller, options);
  }

  /**
   * Register singleton routes with the registrar's attributes merged in
   * Laravel: RouteRegistrar::singleton()
   */
  singleton(name: string, controller: ResourceController, options: ResourceOptions = {}): Route[] {
    return this.registerResource('singleton', name, controller, options);
  }

  /**
   * Register API singleton routes with the registrar's attributes merged in
   * Laravel: RouteRegistrar::apiSingleton()
   */
  apiSingleton(name: string, controller: ResourceController, options: ResourceOptions = {}): Route[] {
    return this.registerResource('apiSingleton', name, controller, options);
  }

  /**
   * Open a route group carrying the accumulated attributes
   * Laravel: RouteRegistrar::group()
   */
  group(callback: (router: Router) => void): this {
    this.router.group(this.attributes, callback);

    return this;
  }

  /**
   * The accumulated attributes, for inspection and by the router internals
   */
  getAttributes(): RouteGroupAttributes {
    return this.attributes;
  }

  // ------------------------------------------------------------- internals

  /**
   * Register one route on the router under the registrar's attributes, the
   * registrar form of Laravel's action-array compile step.
   */
  private register(verb: (typeof PASSTHRU_VERBS)[number], uri: string, action: RouteAction): Route {
    return this.router.withAttributes(this.attributes, () =>
      (this.router[verb] as (uri: string, action: RouteAction) => Route)(uri, action)
    );
  }

  /**
   * Resource registration: attributes that Laravel merges into the resource
   * options (middleware, constraints, the name prefix) go through the options
   * so they reach every generated route name/action; the rest (prefix,
   * domain, namespace, controller, scoped bindings, can, missing) ride the
   * enclosing frame.
   */
  private registerResource(
    method: 'resource' | 'apiResource' | 'singleton' | 'apiSingleton',
    name: string,
    controller: ResourceController,
    options: ResourceOptions
  ): Route[] {
    const { prefix, domain, namespace, controller: group, scopeBindings, can, missing } = this.attributes;

    const frame: RouteGroupAttributes = { prefix, domain, namespace, controller: group, scopeBindings, can };
    const merged: ResourceOptions = { ...options };

    if (missing !== undefined) {
      // Laravel applies the registrar's missing() to the parameter-carrying
      // routes only; the resource pipeline drops it for collection routes
      merged.missing = missing;
    }

    if (this.attributes.middleware !== undefined) {
      merged.middleware = this.attributes.middleware as MiddlewareArgument[];
    }

    if (this.attributes.withoutMiddleware !== undefined) {
      merged.withoutMiddleware = this.attributes.withoutMiddleware as MiddlewareArgument[];
    }

    if (this.attributes.where !== undefined) {
      merged.where = { ...(options.where ?? {}), ...this.attributes.where };
    }

    const as = this.attributes.name ?? this.attributes.as;

    if (as !== undefined) {
      merged.as = as;
    }

    return this.router.withAttributes(frame, () => this.router[method](name, controller, merged));
  }
}

/**
 * Accept both the public attribute shape and already-normalized lists,
 * mirroring how the registrar stores what the merge expects
 */
function normalizeAttributes(attributes: RouteGroupAttributes): RouteGroupAttributes {
  const normalized: RouteGroupAttributes = { ...attributes };

  if (normalized.middleware !== undefined && !Array.isArray(normalized.middleware)) {
    normalized.middleware = [normalized.middleware];
  }

  if (normalized.withoutMiddleware !== undefined && !Array.isArray(normalized.withoutMiddleware)) {
    normalized.withoutMiddleware = [normalized.withoutMiddleware];
  }

  return normalized;
}
