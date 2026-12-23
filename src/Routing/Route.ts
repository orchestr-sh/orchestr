import type { MiddlewareArgument } from './Pipeline';

export type { Middleware, MiddlewareArgument } from './Pipeline';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD';

/**
 * A resource/controller reference: either the class itself (dispatched as a
 * `[ControllerClass, 'action']` tuple) or a container-bound name used with
 * the `'Controller@action'` string syntax
 * Laravel: string class names resolved through the container
 */
export type ResourceController = (new (...args: any[]) => any) | string;

/**
 * Everything a route can do for an action: closures, `'Controller@method'`
 * strings, and `[ControllerClass, 'method']` tuples - the second tuple
 * element may be omitted for invokable controllers (`__invoke`).
 */
export type RouteAction = ((...args: any[]) => any) | string | [ResourceController, string?];

/**
 * Handler registered by Route::missing()/Route::missingUsing(): a callable
 * receiving the request plus the failed model class and ids, or a controller
 * class whose `__invoke` method Laravel dispatches through the container.
 * Laravel: Route::$action['missing']
 */
export type MissingHandler =
  | ((request: any, model: Function | undefined, ids: Array<string | number>) => any)
  | (new (...args: any[]) => any);

/**
 * The slice of the Router a Route needs to inspect controller middleware for
 * string actions, mirroring Laravel's Route::setRouter() wiring without the
 * import cycle
 */
export interface RouteControllerResolver {
  resolveControllerClass(ref: string): (new (...args: any[]) => any) | null;
}

/**
 * Controller middleware declaration shapes: a bare name, or one restricted
 * to (or excluded from) specific actions
 * Laravel: Illuminate\Routing\Controllers\Middleware
 */
export type ControllerMiddlewareDefinition =
  | string
  | { middleware: string; only?: string | string[]; except?: string | string[] };

/**
 * Constraint expressions applied by the whereX() helpers
 * Laravel: CreatesRegularExpressionRouteConstraints
 */
const CONSTRAINT_PATTERNS = {
  alpha: '[a-zA-Z]+',
  alphanumeric: '[a-zA-Z0-9]+',
  number: '[0-9]+',
  ulid: '[0-7][0-9a-hjkmnp-tv-zA-HJKMNP-TV-Z]{25}',
  uuid: '[\\da-fA-F]{8}-[\\da-fA-F]{4}-[\\da-fA-F]{4}-[\\da-fA-F]{4}-[\\da-fA-F]{12}',
} as const;

/**
 * Escape a literal string for safe embedding inside a RegExp
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PARAMETER_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Route - Represents a single route in the application
 * Laravel's Illuminate\Routing\Route
 *
 * The registered route is shared across requests, so dispatch never binds
 * parameters on it directly - `clone()` produces a per-request copy with its
 * own `parameters` bag, keeping concurrent dispatches isolated.
 */
export class Route {
  public uri: string;
  public methods: HttpMethod[];
  public action: RouteAction;
  /**
   * Middleware registered on the route in registration order. Entries are
   * middleware functions, alias names or group names; names are resolved by
   * the Router when the route is dispatched.
   * Laravel: Route::$action['middleware']
   */
  public middlewareList: MiddlewareArgument[] = [];
  /**
   * Middleware names/functions removed from this route's pipeline at
   * dispatch time
   * Laravel: Route::$action['excludedMiddleware']
   */
  public excludedMiddleware: MiddlewareArgument[] = [];
  public name?: string;
  /**
   * The bound parameters for this route instance. Raw string values from the
   * URL until route model binding runs; afterwards resolved bindings (models,
   * explicit binder results) replace their entries, matching Laravel's
   * `Route::parameters()` after `substituteBindings()`.
   */
  public parameters: Record<string, any> = {};
  /**
   * Whether child model bindings on this route are constrained by their parent
   * Laravel: Route::$scopedBindings
   */
  public scopedBindings: boolean = false;
  /**
   * Per-route parameter constraints, keyed by parameter name
   * Laravel: Route::where() / Route::$wheres
   */
  public wheres: Record<string, string> = {};
  /**
   * Host constraint inherited from a group's `domain` attribute
   * Laravel: Route::domain()
   */
  public domain?: string;
  /**
   * Fallback routes only run after every regular route failed to match
   * Laravel: Route::fallback()
   */
  public isFallback: boolean = false;
  /**
   * Dot-joined name prefixes contributed by enclosing route groups, applied
   * when the route receives its final name
   */
  public namePrefix?: string;
  /**
   * Default parameter values merged underneath the bound ones
   * Laravel: Route::$defaults (Route::defaults / setDefaults)
   */
  public defaultValues: Record<string, any> = {};
  /**
   * The accumulated group/registrar prefix this route was registered under
   * Laravel: Route::$action['prefix']
   */
  public prefixAttribute = '';
  /**
   * Handler answering a missing model binding on this route
   * Laravel: Route::$action['missing']
   */
  public missingCallback?: MissingHandler;
  /**
   * Whether soft-deleted models may be resolved by implicit binding here
   * Laravel: Route::$withTrashedBindings
   */
  public withTrashedBindings = false;

