import { Str } from '@/Support/Str';
import type { MiddlewareArgument } from './Pipeline';
import { HttpMethod } from './Route';

/**
 * The seven conventional resource controller actions
 * Laravel: Illuminate\Routing\ResourceRegistrar::$resourceMethods
 */
export type ResourceActionName = 'index' | 'create' | 'store' | 'show' | 'edit' | 'update' | 'destroy';

/**
 * Options accepted by Route::resource / Route::apiResource / singletons
 * Laravel: ResourceRegistrar register()/singleton() option array
 */
export interface ResourceOptions {
  /** Register only these actions */
  only?: ResourceActionName | ResourceActionName[];
  /** Register every action except these */
  except?: ResourceActionName | ResourceActionName[];
  /**
   * Either a replacement for the resource portion of every name
   * (`'admins'` => `admins.index`) or a map of per-action full route names
   * (`{ index: 'users.feed' }` => `users.feed`)
   */
  names?: string | Partial<Record<ResourceActionName, string>>;
  /**
   * Custom parameter names keyed by the singular segment name
   * (`{ user: 'uuid' }` => `/users/:uuid`)
   */
  parameters?: Record<string, string>;
  /**
   * Serve (and name) the item routes off the child URI only, dropping parent
   * segments - meaningful on nested resources such as `users.posts`
   */
  shallow?: boolean;
  /** Middleware every generated route runs through */
  middleware?: MiddlewareArgument | MiddlewareArgument[];
  /** Middleware removed from every generated route's pipeline */
  withoutMiddleware?: MiddlewareArgument | MiddlewareArgument[];
  /** Parameter constraints applied to the generated routes */
  where?: Record<string, string>;
  /** Name prefix composed in front of every generated route name */
  as?: string;
  /** Register the create/store/destroy routes on a singleton */
  creatable?: boolean;
  /** Register the destroy route on a singleton */
  destroyable?: boolean;
  /**
   * Allow trashed (soft-deleted) model binding on the generated item routes;
   * `true` covers show/edit/update, an array names the actions explicitly
   * Laravel: ResourceRegistrar options['trashed']
   */
  trashed?: boolean | ResourceActionName[];
  /**
   * Callback answering missing-model bindings on the generated item routes;
   * index/create/store never bind a model so it is dropped for them
   * Laravel: ResourceRegistrar options['missing']
   */
  missing?: (request: any, model: Function | undefined, ids: Array<string | number>) => any;
}

/**
 * A single route produced by resource registration
 */
export interface ResourceRouteDefinition {
  methods: HttpMethod[];
  uri: string;
  action: ResourceActionName;
  name: string;
}

interface ResourceActionDefinition {
  action: ResourceActionName;
  methods: HttpMethod[];
  /** Path appended after the route base ('/create', '/edit', '') */
  suffix: string;
  /** Item routes are the shallow candidates; collection routes never are */
  shallowable: boolean;
}

/**
 * The single route-definition table every resource route is generated from,
 * in Laravel's registration order. `apiResource` filters it through the
 * API-only action list rather than a flag of its own.
 * Laravel: ResourceRegistrar::getResourceRoutes()
 */
const RESOURCE_ACTIONS: readonly ResourceActionDefinition[] = [
  { action: 'index', methods: ['GET'], suffix: '', shallowable: false },
  { action: 'create', methods: ['GET'], suffix: '/create', shallowable: false },
  { action: 'store', methods: ['POST'], suffix: '', shallowable: false },
  { action: 'show', methods: ['GET'], suffix: '', shallowable: true },
  { action: 'edit', methods: ['GET'], suffix: '/edit', shallowable: true },
  { action: 'update', methods: ['PUT', 'PATCH'], suffix: '', shallowable: true },
  { action: 'destroy', methods: ['DELETE'], suffix: '', shallowable: true },
];

/**
 * The singleton action table in Laravel's registration order: no index, no id
 * parameter - every URI hangs directly off the resource base. show keeps its
 * parent segments even when shallow (Laravel applies shallow naming to
 * edit/update/destroy only).
 * Laravel: ResourceRegistrar::addSingleton*()
 */
