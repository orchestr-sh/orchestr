import { AsyncLocalStorage } from 'async_hooks';
import type { Config as ConfigClass } from '@/Foundation/Config/Config';
import type { Handler } from '@/Foundation/Exceptions';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { Application } from '@/Foundation/Application';
import { ModelNotFoundException, NotFoundHttpException, resolveExceptionHandler } from '@/Foundation/Exceptions';
import { Uri } from '@/Support/Uri';
import { View } from '@/View/View';
import type { Middleware, MiddlewareArgument } from './Pipeline';
import type { MergedGroupAttributes, RouteGroupAttributes } from './RouteGroup';
import { RedirectController } from './Controllers/RedirectController';
import { ViewController } from './Controllers/ViewController';
import { Pipeline } from './Pipeline';
import { Request } from './Request';
import {
  buildResourceRoutes,
  buildSingletonRoutes,
  defaultTrashedActions,
  ResourceOptions,
  ResourceRouteDefinition,
} from './ResourceRegistrar';
import { Response } from './Response';
import { ResponseObject } from './Responses/ResponseObject';
import { Route, HttpMethod, RouteAction, ResourceController } from './Route';
import { mergeGroupAttributes } from './RouteGroup';
import { RouteRegistrar } from './RouteRegistrar';
import { RouteResolver, RouteBinder } from './RouteResolver';
import { RouteUrlParameters, UrlGenerator } from './UrlGenerator';

export type { ResourceController } from './Route';
export type { RouteGroupAttributes } from './RouteGroup';

/**
 * Container bindings the framework ships for cacheable redirect/view routes.
 * Laravel marks these actions with a leading backslash so group namespaces
 * never rewrite them.
 */
export const REDIRECT_CONTROLLER = '\\Orchestr\\Routing\\RedirectController';
export const VIEW_CONTROLLER = '\\Orchestr\\Routing\\ViewController';

/**
 * Per-dispatch context carried through the async call chain so concurrent
 * requests each observe their own current route
 */
interface RequestContext {
  route: Route | null;
  /** the request being dispatched, so URL generation can derive its root */
  request: Request;
}

/**
 * Router - Laravel's routing system
 * Illuminate\Routing\Router
 */
export class Router {
  private app: Application;
  private routes: Route[] = [];
  private groupStack: MergedGroupAttributes[] = [];
  private namedRoutes: Map<string, Route> = new Map();
  private routeResolver: RouteResolver;
  private urlGenerator: UrlGenerator;

  /**
   * Named middleware standing in for the function at dispatch time
   * Laravel: Router::$middlewareAliases
   */
  private middlewareAliases: Map<string, Middleware> = new Map();
  /**
   * Named middleware groups expanded in declared order
   * Laravel: Router::$middlewareGroups
   */
  private middlewareGroups: Map<string, MiddlewareArgument[]> = new Map();
  /**
   * `name:params` references expanded against their alias, memoised per
   * middleware string so identity-based ordering and exclusion stay stable
   * Laravel: MiddlewareNameResolver::resolve() parameter passing
   */
  private parameterizedAliases: Map<string, Middleware> = new Map();
  /**
   * Relative ordering applied to gathered middleware
   * Laravel: Router::$middlewarePriority
   */
  private middlewarePriorityList: MiddlewareArgument[] = [];

  /**
   * The application's shared exception handler; the Kernel resolves the
   * same instance from the container, so both entry points answer errors
   * identically
   */
  private exceptionHandler?: Handler;

  /**
   * Laravel resolves Route::current() from the request bound in the
   * container; in a shared Node process the request lives in an async-local
   * store instead, so concurrent dispatches never see each other's route.
   */
  private static readonly dispatchContext = new AsyncLocalStorage<RequestContext>();

  constructor(app: Application) {
    this.app = app;
    this.routeResolver = new RouteResolver(app);
    // URL signing reads the same application key the encrypter uses:
    // config('app.key') first, APP_KEY from the environment as the fallback
    this.urlGenerator = new UrlGenerator(
      () => this.namedRoutes,
      () => this.resolveSigningKey(),
      {
        getRequest: () => this.currentRequest(),
        getAllRoutes: () => this.routes,
      }
    );

    // Uri::route()/URL facade share the router's generator
    Uri.setUrlGeneratorResolver(() => this.urlGenerator);

    if (!app.bound('url')) {
      app.instance('url', this.urlGenerator);
    }

    // Route::redirect()/Route::view() register cacheable controller-string
    // actions (like Laravel's RedirectController/ViewController), so the
    // container names they use ship with every router instance. The binding
    // key drops the leading backslash the action keeps to mark these names as
    // absolute, immune to group namespaces.
    const redirectKey = REDIRECT_CONTROLLER.replace(/^\\+/, '');
    const viewKey = VIEW_CONTROLLER.replace(/^\\+/, '');

    if (!app.bound(redirectKey)) {
      app.singleton(redirectKey, () => new RedirectController());
    }

    if (!app.bound(viewKey)) {
      app.singleton(viewKey, () => new ViewController(app));
    }
  }

  /**
   * The request being dispatched in the current async context, if any
   * Laravel: the 'request' binding UrlGenerator resolves from the container
   */
  currentRequest(): Request | null {
    return Router.dispatchContext.getStore()?.request ?? null;
  }

  /**
   * The application key for URL signatures, resolved per call so late-bound
   * configuration still works
   */
  private resolveSigningKey(): string | Buffer | null {
    try {
      const config = this.app.bound('config') ? this.app.make<ConfigClass>('config') : null;
      const key = config?.get<string>('app.key');

      if (typeof key === 'string' && key !== '') {
        return key;
      }

      if (Buffer.isBuffer(key)) {
        return key;
      }
    } catch {
      // Config repository unavailable: fall through to the environment
    }

    return process.env.APP_KEY ?? null;
  }