  private routerRef?: RouteControllerResolver;
  private parameterNames: string[] = [];
  private optionalNames: Set<string> = new Set();
  private compiled?: RegExp;
  private compiledAtVersion: number = -1;
  private domainCompiled?: RegExp;
  private domainParameterNames: string[] = [];

  /**
   * Global per-name parameter constraints; Laravel: Route::pattern() backed
   * by Illuminate\Routing\Route::$patterns
   */
  private static patterns: Map<string, string> = new Map();
  private static patternVersion: number = 0;

  constructor(methods: HttpMethod | HttpMethod[], uri: string, action: RouteAction) {
    this.methods = Array.isArray(methods) ? methods : [methods];
    this.uri = Route.normalizePath(uri);
    this.action = action;
    this.compileRoute();
  }

  /**
   * Normalize a URI or request path: leading slash, collapsed duplicate
   * slashes, trailing slash removed (root '/' excepted)
   */
  static normalizePath(path: string): string {
    let normalized = path.startsWith('/') ? path : `/${path}`;
    normalized = normalized.replace(/\/{2,}/g, '/');

    if (normalized.length > 1) {
      normalized = normalized.replace(/\/+$/, '');
    }

    return normalized;
  }

  /**
   * Register a global constraint applied to every route parameter of that
   * name, current and future
   * Laravel: Route::pattern('id', '[0-9]+')
   */
  static pattern(name: string, regex: string): void {
    Route.assertValidParameterName(name);
    Route.assertValidConstraint(name, regex);
    Route.patterns.set(name, regex);
    Route.patternVersion += 1;
  }

  /**
   * Look up a global constraint
   */
  static getPattern(name: string): string | undefined {
    return Route.patterns.get(name);
  }

  /**
   * Forget every global constraint. The static store outlives individual
   * applications, so tests and tools use this to reset it.
   */
  static flushPatterns(): void {
    Route.patterns.clear();
    Route.patternVersion += 1;
  }

  /**
   * Determine whether a parameter constraint compiles as a regex
   */
  private static assertValidConstraint(name: string, regex: string): void {
    try {
      new RegExp(`^(?:${regex})$`);
    } catch {
      throw new Error(`Invalid regular expression constraint [${regex}] for parameter [${name}].`);
    }
  }

  private static assertValidParameterName(name: string): void {
    if (!PARAMETER_NAME.test(name)) {
      throw new Error(`Invalid route parameter name [${name}].`);
    }
  }

  /**
   * Compile the route pattern into a regex, deriving the parameter list and
   * the constraints from one pass so they can never drift apart
   */
  private compileRoute(): void {
    this.parameterNames = [];
    this.optionalNames = new Set();

    let pattern = '';

    for (const segment of this.uri.split('/').slice(1)) {
      pattern += this.compileSegment(segment);
    }

    this.compiled = new RegExp(`^${pattern}$`);
    this.compiledAtVersion = Route.patternVersion;
  }