const SINGLETON_ACTIONS: readonly ResourceActionDefinition[] = [
  { action: 'show', methods: ['GET'], suffix: '', shallowable: false },
  { action: 'edit', methods: ['GET'], suffix: '/edit', shallowable: true },
  { action: 'update', methods: ['PUT', 'PATCH'], suffix: '', shallowable: true },
  { action: 'create', methods: ['GET'], suffix: '/create', shallowable: false },
  { action: 'store', methods: ['POST'], suffix: '', shallowable: false },
  { action: 'destroy', methods: ['DELETE'], suffix: '', shallowable: true },
];

/**
 * The default singleton method list, extended by create/store/destroy
 * (`creatable`) or just destroy (`destroyable`).
 * Laravel: ResourceRegistrar::$singletonResourceDefaults
 */
const SINGLETON_DEFAULTS: readonly ResourceActionName[] = ['show', 'edit', 'update'];

/**
 * The only-list Router::apiResource() applies unless the caller overrides it
 * (create/edit are HTML-only)
 */
const API_RESOURCE_ONLY: readonly ResourceActionName[] = ['index', 'show', 'store', 'update', 'destroy'];

/**
 * The only-list Router::apiSingleton() applies unless overridden
 */
const API_SINGLETON_ONLY: readonly ResourceActionName[] = ['store', 'show', 'update', 'destroy'];

function toActionNameList(value: ResourceActionName | ResourceActionName[]): ResourceActionName[] {
  return Array.isArray(value) ? value : [value];
}

/**
 * Validate an only/except option against every action the table knows -
 * Laravel silently intersects, Orchestr rejects typos
 */
function toActionSet(
  value: ResourceActionName | ResourceActionName[] | undefined,
  option: string,
  valid: Set<string>
): Set<ResourceActionName> | null {
  if (value === undefined) {
    return null;
  }

  const list = toActionNameList(value);

  for (const action of list) {
    if (!valid.has(action)) {
      throw new Error(`Invalid resource action [${action}] in [${option}].`);
    }
  }

  return new Set(list);
}

/**
 * Format a resource URI segment into its parameter name: the custom
 * `parameters` override wins (keyed by segment or singular), otherwise the
 * singular of the segment; '-' becomes '_' like Laravel's
 * getResourceWildcard().
 */
function wildcardFor(segment: string, parameters: Record<string, string>): string {
  const singular = Str.singular(segment);
  const fromOptions = parameters[segment] ?? parameters[singular] ?? singular;

  return fromOptions.replace(/-/g, '_');
}

interface ResourceContext {
  /** Parent resource segments of a dotted name ('users' in users.posts) */
  parents: string[];
  /** The last resource segment */
  child: string;
  options: ResourceOptions;
}

/**
 * Compose one generated route's name, Laravel-compatible:
 * - `names` map entries are taken verbatim as the full route name
 * - a `names` string replaces the resource portion of the name
 * - `as` prefixes every generated name
 * - shallow registrations name the shallowable actions off the child only
 * Laravel: ResourceRegistrar::getResourceRouteName()/getShallowName()
 */
function routeNameFor(definition: ResourceActionDefinition, context: ResourceContext): string {
  const { options } = context;
  const custom = typeof options.names === 'string' ? undefined : options.names?.[definition.action];

  if (custom !== undefined) {
    return custom;
  }

  const shallow = definition.shallowable && options.shallow === true && context.parents.length > 0;
  const resource =
    typeof options.names === 'string'
      ? options.names
      : shallow
        ? context.child
        : [...context.parents, context.child].join('.');
  const prefix = options.as ? `${options.as.replace(/\.+$/, '')}.` : '';

  return `${prefix}${resource}.${definition.action}`;
}

interface SelectionFilters {
  /** Actions Laravel would register before only/except (defaults expansion) */
  available: Set<ResourceActionName>;
  /** Actions only/except may name without erroring (the whole table) */
  valid: Set<ResourceActionName>;
  /** The API variant's only-list, ignored when the caller passes `only` */
  apiOnly?: Set<ResourceActionName>;
}

/**
 * Apply the API filter plus the only/except options to one action table and
 * emit the definitions, keeping Laravel's registration order
 */
