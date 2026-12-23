/**
 * RouteGroup - route group attribute normalization and nested merging
 *
 * Port of Laravel's Illuminate\Routing\RouteGroup::merge. A group frame on
 * the Router's stack always holds *fully merged* attributes: entering a
 * nested group merges the new attributes into the enclosing frame exactly
 * once, in Laravel's order:
 *
 * - `prefix`      outer + inner, '/'-joined (inner never replaces outer)
 * - `name`/`as`   outer + inner, dot-joined (Orchestr trims redundant dots)
 * - `domain`      the innermost definition wins (Laravel unsets the old one)
 * - `controller`  the innermost definition wins (Laravel unsets the old one)
 * - `namespace`   outer + inner, '\'-joined
 * - `middleware`  outer-first concatenation (array_merge_recursive order)
 * - `withoutMiddleware`  outer-first concatenation
 * - `where`       per-parameter merge, inner wins on collisions
 * - `scopeBindings`/`withoutScopedBindings`  the innermost explicit value wins
 */

import type { MiddlewareArgument } from './Pipeline';
import type { ResourceController } from './Route';

/**
 * Attributes accepted by Router.group() and every fluent group helper
 * Laravel: Router::group() attribute array
 */
export interface RouteGroupAttributes {
  /** URI prefix joined onto every route registered in the group */
  prefix?: string;
  /** Middleware (functions, alias names or group names) added in order */
  middleware?: MiddlewareArgument | MiddlewareArgument[];
  /** Middleware names/functions removed from the group's route pipelines */
  withoutMiddleware?: MiddlewareArgument | MiddlewareArgument[];
  /** Dot/backslash-joined prefix for 'Controller@method' string actions */
  namespace?: string;
  /** Name prefix applied to every name given to routes in the group */
  name?: string;
  /** Laravel's attribute key for `name` - accepted as an alias */
  as?: string;
  /** Host constraint every route in the group must satisfy */
  domain?: string;
  /** Apply scoped model binding to every route registered in the group */
  scopeBindings?: boolean;
  /** Disable scoped model binding inherited from an enclosing group */
  withoutScopedBindings?: boolean;
  /** Controller every bare action string ('index') in the group dispatches to */
  controller?: ResourceController;
  /** Parameter constraints applied to group routes that declare them */
  where?: Record<string, string>;
  /** Abilities checked by the 'can' middleware on every group route */
  can?: GroupCanEntry[];
  /** Missing-binding callback every group route answers not-found with */
  missing?: (request: any, model: Function | undefined, ids: Array<string | number>) => any;
}

/** Registrar attribute form of Route::can(): [ability, models?] */
export type GroupCanEntry = [string, (string | string[])?];

/**
 * A fully merged group frame: every attribute collapsed into its effective
 * value so route registration only consults the top of the stack
 */
export interface MergedGroupAttributes {
  prefix: string;
  middleware: MiddlewareArgument[];
  excludedMiddleware: MiddlewareArgument[];
  name: string;
  namespace?: string;
  domain?: string;
  controller?: ResourceController;
  where: Record<string, string>;
  scopeBindings?: boolean;
  can: GroupCanEntry[];
  missing?: RouteGroupAttributes['missing'];
}

function wrap<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) {
    return [];
  }

  return Array.isArray(value) ? [...value] : [value];
}

/**
 * Join accumulated name segments with single dots, tolerating the redundant
 * trailing dots Laravel-style names carry ('admin.' + 'v2' -> 'admin.v2')
 */
function joinName(old: string, added: string | undefined): string {
  if (!added) {
    return old;
  }

  const part = added.replace(/^\.+|\.+$/g, '');

  if (part === '') {
    return old;
  }

  return old === '' ? part : `${old}.${part}`;
}

/**
 * Merge one group definition into the enclosing (already merged) frame
 * Laravel: RouteGroup::merge($new, $old)
 */
export function mergeGroupAttributes(
  attributes: RouteGroupAttributes,
  enclosing: MergedGroupAttributes | null
): MergedGroupAttributes {
  const old: MergedGroupAttributes = enclosing ?? {
    prefix: '',
    middleware: [],
    excludedMiddleware: [],
    name: '',
    namespace: undefined,
    domain: undefined,
    controller: undefined,
    where: {},
    scopeBindings: undefined,
    can: [],
    missing: undefined,
  };

  const name = joinName(old.name, attributes.name ?? attributes.as);

  // Laravel formatPrefix: trim(old, '/') . '/' . trim(new, '/')
  let prefix = old.prefix;

  if (attributes.prefix) {
    const part = attributes.prefix.replace(/^\/+|\/+$/g, '');

    if (part !== '') {
      prefix = prefix === '' ? part : `${prefix}/${part}`;
    }
  }

  // Laravel formatNamespace: prepend the old namespace unless the new one
  // arrives "absolute" (leading backslash)
  let namespace = old.namespace;

  if (attributes.namespace !== undefined) {
    const absolute = attributes.namespace.startsWith('\\');
    const trimmed = attributes.namespace.replace(/^\\+|\\+$/g, '');
    namespace = !absolute && old.namespace ? `${old.namespace}\\${trimmed}` : trimmed;
  }

  const scoped = attributes.withoutScopedBindings
    ? false
    : attributes.scopeBindings !== undefined
      ? attributes.scopeBindings
      : old.scopeBindings;

  return {
    prefix,
    name,
    namespace,
    // Laravel: an inner domain/controller replaces the inherited one entirely
    domain: attributes.domain !== undefined ? attributes.domain : old.domain,
    controller: attributes.controller !== undefined ? attributes.controller : old.controller,
    middleware: [...old.middleware, ...wrap(attributes.middleware)],
    excludedMiddleware: [...old.excludedMiddleware, ...wrap(attributes.withoutMiddleware)],
    where: { ...old.where, ...(attributes.where ?? {}) },
    scopeBindings: scoped,
    can: [...old.can, ...(attributes.can ?? [])],
    missing: attributes.missing !== undefined ? attributes.missing : old.missing,
  };
}