  /**
   * Compile one path segment into its regex fragment (including its leading
   * slash). Whole-segment `:name` / `:name?` tokens become capture groups;
   * `:name` tokens embedded in mixed segments compile inline as before.
   */
  private compileSegment(segment: string): string {
    const whole = /^:([a-zA-Z_][a-zA-Z0-9_]*)(\?)?$/.exec(segment);

    if (whole) {
      const [, name, mark] = whole;
      this.parameterNames.push(name);

      if (mark) {
        this.optionalNames.add(name);
      }

      const group = `((?:${this.constraintFor(name)}))`;
      return mark ? `(?:/${group})?` : `/${group}`;
    }

    let fragment = '';
    let rest = segment;

    while (rest.length > 0) {
      const match = /:([a-zA-Z_][a-zA-Z0-9_]*)/.exec(rest);

      if (!match) {
        fragment += escapeRegExp(rest);
        break;
      }

      fragment += escapeRegExp(rest.slice(0, match.index));
      this.parameterNames.push(match[1]);
      fragment += `((?:${this.constraintFor(match[1])}))`;
      rest = rest.slice(match.index + match[0].length);
    }

    return `/${fragment}`;
  }

  /**
   * Resolve the regex constraint for a parameter: the route's own `where`
   * wins over the global `pattern`, which wins over "any one segment"
   */
  private constraintFor(name: string): string {
    return this.wheres[name] ?? Route.patterns.get(name) ?? '[^/]+';
  }

  /**
   * Recompile lazily so constraints registered through Route.pattern() after
   * construction still take effect
   */
  private ensureCompiled(): void {
    if (!this.compiled || this.compiledAtVersion !== Route.patternVersion) {
      this.compileRoute();
    }
  }

  /**
   * Constrain a route parameter to a regex, validated at registration time
   * Laravel: Route::get(...)->where('id', '[0-9]+') and ->where([...])
   */
  where(constraints: string | Record<string, string>, pattern?: string): this {
    const entries: Array<[string, string]> =
      typeof constraints === 'string' ? [[constraints, pattern ?? '']] : Object.entries(constraints);

    for (const [name, regex] of entries) {
      if (!this.parameterNames.includes(name)) {
        throw new Error(`Route [${this.methods.join('|')} ${this.uri}] does not have a parameter named [${name}].`);
      }

      if (regex === '') {
        throw new Error(`A constraint pattern is required for parameter [${name}].`);
      }

      Route.assertValidConstraint(name, regex);
      this.wheres[name] = regex;
    }

    this.compileRoute();
    return this;
  }

  /**
   * Determine whether the URI declares a parameter with this name
   */
  hasParameter(name: string): boolean {
    return this.parameterNames.includes(name);
  }

  /**
   * The parameter names in URI (and therefore capture-group) order
   */
  getParameterNames(): string[] {
    this.ensureCompiled();
    return [...this.parameterNames];
  }

  /**
   * Determine whether a parameter was declared optional (`:name?`)
   */
  isOptionalParameter(name: string): boolean {
    this.ensureCompiled();
    return this.optionalNames.has(name);
  }

  /**
   * Determine if the route matches the given request
   */
  matches(method: string, path: string): boolean {
    if (!this.methods.includes(method as HttpMethod)) {
      return false;
    }

    return this.pathMatches(path);
  }

  /**
   * Determine whether the path matches this route's URI regardless of method
   * (used for 405 / Allow handling)
   */
  pathMatches(path: string): boolean {
    this.ensureCompiled();
    return this.compiled?.test(Route.normalizePath(path)) ?? false;
  }

  /**
   * Determine whether the request host satisfies the route's domain
   * constraint. Routes without a domain always match.
   */
  matchesDomain(host?: string): boolean {
    if (!this.domain) {
      return true;
    }

    if (!host) {
      return false;
    }

    return this.domainRegExp().test(Route.normalizeHost(host));
  }

  /**
   * Strip scheme artifacts and port from a Host header value
   */
  static normalizeHost(host: string): string {
    return host.toLowerCase().replace(/:\d+$/, '');
  }

  private domainRegExp(): RegExp {
    if (!this.domainCompiled) {
      this.domainParameterNames = [];

      const compiled = (this.domain ?? '')
        .split('.')
        .map((label) => {
          const match = /^:([a-zA-Z_][a-zA-Z0-9_]*)$/.exec(label);

          if (!match) {
            // Host headers are compared case-insensitively
            return escapeRegExp(label.toLowerCase());
          }

          this.domainParameterNames.push(match[1]);
          return '([^./]+)';
        })
        .join('\\.');

      this.domainCompiled = new RegExp(`^${compiled}$`);
    }

    return this.domainCompiled;
  }