  /**
   * Get the route resolver shared by binding and controller reflection
   */
  getRouteResolver(): RouteResolver {
    return this.routeResolver;
  }

  /**
   * The shared exception handler dispatch failures are rendered with
   * Laravel: Router resolves the ExceptionHandler contract from the container
   */
  getExceptionHandler(): Handler {
    this.exceptionHandler ??= resolveExceptionHandler(this.app);
    return this.exceptionHandler;
  }

  /**
   * Drop the memoised exception handler so the next dispatch resolves the
   * container's current binding again - the seam tests use after swapping
   * the handler (withoutExceptionHandling)
   */
  forgetExceptionHandler(): void {
    this.exceptionHandler = undefined;
  }

  /**
   * Register an explicit binding for a route parameter
   * Laravel: Route::bind('user', fn ($value) => ...)
   */
  bind(key: string, callback: RouteBinder): void {
    this.routeResolver.bind(key, callback);
  }

  /**
   * Register an explicit model binding for a route parameter
   * Laravel: Route::model('user', User::class)
   */
  model(key: string, ModelClass: typeof Ensemble): void {
    this.routeResolver.model(key, ModelClass);
  }

  /**
   * Register a global parameter constraint for every current and future
   * route that declares a parameter of that name
   * Laravel: Route::pattern('id', '[0-9]+')
   */
  pattern(name: string, regex: string): this {
    Route.pattern(name, regex);
    return this;
  }

  /**
   * Constrain the most recently registered route, mirroring the
   * scopeBindings() convention for calls that arrive after registration
   * Laravel: Route::where(...)
   */
  where(constraints: string | Record<string, string>, pattern?: string): this {
    const route = this.routes[this.routes.length - 1];

    if (!route) {
      throw new Error('No registered route for where() to constrain.');
    }

    route.where(constraints, pattern);
    return this;
  }

  /**
   * Enable scoped bindings for the current group or the last registered route
   * Laravel: Route::scopeBindings()
   */
  scopeBindings(): this {
    if (this.hasGroupStack()) {
      this.groupStack[this.groupStack.length - 1].scopeBindings = true;
    } else if (this.routes.length > 0) {
      this.routes[this.routes.length - 1].scopeBindings();
    }

    return this;
  }

  /**
   * Register a new GET route
   * Laravel: Route::get('/path', action)
   */
  get(uri: string, action: RouteAction): Route {
    return this.addRoute(['GET', 'HEAD'], uri, action);
  }

  /**
   * Register a new POST route
   * Laravel: Route::post('/path', action)
   */
  post(uri: string, action: RouteAction): Route {
    return this.addRoute(['POST'], uri, action);
  }

  /**
   * Register a new PUT route
   * Laravel: Route::put('/path', action)
   */
  put(uri: string, action: RouteAction): Route {
    return this.addRoute(['PUT'], uri, action);
  }

  /**
   * Register a new PATCH route
   * Laravel: Route::patch('/path', action)
   */
  patch(uri: string, action: RouteAction): Route {
    return this.addRoute(['PATCH'], uri, action);
  }

  /**
   * Register a new DELETE route
   * Laravel: Route::delete('/path', action)
   */
  delete(uri: string, action: RouteAction): Route {
    return this.addRoute(['DELETE'], uri, action);
  }

  /**
   * Register a new OPTIONS route
   * Laravel: Route::options('/path', action)
   */
  options(uri: string, action: RouteAction): Route {
    return this.addRoute(['OPTIONS'], uri, action);
  }