function selectDefinitions(
  table: readonly ResourceActionDefinition[],
  context: ResourceContext,
  uriFor: (definition: ResourceActionDefinition, shallow: boolean) => string,
  filters: SelectionFilters
): ResourceRouteDefinition[] {
  const only = toActionSet(context.options.only, 'only', filters.valid);
  const except = toActionSet(context.options.except, 'except', filters.valid);
  const apiOnly = context.options.only === undefined ? filters.apiOnly : undefined;

  const definitions: ResourceRouteDefinition[] = [];

  for (const definition of table) {
    if (!filters.available.has(definition.action)) {
      continue;
    }

    if (apiOnly && !apiOnly.has(definition.action)) {
      continue;
    }

    if (only && !only.has(definition.action)) {
      continue;
    }

    if (except && except.has(definition.action)) {
      continue;
    }

    const shallow = definition.shallowable && context.options.shallow === true && context.parents.length > 0;

    definitions.push({
      methods: [...definition.methods],
      uri: uriFor(definition, shallow),
      action: definition.action,
      name: routeNameFor(definition, context),
    });
  }

  return definitions;
}

/**
 * Build the route definitions for a resource without touching the Router -
 * the Router registers each definition through its normal (group-aware)
 * addRoute pipeline.
 */
export function buildResourceRoutes(
  resource: string,
  options: ResourceOptions = {},
  api: boolean = false
): ResourceRouteDefinition[] {
  const segments = splitResource(resource);
  const parents = segments.slice(0, -1);
  const child = segments[segments.length - 1];
  const parameters = options.parameters ?? {};

  const childParameter = wildcardFor(child, parameters);

  // /users/:user/posts
  const collectionBase =
    '/' + [...parents.flatMap((parent) => [parent, `:${wildcardFor(parent, parameters)}`]), child].join('/');

  return selectDefinitions(
    RESOURCE_ACTIONS,
    { parents, child, options },
    (definition, shallow) => {
      // Shallow item routes drop the parent segments: /posts/:post
      const itemBase = shallow ? `/${child}/:${childParameter}` : `${collectionBase}/:${childParameter}`;

      return (definition.shallowable ? itemBase : collectionBase) + definition.suffix;
    },
    {
      available: new Set<ResourceActionName>(RESOURCE_ACTIONS.map((definition) => definition.action)),
      valid: new Set<ResourceActionName>(RESOURCE_ACTIONS.map((definition) => definition.action)),
      apiOnly: api ? new Set(API_RESOURCE_ONLY) : undefined,
    }
  );
}

/**
 * Build the route definitions for a singleton resource: no index action and
 * no id parameter anywhere. `creatable` adds create/store/destroy,
 * `destroyable` adds just destroy - the way Laravel expands
 * ResourceRegistrar::$singletonResourceDefaults before filtering the options.
 */
export function buildSingletonRoutes(
  resource: string,
  options: ResourceOptions = {},
  api: boolean = false
): ResourceRouteDefinition[] {
  const segments = splitResource(resource);
  const parents = segments.slice(0, -1);
  const child = segments[segments.length - 1];
  const parameters = options.parameters ?? {};

  // A singleton never carries its own parameter: /users/:user/avatar
  const collectionUri =
    '/' + [...parents.flatMap((parent) => [parent, `:${wildcardFor(parent, parameters)}`]), child].join('/');

  const defaults: ResourceActionName[] = [...SINGLETON_DEFAULTS];

  if (options.creatable) {
    defaults.push('create', 'store', 'destroy');
  } else if (options.destroyable) {
    defaults.push('destroy');
  }

  return selectDefinitions(
    SINGLETON_ACTIONS,
    { parents, child, options },
    (definition, shallow) =>
      // Laravel re-derives the shallowable singleton URIs from the bare child
      // segment, dropping the parent segments for edit/update/destroy
      (shallow ? `/${child}` : collectionUri) + definition.suffix,
    {
      available: new Set(defaults),
      valid: new Set<ResourceActionName>(SINGLETON_ACTIONS.map((definition) => definition.action)),
      apiOnly: api ? new Set(API_SINGLETON_ONLY) : undefined,
    }
  );
}

/**
 * The trashed-binding actions Laravel enables when `withTrashed()` is called
 * without an explicit list: the registered item routes among
 * show/edit/update.
 * Laravel: ResourceRegistrar::register() options['trashed']
 */
export function defaultTrashedActions(definitions: ResourceRouteDefinition[]): ResourceRouteDefinition[] {
  return definitions.filter((definition) => ['show', 'edit', 'update'].includes(definition.action));
}

function splitResource(resource: string): string[] {
  const segments = resource.split('.');

  if (segments.length === 0 || segments.some((segment) => segment === '')) {
    throw new Error(`Invalid resource name [${resource}].`);
  }

  return segments;
}