  /**
   * Capture the domain-constraint parameters for a host. Pure: returns a new
   * bag instead of touching `parameters`.
   */
  bindDomainParameters(host?: string): Record<string, any> {
    const values: Record<string, any> = {};

    if (!this.domain || !host) {
      return values;
    }

    const match = this.domainRegExp().exec(Route.normalizeHost(host));

    if (match) {
      this.domainParameterNames.forEach((name, index) => {
        values[name] = Route.decode(match[index + 1]);
      });
    }

    return values;
  }

  /**
   * Bind the route parameters from the path
   *
   * An optional segment (`:id?`) that matched nothing is left out entirely,
   * the way Laravel's `Route::parameters()` omits missing optional values.
   * Default values registered through `defaults()` sit underneath the matched
   * values, like Laravel's `RouteParameterBinder::addDefaultParametersTo()`.
   * Values are URL-decoded. Returns the bound bag.
   */
  bind(path: string): Record<string, any> {
    this.ensureCompiled();
    const match = this.compiled?.exec(Route.normalizePath(path));

    this.parameters = { ...this.defaultValues };

    if (match) {
      this.parameterNames.forEach((name, index) => {
        const value = match[index + 1];

        if (value === undefined || (value === '' && this.optionalNames.has(name))) {
          return;
        }

        this.parameters[name] = Route.decode(value);
      });
    }

    return this.parameters;
  }