  /**
   * Register a new route responding to all verbs
   * Laravel: Route::any('/path', action)
   */
  any(uri: string, action: RouteAction): Route {
    return this.addRoute(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], uri, action);
  }

  /**
   * Register a new route with the given methods (case-insensitive, like
   * Laravel's match())
   * Laravel: Route::match(['get', 'post'], '/path', action)
   */
  match(methods: HttpMethod[] | string[], uri: string, action: RouteAction): Route {
    const normalized = methods.map((method) => String(method).toUpperCase() as HttpMethod);

    return this.addRoute(normalized, uri, action);
  }

  /**
   * Register a catch-all route that only runs when nothing else matched
   * Laravel: Route::fallback(action)
   */
  fallback(action: RouteAction): Route {
    const route = this.addRoute(['GET', 'HEAD'], '/:fallback', action);
    route.where('fallback', '.*');
    route.isFallback = true;
    this.name('fallback', route);

    return route;
  }

  /**
   * Register the seven conventional resource routes
   * Laravel: Route::resource('users', UserController::class)
   */
  resource(name: string, controller: ResourceController, options: ResourceOptions = {}): Route[] {
    if (name.includes('/')) {
      const [prefix, resource] = this.splitPrefixedResource(name);

      return this.withAttributes({ prefix }, () => this.resource(resource, controller, options));
    }

    return this.registerResource(name, controller, options, { api: false, singleton: false });
  }

  /**
   * Register the API resource routes (create/edit omitted)
   * Laravel: Route::apiResource('users', UserController::class)
   */
  apiResource(name: string, controller: ResourceController, options: ResourceOptions = {}): Route[] {
    if (name.includes('/')) {
      const [prefix, resource] = this.splitPrefixedResource(name);

      return this.withAttributes({ prefix }, () => this.apiResource(resource, controller, options));
    }

    return this.registerResource(name, controller, options, { api: true, singleton: false });
  }

  /**
   * Register an array of resource controllers
   * Laravel: Route::resources(['photos' => PhotoController::class, ...])
   */
  resources(resources: Record<string, ResourceController>, options: ResourceOptions = {}): Route[] {
    const routes: Route[] = [];

    for (const [name, controller] of Object.entries(resources)) {
      routes.push(...this.resource(name, controller, options));
    }

    return routes;
  }

  /**
   * Register an array of API resource controllers
   * Laravel: Route::apiResources([...])
   */
  apiResources(resources: Record<string, ResourceController>, options: ResourceOptions = {}): Route[] {
    const routes: Route[] = [];

    for (const [name, controller] of Object.entries(resources)) {
      routes.push(...this.apiResource(name, controller, options));
    }

    return routes;
  }

  /**
   * Register an array of resource controllers whose models can be soft
   * deleted: every generated item route accepts trashed bindings
   * Laravel: Route::softDeletableResources(['pods' => PodController::class])
   */
  softDeletableResources(resources: Record<string, ResourceController>, options: ResourceOptions = {}): Route[] {
    const routes: Route[] = [];

    for (const [name, controller] of Object.entries(resources)) {
      routes.push(...this.resource(name, controller, { ...options, trashed: options.trashed ?? true }));
    }

    return routes;
  }

  /**
   * Register the singleton resource routes (no id parameter)
   * Laravel: Route::singleton('avatar', AvatarController::class)
   */
  singleton(name: string, controller: ResourceController, options: ResourceOptions = {}): Route[] {
    if (name.includes('/')) {
      const [prefix, resource] = this.splitPrefixedResource(name);

      return this.withAttributes({ prefix }, () => this.singleton(resource, controller, options));
    }

    return this.registerResource(name, controller, options, { api: false, singleton: true });
  }

  /**
   * Register the API singleton routes (show/update, plus the creatable /
   * destroyable extras)
   * Laravel: Route::apiSingleton('avatar', AvatarController::class)
   */
  apiSingleton(name: string, controller: ResourceController, options: ResourceOptions = {}): Route[] {
    if (name.includes('/')) {
      const [prefix, resource] = this.splitPrefixedResource(name);

      return this.withAttributes({ prefix }, () => this.apiSingleton(resource, controller, options));
    }

    return this.registerResource(name, controller, options, { api: true, singleton: true });
  }

  /**
   * Register an array of singleton resource controllers
   * Laravel: Route::singletons([...])
   */
  singletons(singletons: Record<string, ResourceController>, options: ResourceOptions = {}): Route[] {
    const routes: Route[] = [];

    for (const [name, controller] of Object.entries(singletons)) {
      routes.push(...this.singleton(name, controller, options));
    }

    return routes;
  }

  /**
   * Register an array of API singleton resource controllers
   * Laravel: Route::apiSingletons([...])
   */
  apiSingletons(singletons: Record<string, ResourceController>, options: ResourceOptions = {}): Route[] {
    const routes: Route[] = [];

    for (const [name, controller] of Object.entries(singletons)) {
      routes.push(...this.apiSingleton(name, controller, options));
    }

    return routes;
  }

  /**
   * 'admin/users' registers under an 'admin' group prefix, like Laravel's
   * ResourceRegistrar::prefixedResource()
   */
  private splitPrefixedResource(name: string): [string, string] {
    const segments = name.split('/');
    const prefix = segments.slice(0, -1).join('/');

    return [prefix, segments[segments.length - 1]];
  }

  /**
   * Turn one route-definition table into registrations (DRY: the resource
   * actions are never hand-written twice)
   */
  private registerResource(
    name: string,
    controller: ResourceController,
    options: ResourceOptions,
    shape: { api: boolean; singleton: boolean }
  ): Route[] {
    const definitions = shape.singleton
      ? buildSingletonRoutes(name, options, shape.api)
      : buildResourceRoutes(name, options, shape.api);

    const routes: Route[] = [];

    for (const definition of definitions) {
      const routesFor = this.registerResourceRoute(definition, controller, options);
      routes.push(routesFor);
    }

    return routes;
  }

  /**
   * Register one generated resource route, applying the resource options the
   * way ResourceRegistrar::getResourceAction() bakes them into the action
   */
  private registerResourceRoute(
    definition: ResourceRouteDefinition,
    controller: ResourceController,
    options: ResourceOptions
  ): Route {
    const action =
      typeof controller === 'string'
        ? `${controller}@${definition.action}`
        : ([controller, definition.action] as [ResourceController, string]);

    // Laravel registers resource GET routes through Router::get, so they
    // answer HEAD as well as GET
    const methods: HttpMethod[] = definition.methods.includes('GET') ? ['GET', 'HEAD'] : definition.methods;

    const route = this.addRoute(methods, definition.uri, action);
    this.name(definition.name, route);

    if (options.middleware !== undefined) {
      route.middleware(Array.isArray(options.middleware) ? options.middleware : [options.middleware]);
    }

    if (options.withoutMiddleware !== undefined) {
      route.withoutMiddleware(
        Array.isArray(options.withoutMiddleware) ? options.withoutMiddleware : [options.withoutMiddleware]
      );
    }

    if (options.where) {
      this.applyWheres(route, options.where);
    }

    // Laravel unsets the `missing` option on the collection routes (index,
    // create, store) - they carry no parameter to bind
    if (options.missing && ['show', 'edit', 'update', 'destroy'].includes(definition.action)) {
      route.missing(options.missing);
    }

    if (options.trashed && this.trashesAction(definition, options)) {
      route.withTrashed();
    }

    return route;
  }

  /**
   * Whether a generated definition falls under the `trashed` option: `true`
   * covers the show/edit/update item routes, an array names them
   * Laravel: ResourceRegistrar::register() options['trashed'] handling
   */
  private trashesAction(definition: ResourceRouteDefinition, options: ResourceOptions): boolean {
    if (Array.isArray(options.trashed)) {
      return options.trashed.includes(definition.action);
    }

    return defaultTrashedActions([definition]).length > 0;
  }

  /**
   * Register a route that renders a view
   * Laravel: Route::view('/welcome', 'welcome', ['name' => 'Taylor'])
   */
  view(
    uri: string,
    view: string,
    data: Record<string, any> = {},
    status: number = 200,
    headers: Record<string, string> = {}
  ): Route {
    return this.get(uri, `${VIEW_CONTROLLER}@__invoke`).setDefaults({ view, data, status, headers });
  }

  /**
   * Register a redirect route (responds to every verb, like Laravel's
   * RedirectController-backed `any` route)
   * Laravel: Route::redirect('/here', '/there', 301)
   */
  redirect(uri: string, destination: string, status: number = 302): Route {
    return this.any(uri, `${REDIRECT_CONTROLLER}@__invoke`)
      .defaults('destination', destination)
      .defaults('status', status);
  }

  /**
   * Register a permanent (301) redirect route
   * Laravel: Route::permanentRedirect('/here', '/there')
   */
  permanentRedirect(uri: string, destination: string): Route {
    return this.redirect(uri, destination, 301);
  }

  /**
   * Generate the URL for a named route
   * Laravel: route('users.show', ['user' => 1])
   */
  url(name: string, parameters: RouteUrlParameters = {}): string {
    return this.urlGenerator.route(name, parameters);
  }

  /**
   * Generate a signed URL for a named route
   * Laravel: URL::signedRoute('unsubscribe', ['user' => 1])
   */
  signedRoute(name: string, parameters: RouteUrlParameters = {}, expiration?: number | Date): string {
    return this.urlGenerator.signedRoute(name, parameters, expiration);
  }

  /**
   * Generate a temporary signed URL for a named route
   * Laravel: URL::temporarySignedRoute('invite', now()->addMinutes(30))
   */
  temporarySignedRoute(name: string, expiration: number | Date, parameters: RouteUrlParameters = {}): string {
    return this.urlGenerator.temporarySignedRoute(name, expiration, parameters);
  }

  /**
   * Determine whether a request carries a valid (and unexpired) signature
   * Laravel: $request->hasValidSignature()
   */
  hasValidSignature(request: Request): boolean {
    return this.urlGenerator.hasValidSignature(request);
  }

  /**
   * The URL generator behind url()/signedRoute(), for apps that want to
   * build URLs without the router facade
   */
  getUrlGenerator(): UrlGenerator {
    return this.urlGenerator;
  }

  /**
   * The route handling the request currently being dispatched, or null
   * Laravel: Route::current()
   */
  current(): Route | null {
    return Router.dispatchContext.getStore()?.route ?? null;
  }

  /**
   * The name of the route handling the current request
   * Laravel: Route::currentRouteName()
   */
  currentRouteName(): string | null {
    return this.current()?.name ?? null;
  }

  /**
   * Add a route to the collection, resolving action strings against the
   * current group attributes (controller/namespace) and applying the merged
   * frame's attributes afterwards - Laravel's Router::createRoute order:
   * prefix the URI, build the route, merge group attributes, add wheres.
   */
  private addRoute(methods: HttpMethod[], uri: string, action: RouteAction): Route {
    const frame = this.lastGroup();
    const route = new Route(methods, this.prefixUri(uri), this.resolveAction(action, frame));
    route.setRouter(this);

    // Apply group attributes
    if (frame) {
      this.applyGroupAttributes(route, frame);
    }

    this.routes.push(route);

    return route;
  }

  /**
   * Create a route group with shared attributes
   * Laravel: Route::group(['middleware' => 'auth'], function() {...})
   */
  group(attributes: RouteGroupAttributes, callback: (router: Router) => void): this {
    this.updateGroupStack(attributes);

    const start = this.routes.length;

    try {
      callback(this);
    } finally {
      this.nameUnnamedRoutes(start);
      this.groupStack.pop();
    }

    return this;
  }

  /**
   * Push a merged frame onto the group stack for the duration of the callback
   * Laravel: Router::updateGroupStack() / Router::group()
   */
  private updateGroupStack(attributes: RouteGroupAttributes): void {
    this.groupStack.push(mergeGroupAttributes(attributes, this.lastGroup()));
  }

  /**
   * Register routes with one-off attributes: the attributes behave like an
   * innermost group wrapping everything the callback registers, the registrar
   * form of Laravel's action-array attribute flow.
   */
  withAttributes<T>(attributes: RouteGroupAttributes, callback: () => T): T {
    this.updateGroupStack(attributes);

    const start = this.routes.length;

    try {
      return callback();
    } finally {
      this.nameUnnamedRoutes(start);
      this.groupStack.pop();
    }
  }

  /**
   * Laravel's group `as` attribute names every route in the group that never
   * receives an explicit name; apply the accumulated prefix to routes created
   * since the group opened when it closes.
   */
  private nameUnnamedRoutes(start: number): void {
    const frame = this.lastGroup();

    if (!frame || frame.name === '') {
      return;
    }

    for (const route of this.routes.slice(start)) {
      if (!route.name) {
        this.namedRoutes.set(frame.name, route);
        route.setName(frame.name);
      }
    }
  }

  /**
   * Resolve an action against the current frame: bare method strings become
   * controller references (Laravel's prependGroupController), and string
   * controller names gain the group namespace (prependGroupNamespace).
   */
  private resolveAction(action: RouteAction, frame: MergedGroupAttributes | null): RouteAction {
    if (typeof action !== 'string' || frame === null) {
      return action;
    }

    if (frame.controller !== undefined && !action.includes('@')) {
      const { controller } = frame;

      // Laravel checks the controller's methods first, so even a bare string
      // that names a container-bound class routes to the group controller
      return typeof controller === 'function' ? [controller, action] : `${controller.replace(/^\\+/, '')}@${action}`;
    }

    if (frame.namespace && !action.startsWith('\\')) {
      const [head, ...rest] = action.split('@');
      const qualified = head.startsWith(frame.namespace) ? head : `${frame.namespace}\\${head}`;

      return rest.length > 0 ? `${qualified}@${rest.join('@')}` : qualified;
    }

    return action;
  }

  /**
   * Register a route with a name, composing any group name prefixes.
   * Called with just a name it starts a fluent named group instead, like
   * Laravel's `Route::name('users.')->group(...)`.
   * Laravel: Route::name() / RouteRegistrar attribute flow
   */
  name(name: string): RouteRegistrar;
  name(name: string, route: Route): void;
  name(name: string, route?: Route): RouteRegistrar | void {
    if (route === undefined) {
      return new RouteRegistrar(this, { name });
    }

    const fullName = route.namePrefix ? `${route.namePrefix}.${name}` : name;
    this.namedRoutes.set(fullName, route);
    route.setName(fullName);
  }

  /**
   * Start a fluent group for a name prefix (Laravel's `as` attribute)
   * Laravel: Route::as('admin.')->group(...)
   */
  as(name: string): RouteRegistrar {
    return new RouteRegistrar(this, { name });
  }

  /**
   * Start a fluent group for a URI prefix
   * Laravel: Route::prefix('admin')->group(...)
   */
  prefix(prefix: string): RouteRegistrar {
    return new RouteRegistrar(this, { prefix });
  }

  /**
   * Start a fluent group for a domain constraint
   * Laravel: Route::domain('acme.test')->group(...)
   */
  domain(domain: string): RouteRegistrar {
    return new RouteRegistrar(this, { domain });
  }

  /**
   * Start a fluent group with shared middleware
   * Laravel: Route::middleware(['auth', 'signed'])->group(...)
   */
  middleware(middleware: MiddlewareArgument | MiddlewareArgument[]): RouteRegistrar {
    return new RouteRegistrar(this, {
      middleware: Array.isArray(middleware) ? middleware : [middleware],
    });
  }

  /**
   * Start a fluent group that removes middleware from route pipelines
   * Laravel: Route::withoutMiddleware('auth')->group(...)
   */
  withoutMiddleware(middleware: MiddlewareArgument | MiddlewareArgument[]): RouteRegistrar {
    return new RouteRegistrar(this, { withoutMiddleware: middleware });
  }

  /**
   * Start a fluent group bound to a controller: bare method-name actions
   * inside it dispatch to the controller
   * Laravel: Route::controller(UserController::class)->group(...)
   */
  controller(controller: ResourceController): RouteRegistrar {
    return new RouteRegistrar(this, { controller });
  }

  /**
   * Start a fluent group gated by the 'can' authorization middleware
   * Laravel: Route::can('update', 'post')->group(...)
   */
  can(ability: string, models: string | string[] = []): RouteRegistrar {
    return new RouteRegistrar(this, { can: [[ability, models]] });
  }

  /**
   * Get a route by name
   */
  getByName(name: string): Route | undefined {
    return this.namedRoutes.get(name);
  }

  /**
   * The fully merged attributes of the innermost active group, or null
   * Laravel: Router::getGroupAttributes()
   */
  private lastGroup(): MergedGroupAttributes | null {
    return this.groupStack.length > 0 ? this.groupStack[this.groupStack.length - 1] : null;
  }

  /**
   * Apply group attributes to a route, in Laravel's merge order
   */
  private applyGroupAttributes(route: Route, frame: MergedGroupAttributes): void {
    // The URI already carries the accumulated group prefix (prefixUri); the
    // attribute is recorded for inspection only, never re-applied.
    if (frame.prefix !== '') {
      route.prefixAttribute = frame.prefix;
    }

    if (frame.middleware.length > 0) {
      route.middleware([...frame.middleware]);
    }

    if (frame.excludedMiddleware.length > 0) {
      route.withoutMiddleware([...frame.excludedMiddleware]);
    }

    if (frame.scopeBindings === true) {
      route.scopeBindings();
    } else if (frame.scopeBindings === false) {
      route.withoutScopedBindings();
    }

    if (frame.domain !== undefined) {
      route.domain = frame.domain;
    }

    if (frame.name !== '') {
      route.namePrefix = frame.name;
    }

    this.applyWheres(route, frame.where);

    for (const [ability, models] of frame.can) {
      route.can(ability, models ?? []);
    }

    if (frame.missing !== undefined) {
      route.missing(frame.missing);
    }
  }

  /**
   * Apply parameter constraints to the route parameters that exist; extra
   * names are ignored, matching Laravel, where group/pattern constraints
   * only ever reach URIs that actually declare the parameter.
   */
  private applyWheres(route: Route, wheres: Record<string, string>): void {
    const applicable: Record<string, string> = {};

    for (const [name, pattern] of Object.entries(wheres)) {
      if (route.hasParameter(name)) {
        applicable[name] = pattern;
      }
    }

    if (Object.keys(applicable).length > 0) {
      route.where(applicable);
    }
  }

  /**
   * Resolve a string controller reference to its class through the
   * container, or null when it is not bound - the seam Laravel's
   * Route::getController() provides for controller middleware.
   */
  resolveControllerClass(ref: string): (new (...args: any[]) => any) | null {
    try {
      const instance = this.app.make<any>(ref.replace(/^\\+/, ''));

      return instance?.constructor ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Get the prefix from the last group on the stack
   * Laravel: Router::prefix()
   */
  private prefixUri(uri: string): string {
    const prefix = this.lastGroup()?.prefix ?? '';

    return prefix ? `/${prefix}/${uri}`.replace(/\/+/g, '/') : uri;
  }

  /**
   * Determine if the router currently has a group stack
   */
  hasGroupStack(): boolean {
    return this.groupStack.length > 0;
  }

  /**
   * Register a named middleware alias
   * Laravel: Router::aliasMiddleware()
   */
  aliasMiddleware(name: string, middleware: Middleware): this {
    this.middlewareAliases.set(name, middleware);
    return this;
  }

  /**
   * Get all registered middleware aliases
   * Laravel: Router::getMiddleware()
   */
  getMiddleware(): Record<string, Middleware> {
    return Object.fromEntries(this.middlewareAliases);
  }

  /**
   * Register a middleware group: a named list of middleware that expands in
   * declared order wherever the group name is referenced
   * Laravel: Router::middlewareGroup()
   */
  middlewareGroup(name: string, middleware: MiddlewareArgument[]): this {
    this.middlewareGroups.set(name, [...middleware]);
    return this;
  }

  /**
   * Get all registered middleware groups
   * Laravel: Router::getMiddlewareGroups()
   */
  getMiddlewareGroups(): Record<string, MiddlewareArgument[]> {
    return Object.fromEntries(this.middlewareGroups);
  }

  /**
   * Add middleware to the start of a group, creating it when missing
   * Laravel: Router::prependMiddlewareToGroup()
   */
  prependMiddlewareToGroup(name: string, ...middleware: MiddlewareArgument[]): this {
    this.middlewareGroups.set(name, [...middleware, ...(this.middlewareGroups.get(name) ?? [])]);
    return this;
  }

  /**
   * Add middleware to the end of a group, creating it when missing
   * Laravel: Router::appendMiddlewareToGroup()
   */
  appendMiddlewareToGroup(name: string, ...middleware: MiddlewareArgument[]): this {
    this.middlewareGroups.set(name, [...(this.middlewareGroups.get(name) ?? []), ...middleware]);
    return this;
  }

  /**
   * Set the relative priority ordering for gathered middleware
   * Laravel: Router::middlewarePriority()
   */
  middlewarePriority(middleware: MiddlewareArgument[]): this {
    this.middlewarePriorityList = [...middleware];
    return this;
  }

  /**
   * Resolve middleware references into executable functions: alias names
   * resolve to their middleware, group names expand to their members in
   * declared order (recursively), and functions pass through untouched.
   * Excluded names/functions are dropped from the expansion, so
   * withoutMiddleware('auth') removes that middleware wherever it came from.
   * Laravel: Router::resolveMiddleware() / MiddlewareNameResolver::resolve()
   */
  resolveMiddleware(middleware: MiddlewareArgument[], excluded: MiddlewareArgument[] = []): Middleware[] {
    return this.sortMiddleware(this.flattenMiddleware(middleware, excluded, new Set()));
  }

  /**
   * Expand every name in the list into its middleware, in order
   */
  private flattenMiddleware(
    middleware: MiddlewareArgument[],
    excluded: MiddlewareArgument[],
    visitingGroups: Set<string>
  ): Middleware[] {
    const flattened: Middleware[] = [];

    for (const entry of middleware) {
      if (typeof entry === 'function') {
        if (!excluded.includes(entry)) {
          flattened.push(entry);
        }
        continue;
      }

      // Excluding a name removes the alias or the whole group expansion
      if (excluded.includes(entry)) {
        continue;
      }

      const group = this.middlewareGroups.get(entry);

      if (group) {
        if (visitingGroups.has(entry)) {
          throw new Error(`Middleware group [${entry}] references itself.`);
        }

        visitingGroups.add(entry);
        flattened.push(...this.flattenMiddleware(group, excluded, visitingGroups));
        visitingGroups.delete(entry);
        continue;
      }

      const alias = this.middlewareAliases.get(entry);

      if (!alias) {
        const parameterized = this.resolveParameterizedAlias(entry);

        if (!parameterized) {
          throw new Error(`Middleware [${entry}] is not registered as an alias or a group.`);
        }

        flattened.push(parameterized);
        continue;
      }

      flattened.push(alias);
    }

    return flattened;
  }

  /**
   * Expand a `name:params` reference against the named alias, forwarding
   * the comma-separated parameters to the middleware like Laravel's
   * `handle($request, $next, ...$args)` - e.g. `can:update,post` invokes
   * the `can` alias with ['update', 'post']
   */
  private resolveParameterizedAlias(entry: string): Middleware | null {
    if (this.parameterizedAliases.has(entry)) {
      return this.parameterizedAliases.get(entry) ?? null;
    }

    const separator = entry.indexOf(':');

    if (separator === -1) {
      return null;
    }

    const name = entry.slice(0, separator);
    const base = this.middlewareAliases.get(name);

    if (!base) {
      return null;
    }

    const args = entry
      .slice(separator + 1)
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0);

    // Look the base alias up at call time so re-registering `name` (e.g. an
    // app overriding the 'can' alias) is honoured; the wrapper identity is
    // stable so ordering and exclusion stay predictable
    const middleware: Middleware = (req, res, next) =>
      (this.middlewareAliases.get(name) ?? base)(req, res, next, ...args);

    this.parameterizedAliases.set(entry, middleware);

    return middleware;
  }

  /**
   * Order middleware by the registered priority map. Port of Laravel's
   * Illuminate\Routing\SortedMiddleware: each pass moves the first
   * out-of-priority-order middleware above the last prioritized one seen,
   * then re-runs until stable; middleware without a priority entry keep
   * their relative positions.
   */
  private sortMiddleware(middleware: Middleware[]): Middleware[] {
    const priority = this.flattenMiddleware(this.middlewarePriorityList, [], new Set());
    let lastIndex = 0;
    let lastPriorityIndex: number | undefined;

    for (let index = 0; index < middleware.length; index++) {
      const priorityIndex = priority.indexOf(middleware[index]);

      if (priorityIndex !== -1) {
        // This middleware outranks the last prioritized one we saw, so move
        // it above that one and re-sort from scratch
        if (lastPriorityIndex !== undefined && priorityIndex < lastPriorityIndex) {
          return this.sortMiddleware(this.moveMiddleware(middleware, index, lastIndex));
        }

        lastIndex = index;
        lastPriorityIndex = priorityIndex;
      }
    }

    return this.uniqueMiddleware(middleware);
  }

  /**
   * Splice a middleware into a new position, removing its old entry
   * Laravel: SortedMiddleware::moveMiddleware()
   */
  private moveMiddleware(middleware: Middleware[], from: number, to: number): Middleware[] {
    const moved = [...middleware];
    const [entry] = moved.splice(from, 1);
    moved.splice(to, 0, entry);
    return moved;
  }

  /**
   * Middleware registered more than once (e.g. by a group and by name) only
   * run once, keeping their first position
   * Laravel: Router::uniqueMiddleware()
   */
  private uniqueMiddleware(middleware: Middleware[]): Middleware[] {
    const seen = new Set<Middleware>();

    return middleware.filter((entry) => {
      if (seen.has(entry)) {
        return false;
      }

      seen.add(entry);
      return true;
    });
  }

  /**
   * Find the route matching a given request
   *
   * Returns a per-request clone with its own parameter bag; fallback routes
   * are consulted only after every regular route has failed to match.
   */
  findRoute(method: string, path: string, host?: string): Route | null {
    const normalized = Route.normalizePath(path);
    const regular = this.matchIn(
      this.routes.filter((route) => !route.isFallback),
      method,
      normalized,
      host
    );

    if (regular) {
      return regular;
    }

    return this.matchIn(
      this.routes.filter((route) => route.isFallback),
      method,
      normalized,
      host
    );
  }

  /**
   * Search one route list for a method/path/domain match and prepare it for
   * this request
   */
  private matchIn(routes: Route[], method: string, path: string, host?: string): Route | null {
    for (const route of routes) {
      if (route.matches(method, path) && route.matchesDomain(host)) {
        return this.prepareRouteForRequest(route, path, host);
      }
    }

    return null;
  }

  /**
   * Clone the matched registration and bind path/domain parameters into the
   * copy so concurrent requests never share a parameter bag
   */
  private prepareRouteForRequest(route: Route, path: string, host?: string): Route {
    const instance = route.clone();
    const pathParameters = instance.bind(path);

    for (const [key, value] of Object.entries(route.bindDomainParameters(host))) {
      if (!(key in pathParameters)) {
        pathParameters[key] = value;
      }
    }

    return instance;
  }

  /**
   * Collect the methods registered for a path, ignoring the request method.
   * Fallback routes are excluded: they answer "anything" by design and must
   * not turn every unmatched path into a 405.
   */
  private allowedMethods(path: string, host?: string): string[] {
    const normalized = Route.normalizePath(path);
    const allowed = new Set<string>();

    for (const route of this.routes) {
      if (route.isFallback) {
        continue;
      }

      if (route.pathMatches(normalized) && route.matchesDomain(host)) {
        for (const method of route.methods) {
          allowed.add(method);
        }
      }
    }

    return [...allowed];
  }

  /**
   * Dispatch the request to a route
   */
  async dispatch(req: Request, res: Response): Promise<void> {
    const context: RequestContext = { route: null, request: req };

    return Router.dispatchContext.run(context, async () => {
      try {
        const host = req.header('host');
        const path = Route.normalizePath(req.path);
        const route = this.findRoute(req.method, path, host);

        if (!route) {
          this.respondMethodMismatch(req, res, path, host);
          return;
        }

        context.route = route;

        try {
          // Resolve route bindings: Route::bind / Route::model / implicit models
          await this.routeResolver.substituteBindings(route);
        } catch (error) {
          // A route-level missing() callback answers binding failures, like
          // Laravel's SubstituteBindings middleware; anything else keeps
          // travelling to the exception handler (404).
          if (error instanceof ModelNotFoundException && route.getMissing()) {
            await this.runMissingBinding(route, req, res, error);

            return;
          }

          throw error;
        }

        // Store the route on the request
        req.setRoute(route);
        req.params = route.getParameters();

        // Run through middleware pipeline
        const pipeline = new Pipeline(req, res);

        await pipeline
          .through(this.resolveMiddleware(route.gatherMiddleware(), route.excludedMiddleware))
          .run(async () => {
            // Execute the route action
            await this.runRoute(route, req, res);
          });
      } catch (error) {
        // One shared handler reports and renders every dispatch failure -
        // including validation, authorization and not-found exceptions. The
        // finished response keeps the Kernel's own catch out of the picture.
        await this.getExceptionHandler().handle(req, error, res);
      }
    });
  }

  /**
   * Answer requests that found no route: 405 with an Allow header when the
   * path exists under other verbs, an Allow-bearing response for OPTIONS,
   * and a NotFoundHttpException - rendered by the exception handler - for
   * paths no route claims at all
   */
  private respondMethodMismatch(req: Request, res: Response, path: string, host?: string): void {
    const allowed = this.allowedMethods(path, host);

    if (allowed.length === 0) {
      throw new NotFoundHttpException();
    }

    res.header('Allow', allowed.join(', '));

    if (req.method === 'OPTIONS') {
      res.status(204).send(undefined);
      return;
    }

    res.status(405).send('Method Not Allowed');
  }

  /**
   * Run the route action
   */
  private async runRoute(route: Route, req: Request, res: Response): Promise<void> {
    const action = route.action;

    let result: any;

    if (typeof action === 'function') {
      // Direct closure
      result = await action(req, res);
    } else if (Array.isArray(action)) {
      // Controller tuple: [ControllerClass, 'method']
      result = await this.callControllerTuple(action, route, req, res);
    } else if (typeof action === 'string') {
      // Controller@method string
      result = await this.callControllerAction(action, route, req, res);
    }

    // If the handler returned a value and response wasn't sent, send it
    await this.respondWithResult(result, req, res);
  }

  /**
   * Deliver whatever an action (or missing-binding handler) returned onto
   * the response, unless it already finished
   */
  private async respondWithResult(result: any, req: Request, res: Response): Promise<void> {
    if (result === undefined || res.finished) {
      return;
    }

    if (result instanceof ResponseObject) {
      // Returned response objects (JsonResponse, RedirectResponse,
      // StreamedResponse) deliver themselves onto the transport
      await result.sendTo(res);
    } else if (result instanceof View) {
      const html = await result.render();
      res.header('Content-Type', 'text/html');
      res.send(html);
    } else {
      res.send(result);
    }
  }

  /**
   * Answer a failed model binding through the route's missing() handler:
   * closures run directly, controller classes resolve from the container and
   * go through their `__invoke`.
   * Laravel: SubstituteBindings middleware + Route::getMissing()
   */
  private async runMissingBinding(
    route: Route,
    req: Request,
    res: Response,
    error: ModelNotFoundException
  ): Promise<void> {
    const handler = route.getMissing();
    const model = error.getModel();
    const ids = error.getIds();

    let result: any;

    if (typeof handler === 'function' && (handler as any).prototype?.__invoke) {
      const controller = this.app.make<any>(handler as new (...args: any[]) => any);
      result = await controller.__invoke(req, model, ids);
    } else if (typeof handler === 'function') {
      result = await (handler as (request: Request, model: Function | undefined, ids: Array<string | number>) => any)(
        req,
        model,
        ids
      );
    }

    await this.respondWithResult(result, req, res);
  }

  /**
   * Call a controller action using tuple format
   * Laravel-style: [UserController, 'index']; a bare [HomeController] runs
   * the invokable controller's `__invoke`
   */
  private async callControllerTuple(
    action: [ResourceController, string?],
    route: Route,
    req: Request,
    res: Response
  ): Promise<any> {
    const [ref, requested] = action;
    const methodName = requested ?? '__invoke';
    const label = typeof ref === 'string' ? ref.replace(/^\\+/, '') : ref.name;

    // Resolve the controller from the container
    let controller: any;

    try {
      controller = this.app.make<any>(ref);
    } catch (error) {
      throw new Error(
        `Controller [${label}] is not resolvable from the container. Bind it, or use the ` +
          `[ControllerClass, 'method'] tuple syntax. Original error: ` +
          `${error instanceof Error ? error.message : String(error)}`
      );
    }

    // Verify the method exists on the controller
    if (typeof controller?.[methodName] !== 'function') {
      if (requested === undefined) {
        throw new Error(`Invalid route action: [${label}].`);
      }

      throw new Error(`Method [${methodName}] does not exist on controller [${label}].`);
    }

    return this.callController(controller, Object.getPrototypeOf(controller), methodName, route, req, res);
  }

  /**
   * Call a controller action given as a 'Controller@method' string,
   * resolving the controller from the container. A bare 'Controller' names
   * an invokable controller dispatched through `__invoke` (Laravel converts
   * these to 'Controller@__invoke' at registration); a leading backslash
   * marks framework controllers that group namespaces must not rewrite.
   * Laravel: 'UserController@index', RouteAction::makeInvokable()
   */
  private async callControllerAction(action: string, route: Route, req: Request, res: Response): Promise<any> {
    const separator = action.lastIndexOf('@');
    const invokable = separator === -1;
    const controllerName = (invokable ? action : action.slice(0, separator)).replace(/^\\+/, '');
    const methodName = invokable || action.slice(separator + 1) === '' ? '__invoke' : action.slice(separator + 1);

    // Resolve the controller from the container
    let controller: any;

    try {
      controller = this.app.make<any>(controllerName);
    } catch (error) {
      throw new Error(
        `Controller [${controllerName}] is not resolvable from the container. Bind it, or use the ` +
          `[ControllerClass, 'method'] tuple syntax. Original error: ` +
          `${error instanceof Error ? error.message : String(error)}`
      );
    }

    if (typeof controller?.[methodName] !== 'function') {
      if (invokable) {
        throw new Error(`Invalid route action: [${controllerName}].`);
      }

      throw new Error(`Method [${methodName}] does not exist on controller [${controllerName}].`);
    }

    return this.callController(controller, Object.getPrototypeOf(controller), methodName, route, req, res);
  }

  /**
   * Resolve an action's dependencies through the shared route resolver and
   * invoke it.
   *
   * FormRequest failures - ValidationException and AccessDeniedHttpException -
   * propagate to the exception handler, which answers 422 with the error bag
   * or 403 respectively.
   */
  private async callController(
    controller: any,
    prototype: any,
    methodName: string,
    route: Route,
    req: Request,
    res: Response
  ): Promise<any> {
    const reflection = this.routeResolver.reflectMethod(prototype, methodName);
    const args = await this.routeResolver.resolveArguments(reflection, route.getParameters(), req, res);

    return await controller[methodName](...args);
  }

  /**
   * Get all registered routes
   */
  getRoutes(): Route[] {
    return this.routes;
  }
}