  /**
   * Percent-decode a captured value, tolerating malformed sequences
   */
  private static decode(value: string): string {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  /**
   * Copy the route for a single request so parameter binding and model
   * substitution never mutate the shared registration
   */
  clone(): Route {
    const route = new Route(this.methods, this.uri, this.action);
    route.middlewareList = [...this.middlewareList];
    route.excludedMiddleware = [...this.excludedMiddleware];
    route.name = this.name;
    route.wheres = { ...this.wheres };
    route.domain = this.domain;
    route.scopedBindings = this.scopedBindings;
    route.isFallback = this.isFallback;
    route.namePrefix = this.namePrefix;
    route.defaultValues = { ...this.defaultValues };
    route.prefixAttribute = this.prefixAttribute;
    route.missingCallback = this.missingCallback;
    route.withTrashedBindings = this.withTrashedBindings;
    route.routerRef = this.routerRef;
    route.compileRoute();
    return route;
  }

  /**
   * Add middleware to the route, in registration order. Accepts middleware
   * functions as well as alias/group names resolved at dispatch.
   * Called without arguments it returns the registered middleware, like
   * Laravel's `Route::middleware()` getter.
   * Laravel: Route::middleware('auth')
   */
  middleware(): MiddlewareArgument[];
  middleware(middleware: MiddlewareArgument | MiddlewareArgument[]): this;
  middleware(middleware?: MiddlewareArgument | MiddlewareArgument[]): MiddlewareArgument[] | this {
    if (middleware === undefined) {
      return this.getMiddleware();
    }

    const middlewares = Array.isArray(middleware) ? middleware : [middleware];
    this.middlewareList.push(...middlewares);
    return this;
  }

  /**
   * Get the middleware registered on this route
   * Laravel: Route::$action['middleware']
   */
  getMiddleware(): MiddlewareArgument[] {
    return this.middlewareList;
  }

  /**
   * All middleware the route runs, route-level first, then the ones declared
   * by its controller - the set the Router resolves at dispatch time
   * Laravel: Route::gatherMiddleware()
   */
  gatherMiddleware(): MiddlewareArgument[] {
    const gathered: MiddlewareArgument[] = [];
    const seen = new Set<MiddlewareArgument>();

    for (const entry of [...this.middlewareList, ...this.controllerMiddleware()]) {
      if (!seen.has(entry)) {
        seen.add(entry);
        gathered.push(entry);
      }
    }

    return gathered;
  }

  /**
   * Middleware declared by the route's controller class through a static
   * `middleware()` method, filtered against the action being dispatched
   * Laravel: Route::controllerMiddleware() (HasMiddleware::middleware())
   */
  controllerMiddleware(): MiddlewareArgument[] {
    const ControllerClass = this.controllerClassRef();

    if (typeof ControllerClass !== 'function' || typeof (ControllerClass as any).middleware !== 'function') {
      return [];
    }

    const method = this.getControllerMethod();
    const gathered: MiddlewareArgument[] = [];

    for (const definition of (ControllerClass as any).middleware() as ControllerMiddlewareDefinition[]) {
      const entry = typeof definition === 'string' ? { middleware: definition } : definition;

      if (entry.middleware === undefined) {
        continue;
      }

      if (Route.methodExcludedByOptions(method ?? '', { only: entry.only, except: entry.except })) {
        continue;
      }

      gathered.push(entry.middleware);
    }

    return gathered;
  }

  /**
   * Determine whether a controller middleware entry skips the given action
   * Laravel: FiltersControllerMiddleware::methodExcludedByOptions()
   */
  static methodExcludedByOptions(
    method: string,
    options: { only?: string | string[]; except?: string | string[] }
  ): boolean {
    const only = options.only === undefined ? undefined : Array.isArray(options.only) ? options.only : [options.only];
    const except =
      options.except === undefined ? undefined : Array.isArray(options.except) ? options.except : [options.except];

    return (only !== undefined && !only.includes(method)) || (except !== undefined && except.includes(method));
  }

  /**
   * Exclude middleware from this route's pipeline by alias/group name or by
   * the middleware function itself
   * Laravel: Route::withoutMiddleware('auth')
   */
  withoutMiddleware(middleware: MiddlewareArgument | MiddlewareArgument[]): this {
    const middlewares = Array.isArray(middleware) ? middleware : [middleware];
    this.excludedMiddleware.push(...middlewares);
    return this;
  }

  /**
   * Set the route name
   * Laravel: Route::name('users.index')
   */
  setName(name: string): this {
    this.name = name;
    return this;
  }

  /**
   * Enable scoped model binding for this route
   * Laravel: Route::get('/users/{user}/posts/{post}', ...)->scopeBindings()
   *
   * Child bindings resolved after a parent model binding are constrained by
   * the parent, so a sibling row that exists but does not belong to the
   * parent yields a ModelNotFoundException.
   */
  scopeBindings(): this {
    this.scopedBindings = true;
    return this;
  }

  /**
   * Get the route parameters
   */
  getParameters(): Record<string, any> {
    return this.parameters;
  }

  /**
   * Get a specific parameter value
   */
  parameter(name: string, defaultValue?: any): any {
    return this.parameters[name] ?? defaultValue;
  }

  // -------------------------------------------------------------------------
  // Action & attribute inspection (Laravel: Illuminate\Routing\Route)
  // -------------------------------------------------------------------------

  /**
   * Attach the router so controller-based inspection can resolve string
   * actions through the container
   * Laravel: Route::setRouter()
   */
  setRouter(router: RouteControllerResolver): this {
    this.routerRef = router;
    return this;
  }

  /**
   * Get the route's name
   * Laravel: Route::getName()
   */
  getName(): string | null {
    return this.name ?? null;
  }

  /**
   * Get the route's domain constraint
   * Laravel: Route::getDomain()
   */
  getDomain(): string | null {
    return this.domain ?? null;
  }

  /**
   * Get the prefix the route was registered under (group/registrar prefixes)
   * Laravel: Route::getPrefix()
   */
  getPrefix(): string | null {
    return this.prefixAttribute === '' ? null : this.prefixAttribute;
  }

  /**
   * Prepend a prefix to the route URI, tracking it on the route
   * Laravel: Route::prefix()
   */
  prefix(prefix: string): this {
    const clean = prefix ?? '';

    if (clean !== '') {
      const merged = `${clean.replace(/\/+$/, '')}/${this.prefixAttribute.replace(/^\/+/, '')}`
        .replace(/\/{2,}/g, '/')
        .replace(/^\/+|\/+$/g, '');

      if (merged !== '') {
        this.prefixAttribute = merged;
      }

      this.uri = Route.normalizePath(`/${clean}/${this.uri.replace(/^\/+/, '')}`);
      this.compileRoute();
    }

    return this;
  }

  /**
   * The controller reference for controller actions: the class (tuple form)
   * or the bound name (string form). Closures report null.
   * Laravel: Route::getController()
   */
  getController(): ResourceController | null {
    if (typeof this.action === 'function') {
      return null;
    }

    if (Array.isArray(this.action)) {
      return this.action[0];
    }

    return this.action;
  }

  /**
   * The controller behind the action as a class reference, resolving string
   * controllers through the router's container binding when available
   */
  controllerClassRef(): ResourceController | null {
    const controller = this.getController();

    if (controller === null || typeof controller === 'function') {
      return controller;
    }

    const name = controller.split('@')[0].replace(/^\\+/, '');

    return this.routerRef?.resolveControllerClass(name) ?? null;
  }

  /**
   * Get the controller class name for the route action
   * Laravel: Route::getControllerClass()
   */
  getControllerClass(): string | null {
    const controller = this.getController();

    if (controller === null) {
      return null;
    }

    if (typeof controller === 'function') {
      return controller.name;
    }

    const separator = controller.lastIndexOf('@');

    return separator === -1 ? controller : controller.slice(0, separator);
  }

  /**
   * Get the controller method for the route action ('__invoke' for bare
   * controller references, null for closures)
   * Laravel: Route::getControllerMethod()
   */
  getControllerMethod(): string | null {
    if (typeof this.action === 'function') {
      return null;
    }

    if (Array.isArray(this.action)) {
      return this.action[1] ?? '__invoke';
    }

    const separator = this.action.lastIndexOf('@');

    return separator === -1 ? '__invoke' : this.action.slice(separator + 1);
  }

  /**
   * Read the route's handler
   * Laravel: Route::$action['uses']
   */
  uses(): RouteAction;
  /**
   * Replace the route's handler, accepting `[Controller, 'method']` tuples
   * Laravel: Route::uses()
   */
  uses(action: RouteAction | [ResourceController, string]): this;
  uses(action?: RouteAction | [ResourceController, string]): RouteAction | this {
    if (action === undefined) {
      return this.action;
    }

    // Laravel's uses() normalizes list-style actions; Orchestr keeps the
    // tuple form so class references stay dispatchable without a container
    this.action = action as RouteAction;

    return this;
  }

  /**
   * Get the action array - or one of its keys - in Laravel's shape: uses,
   * controller, as, domain, prefix, middleware, excluded_middleware, where,
   * scope_bindings, defaults and missing
   * Laravel: Route::getAction()
   */
  getAction(key?: string): any {
    const action: Record<string, any> = {
      uses: this.action,
      controller:
        typeof this.action === 'function' ? undefined : this.getControllerClass() + '@' + this.getControllerMethod(),
      as: this.name,
      domain: this.domain,
      prefix: this.prefixAttribute === '' ? undefined : this.prefixAttribute,
      middleware: this.middlewareList,
      excluded_middleware: this.excludedMiddleware,
      where: this.wheres,
      scope_bindings: this.scopedBindings,
      defaults: this.defaultValues,
      missing: this.missingCallback,
    };

    return key === undefined ? action : action[key];
  }

  /**
   * Get the action name: 'Controller@method' for controllers, 'Closure' for
   * functions
   * Laravel: Route::getActionName()
   */
  getActionName(): string {
    return typeof this.action === 'function' ? 'Closure' : `${this.getControllerClass()}@${this.getControllerMethod()}`;
  }

  /**
   * Set a default value for a route parameter
   * Laravel: Route::defaults('foo', 'bar')
   */
  defaults(name: string, value: any): this {
    this.defaultValues[name] = value;
    return this;
  }

  /**
   * Replace all default parameter values
   * Laravel: Route::setDefaults([...])
   */
  setDefaults(defaults: Record<string, any>): this {
    this.defaultValues = { ...defaults };
    return this;
  }

  /**
   * The default parameter values
   * Laravel: Route::$defaults
   */
  getDefaults(): Record<string, any> {
    return this.defaultValues;
  }

  /**
   * Gate the route behind the 'can' authorization middleware
   * Laravel: Route::can('update', ['post'])
   */
  can(ability: string, models: string | string[] = []): this {
    const args = Array.isArray(models) ? models : models === undefined || models === '' ? [] : [models];

    return this.middleware(args.length === 0 ? [`can:${ability}`] : [`can:${ability},${args.join(',')}`]);
  }

  /**
   * Constrain parameters to digits
   * Laravel: Route::whereNumber('id')
   */
  whereNumber(parameters: string | string[]): this {
    return this.assignConstraint(parameters, CONSTRAINT_PATTERNS.number);
  }

  /**
   * Constrain parameters to alphabetic characters
   * Laravel: Route::whereAlpha('name')
   */
  whereAlpha(parameters: string | string[]): this {
    return this.assignConstraint(parameters, CONSTRAINT_PATTERNS.alpha);
  }

  /**
   * Constrain parameters to letters and digits
   * Laravel: Route::whereAlphaNumeric('slug')
   */
  whereAlphaNumeric(parameters: string | string[]): this {
    return this.assignConstraint(parameters, CONSTRAINT_PATTERNS.alphanumeric);
  }

  /**
   * Constrain a parameter to UUID format
   * Laravel: Route::whereUuid('post')
   */
  whereUuid(parameters: string | string[]): this {
    return this.assignConstraint(parameters, CONSTRAINT_PATTERNS.uuid);
  }

  /**
   * Constrain a parameter to ULID format
   * Laravel: Route::whereUlid('order')
   */
  whereUlid(parameters: string | string[]): this {
    return this.assignConstraint(parameters, CONSTRAINT_PATTERNS.ulid);
  }

  /**
   * Constrain a parameter to one of the listed values
   * Laravel: Route::whereIn('sort', ['asc', 'desc'])
   */
  whereIn(parameters: string | string[], values: Array<string | number>): this {
    return this.assignConstraint(parameters, values.map(String).join('|'));
  }

  /**
   * Constrain a parameter to an arbitrary regular expression
   * Laravel: Route::where('name', pattern)
   */
  whereRegex(parameter: string, expression: string): this {
    return this.where(parameter, expression);
  }

  private assignConstraint(parameters: string | string[], expression: string): this {
    const names = Array.isArray(parameters) ? parameters : [parameters];
    const constraints: Record<string, string> = {};

    for (const name of names) {
      constraints[name] = expression;
    }

    return this.where(constraints);
  }

  /**
   * Define the callable that answers a missing model binding on this route
   * Laravel: Route::missing(fn ($request, $model, $ids) => ...)
   */
  missing(callback: MissingHandler): this {
    this.missingCallback = callback;
    return this;
  }

  /**
   * Route missing-model failures at a controller class resolved from the
   * container and dispatched through its `__invoke` method
   * Laravel: Route::missingUsing(MissingController::class)
   */
  missingUsing(controller: new (...args: any[]) => any): this {
    this.missingCallback = controller;
    return this;
  }

  /**
   * Get the missing-binding handler, if any
   * Laravel: Route::getMissing()
   */
  getMissing(): MissingHandler | undefined {
    return this.missingCallback;
  }

  /**
   * Allow soft-deleted models to be resolved by binding on this route
   * Laravel: Route::withTrashed()
   */
  withTrashed(withTrashed: boolean = true): this {
    this.withTrashedBindings = withTrashed;
    return this;
  }

  /**
   * Determine whether binding may resolve soft-deleted models here
   * Laravel: Route::allowsTrashedBindings()
   */
  allowsTrashedBindings(): boolean {
    return this.withTrashedBindings;
  }

  /**
   * Disable scoped model binding inherited from an enclosing group
   * Laravel: Route::withoutScopedBindings()
   */
  withoutScopedBindings(): this {
    this.scopedBindings = false;
    return this;
  }

  /**
   * Determine whether implicit bindings on this route are scoped by their
   * parent binding
   * Laravel: Route::enforcesScopedBindings()
   */
  enforcesScopedBindings(): boolean {
    return this.scopedBindings;
  }
}
