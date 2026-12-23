/**
 * EnsembleBuilder
 *
 * Extends the query builder to work with Ensemble models
 */

import type { OrderByClause, OrderDirection } from '@/Database/Contracts/QueryBuilderInterface';
import type { QueryGrammar, UpsertEntry } from '@/Database/Query/Grammars';
import type { PaginationOptions } from '@/Pagination/AbstractPaginator';
import type { CursorDirection } from '@/Pagination/Cursor';
import type { LengthAwareOptions } from '@/Pagination/LengthAwarePaginator';
import { DatabaseAdapter } from '@/Database/Contracts/DatabaseAdapter';
import { Builder as QueryBuilder, upsertEntries } from '@/Database/Query/Builder';
import { Cursor, InvalidCursorException } from '@/Pagination/Cursor';
import { CursorPaginator } from '@/Pagination/CursorPaginator';
import { LengthAwarePaginator } from '@/Pagination/LengthAwarePaginator';
import { Paginator } from '@/Pagination/Paginator';
import { LazyCollection } from '@/Support/LazyCollection';
import { Str } from '@/Support/Str';
import type { CastDefinition } from './Casts';
import { aggregateFunction, createAggregateLoads, type AggregateLoad, type AggregateRelations } from './Aggregates';
import { Ensemble } from './Ensemble';
import { EnsembleCollection } from './EnsembleCollection';
import { GlobalScopeRegistry } from './GlobalScopeRegistry';
import { Relation } from './Relations';
import { BelongsTo } from './Relations/BelongsTo';
import { BelongsToMany } from './Relations/BelongsToMany';
import { SoftDeletingScope } from './SoftDeletingScope';

/**
 * How a query treats trashed rows: exclude them (default), include them, or
 * return only them
 */
type TrashedState = 'without' | 'with' | 'only';

/**
 * The rows a belongs-to condition compares the foreign key with: one model, a
 * list of them, or a loaded collection of them.
 */
type RelatedModels = Ensemble | Ensemble[] | EnsembleCollection<any>;

export class EnsembleBuilder<T extends Ensemble> extends QueryBuilder<T> {
  /**
   * The model being queried
   */
  protected model: T;

  /**
   * The relationships that should be eager loaded
   */
  protected eagerLoad: Record<string, (query: any) => void> = {};

  /**
   * Identifiers of global scopes excluded from this query
   */
  protected removedGlobalScopes: Set<string> = new Set();

  /**
   * Whether this builder's global scopes have already been applied. Scopes
   * are added once per query no matter how many entry points run.
   */
  protected scopesApplied: boolean = false;

  /**
   * How this query treats trashed rows, read by the `SoftDeletingScope` when
   * it is applied
   */
  protected trashedState: TrashedState = 'without';

  /**
   * Whether eager-loaded relations include trashed rows as well
   */
  protected eagerLoadTrashed: boolean = false;

  /**
   * Aggregate columns eager loaded onto the models of this query
   */
  protected aggregateLoads: AggregateLoad[] = [];

  /**
   * Attributes merged into every model this builder creates
   * Laravel: Eloquent\Builder::$pendingAttributes
   */
  protected pendingAttributes: Record<string, any> = {};

  /**
   * Casts applied to hydrated models at query time by `withCasts()`
   * Laravel: Eloquent\Builder::withCasts()
   */
  protected queryCasts: Record<string, CastDefinition> = {};

  constructor(adapter: DatabaseAdapter, grammar: QueryGrammar, model: T) {
    super(adapter, grammar);
    this.model = model;
    this.from(model.getTable());

    // Soft-deleting models get their scope through the global-scope pipeline,
    // so queries, relations and aggregates all share the one implementation.
    SoftDeletingScope.registerFor(model);

    // Return a proxy so model local scopes (`scopePublished`) are callable
    // directly as builder methods without per-model boilerplate.
    return EnsembleBuilder.withLocalScopeProxy(this);
  }

  /**
   * Wrap a builder so unknown method calls resolve to local scopes on the
   * model (`published` -> `scopePublished`), mirroring Eloquent's `__call`.
   * Everything that exists on the builder itself passes through untouched,
   * and scope calls always hand back a chainable builder.
   */
  private static withLocalScopeProxy<T extends Ensemble>(builder: EnsembleBuilder<T>): EnsembleBuilder<T> {
    return new Proxy(builder, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);

        if (value !== undefined || typeof prop !== 'string' || prop.startsWith('_')) {
          return value;
        }

        const scopeMethod = (target.model as any)?.[`scope${Str.studly(prop)}`];

        if (typeof scopeMethod !== 'function') {
          return value;
        }

        return (...args: any[]): EnsembleBuilder<T> => {
          const result = scopeMethod.call(target.model, receiver, ...args);
          return result === undefined ? receiver : result;
        };
      },
    });
  }

  /**
   * Apply the model's global scopes to the query. Idempotent: a builder that
   * has already been scoped never collects the same where clauses twice, even
   * when several entry points (get, count, eager loads) run on it.
   */
  applyScopes(): this {
    if (this.scopesApplied) {
      return this;
    }

    for (const [identifier, scope] of GlobalScopeRegistry.forModel(this.model.constructor)) {
      if (this.removedGlobalScopes.has(identifier)) {
        continue;
      }

      if (typeof scope === 'function') {
        scope(this, this.model);
      } else {
        scope.apply(this, this.model);
      }
    }

    this.scopesApplied = true;
    return this;
  }

  /**
   * Exclude a global scope from this query. Accepts the scope identifier or
   * the scope class.
   */
  withoutGlobalScope(name: string | Function): this {
    this.removedGlobalScopes.add(typeof name === 'function' ? name.name : name);
    return this;
  }

  /**
   * Exclude several global scopes, or every global scope when none are named
   */
  withoutGlobalScopes(names?: (string | Function)[]): this {
    if (names === undefined) {
      for (const identifier of GlobalScopeRegistry.forModel(this.model.constructor).keys()) {
        this.removedGlobalScopes.add(identifier);
      }
      return this;
    }

    for (const name of names) {
      this.withoutGlobalScope(name);
    }

    return this;
  }

  /**
   * Include trashed rows in the query
   *
   * The `SoftDeletingScope` reads this flag when the query is executed, so
   * the default `deleted_at IS NULL` constraint is never added.
   */
  withTrashed(withTrashed: boolean = true): this {
    this.trashedState = withTrashed ? 'with' : 'without';
    return this;
  }

  /**
   * Return only the trashed rows of a soft-deleting model
   */
  onlyTrashed(): this {
    this.trashedState = 'only';
    return this;
  }

  /**
   * Exclude trashed rows, the default for soft-deleting models
   */
  withoutTrashed(): this {
    this.trashedState = 'without';
    return this;
  }

  /**
   * Determine whether the query includes trashed rows
   */
  isWithTrashed(): boolean {
    return this.trashedState === 'with';
  }

  /**
   * Determine whether the query returns only trashed rows
   */
  isOnlyTrashed(): boolean {
    return this.trashedState === 'only';
  }

  /**
   * Let eager-loaded relations include trashed rows as well
   *
   * The trashed state of the query itself is untouched: this opts the
   * relationship queries (including nested ones) into `withTrashed()`, which
   * is how `User::withTrashedRelations()->with('posts')->get()` sees posts
   * that were soft deleted.
   */
  withTrashedRelations(): this {
    this.eagerLoadTrashed = true;
    return this;
  }

  /**
   * Find a model by its primary key, or a list of models by their keys
   * (the base builder only ever addresses one row, so the widened return type
   * is declared loosely and the array shape is documented per call).
   * Laravel: Eloquent\Builder::find()
   */
  async find(id: any, columns: string[] = ['*']): Promise<any> {
    if (Array.isArray(id)) {
      return this.findMany(id, columns);
    }

    return this.where(this.model.getKeyName(), '=', id).first(columns);
  }

  /**
   * Find multiple models by their primary keys
   *
   * No keys means nothing to look for: the empty set comes back without a
   * query, the way `whereIn` of nothing would match nothing anyway.
   * Laravel: Eloquent\Builder::findMany()
   */
  async findMany(ids: any[], columns: string[] = ['*']): Promise<T[]> {
    if (ids.length === 0) {
      return [];
    }

    return this.clone().whereIn(this.model.getKeyName(), ids).get(columns);
  }

  /**
   * Find a model by its primary key or throw
   *
   * With a list of keys every one must come back: a missing key is named in the
   * exception, the way Laravel reports the difference between what was asked
   * for and what was found.
   * Laravel: Eloquent\Builder::findOrFail()
   */
  async findOrFail(id: any, columns: string[] = ['*']): Promise<T | T[]> {
    const result = await this.find(id, columns);

    if (Array.isArray(id)) {
      const found = new Set((result as T[]).map((model) => model.getKey()));
      const missing = [...new Set(id)].filter((key) => !found.has(key));

      if (missing.length > 0) {
        throw this.notFound(missing);
      }

      return result as T[];
    }

    if (result === null) {
      throw this.notFound([id]);
    }

    return result;
  }

  /**
   * Find a model by its primary key or run a callback
   *
   * The callback's result stands in for the missing row; the columns argument
   * may be omitted and the callback moved up, exactly as `findOr` reads in
   * Laravel.
   * Laravel: Eloquent\Builder::findOr()
   */
  async findOr<R = any>(
    id: any,
    columns?: string[] | (() => R | Promise<R>),
    callback?: () => R | Promise<R>
  ): Promise<T | T[] | R> {
    let names: string[] = ['*'];
    let fallback = callback;

    if (typeof columns === 'function') {
      fallback = columns;
      names = ['*'];
    } else if (Array.isArray(columns)) {
      names = columns;
    }

    const model = await this.find(id, names);

    return model !== null ? model : ((await fallback?.()) as R);
  }

  /**
   * The exception for rows that were searched for and never found
   * Laravel: ModelNotFoundException
   */
  protected notFound(ids: any[]): Error {
    const name = (this.model.constructor as { name: string }).name;
    const suffix = ids.map((id) => String(id)).join(', ');

    return new Error(`No query results for model [${name}]${suffix ? ` ${suffix}` : ''}`);
  }

  /**
   * Get the single record matching the query
   *
   * Two rows are read: none is a missing record, the second is an ambiguous
   * one. Either way the caller never gets a model that quietly discards the
   * fact that the query did not describe exactly one row.
   * Laravel: Eloquent\Builder::sole()
   */
  async sole(columns: string[] = ['*']): Promise<T> {
    const results = await this.clone()
      .select(...columns)
      .limit(2)
      .get();

    const model = this.model.constructor as { name: string };

    if (results.length === 0) {
      throw this.notFound([]);
    }

    if (results.length > 1) {
      throw new Error(`The query for model [${model.name}] returned more than one result`);
    }

    return results[0];
  }

  /**
   * First record matching one column, or none
   */
  async firstWhere(column: string, operator?: any, value?: any, columns: string[] = ['*']): Promise<T | null> {
    const query = value === undefined ? this.where(column, operator) : this.where(column, operator, value);

    return query.select(...columns).first();
  }

  /**
   * Delete the rows with the given model keys, trashed rows included
   *
   * Every key is loaded and deleted through its own model, so a soft-deleting
   * model stamps its rows and every delete fires the lifecycle events a plain
   * bulk `DELETE` would skip. Returns the number of models deleted.
   * Laravel: Eloquent\Builder::destroy()
   */
  async destroy(keys: any[]): Promise<number> {
    const query = this.clone().withTrashed().whereIn(this.model.getKeyName(), keys);

    let deleted = 0;

    for (const model of await query.get()) {
      if (await model.delete()) {
        deleted++;
      }
    }

    return deleted;
  }

  /**
   * Execute the query and get all results
   *
   * A caller-supplied column list only counts when the query has not already
   * selected explicitly - the same precedence Eloquent gives an earlier
   * `select()` over the argument.
   * Laravel: Eloquent\Builder::get()
   */
  async get(columns: string[] = ['*']): Promise<T[]> {
    this.applyScopes();
    this.applyColumns(columns);

    const models = await this.getModels();

    if (models.length > 0) {
      await this.eagerLoadRelations(models);
    }

    if (this.aggregateLoads.length > 0) {
      await this.loadAggregates(models, this.aggregateLoads);
    }

    return models;
  }

  /**
   * Get the hydrated models without eager loading
   * Laravel: Eloquent\Builder::getModels()
   */
  async getModels(columns: string[] = ['*']): Promise<T[]> {
    this.applyScopes();
    this.applyColumns(columns);

    const rows = await super.get();

    return this.hydrate(rows);
  }

  /**
   * Honor an explicit `select()` over the caller's column list
   */
  protected applyColumns(columns: string[]): void {
    const defaultStar = columns.length === 1 && columns[0] === '*';

    if (defaultStar) {
      return;
    }

    const alreadySelected = this._columns.length !== 1 || this._columns[0] !== '*';

    if (!alreadySelected) {
      this.select(...columns);
    }
  }

  /**
   * Get the first record
   */
  async first(columns: string[] = ['*']): Promise<T | null> {
    const results = await this.limit(1).get(columns);
    return results[0] || null;
  }

  /**
   * Get the first record or throw
   * Laravel: Eloquent\Builder::firstOrFail()
   */
  async firstOrFail(columns: string[] = ['*']): Promise<T> {
    const model = await this.first(columns);

    if (model === null) {
      throw this.notFound([]);
    }

    return model;
  }

  /**
   * Get the first record or run a callback
   *
   * The callback may arrive in the columns slot, which is how Laravel spells
   * `firstOr(fn)` when the column list does not matter.
   * Laravel: Eloquent\Builder::firstOr()
   */
  async firstOr<R = any>(columns?: string[] | (() => R | Promise<R>), callback?: () => R | Promise<R>): Promise<T | R> {
    let names: string[] = ['*'];
    let fallback = callback;

    if (typeof columns === 'function') {
      fallback = columns;
    } else if (Array.isArray(columns)) {
      names = columns;
    }

    const model = await this.first(names);

    return model !== null ? model : ((await fallback?.()) as R);
  }

  /**
   * Read one column off the first matching row
   *
   * The plain builder would pluck the value out of the result row; here the
   * row is already a model, so the value is read through `getAttribute()` and
   * the column's casts and accessors apply the way they do everywhere else.
   * A qualified column is read by its attribute name, which is what the
   * hydrated row carries it under.
   * Laravel: Eloquent\Builder::value()
   */
  async value(column: string): Promise<any> {
    const model = await this.first([column]);

    return model ? model.getAttribute(EnsembleBuilder.attributeOf(column)) : null;
  }

  /**
   * Read one column off the first matching row or throw
   * Laravel: Eloquent\Builder::valueOrFail()
   */
  async valueOrFail(column: string): Promise<any> {
    const model = await this.firstOrFail([column]);

    return model.getAttribute(EnsembleBuilder.attributeOf(column));
  }

  /**
   * Read one column off the sole matching row
   *
   * No row is a missing record and a second row is an ambiguous one; either
   * way the value is refused rather than guessed at.
   * Laravel: Eloquent\Builder::soleValue()
   */
  async soleValue(column: string): Promise<any> {
    const model = await this.sole([column]);

    return model.getAttribute(EnsembleBuilder.attributeOf(column));
  }

  /**
   * The attribute name a (possibly qualified) column is read under
   */
  protected static attributeOf(column: string): string {
    const dot = column.lastIndexOf('.');

    return dot === -1 ? column : column.slice(dot + 1);
  }

  /**
   * Read one column off every matching row, optionally keyed by another
   *
   * The statement runs against the base query: plucked values are read through
   * the model's attribute path - casts and accessors included - but the rows
   * are never turned into models, so no retrieved events fire and no eager
   * loads run for a list of values.
   * Laravel: Eloquent\Builder::pluck()
   */
  async pluck(column: string, key?: string): Promise<any> {
    const query = this.toBase();
    query.select(...(key === undefined ? [column] : [column, key]));

    const rows = await query.get();
    const attribute = EnsembleBuilder.attributeOf(column);
    const keyAttribute = key === undefined ? undefined : EnsembleBuilder.attributeOf(key);

    const read = (row: any): any =>
      this.model.newInstance({ [attribute]: row[attribute] }, true).getAttribute(attribute);

    if (keyAttribute === undefined) {
      return rows.map(read);
    }

    const keyed: Record<string, any> = {};

    for (const row of rows) {
      keyed[String(row[keyAttribute])] = read(row);
    }

    return keyed;
  }

  /**
   * Create a collection of models from plain arrays
   */
  protected hydrate(items: any[]): T[] {
    return items.map((item) => this.newModelInstance(item, true));
  }

  /**
   * Create a new instance of the model
   */
  protected newModelInstance(attributes: Record<string, any> = {}, exists: boolean = false): T {
    const ModelClass = this.model.constructor as new (attributes: Record<string, any>, fromDatabase: boolean) => T;
    // Pass true for fromDatabase to bypass fillable/guarded checks when hydrating from DB
    const instance = new ModelClass({ ...this.pendingAttributes, ...attributes }, exists);
    (instance as any).exists = exists;
    (instance as any).syncOriginal();

    // Query-time casts join the class's own for every row this builder
    // produces, which is what makes `withCasts` visible on read.
    if (Object.keys(this.queryCasts).length > 0) {
      (instance as any).runtimeCasts = { ...this.queryCasts, ...(instance as any).runtimeCasts };
    }

    // Fire retrieved event if this is from database
    if (exists) {
      // Fire asynchronously but don't wait for it
      (instance as any).fireModelEvent?.('retrieved').catch(() => {
        // Silently ignore errors from event firing during hydration
      });
    }

    return instance;
  }

  /**
   * Add a select statement to the query
   */
  addSelect(...columns: string[]): this {
    if (this._columns.length === 1 && this._columns[0] === '*') {
      this._columns = [];
    }
    this._columns.push(...columns);
    return this;
  }

  /**
   * Add a raw select statement, replacing the default star the way
   * `addSelect()` does.
   *
   * Aggregate sub-selects project a single expression, so the implicit `*` has
   * to go the same way it does for a list of columns.
   */
  addSelectRaw(sql: string, bindings: any[] = []): this {
    if (this._columns.length === 1 && this._columns[0] === '*') {
      this._columns = [];
    }

    return this.selectRaw(sql, bindings);
  }

  /**
   * Set the relationships that should be eager loaded
   *
   * Accepts every shape Eloquent does: one name, a list of names, dotted
   * paths, a map of name to constraint callback, and nested lists - each
   * spelling ends up in the same flat `name` => constraint map the loader
   * walks, with constraints for a repeated name combined rather than replaced.
   * Laravel: Eloquent\Builder::with()
   */
  with(relations: string | string[] | Record<string, any>, callback?: (query: any) => void): this {
    const parsed =
      typeof relations === 'string' && callback !== undefined
        ? this.parseWithRelations({ [relations]: callback })
        : this.parseWithRelations(relations);

    for (const [name, constraints] of Object.entries(parsed)) {
      const existing = this.eagerLoad[name];

      this.eagerLoad[name] = existing ? this.combineConstraints([existing, constraints]) : constraints;
    }

    return this;
  }

  /**
   * Set the relationships that should be eager loaded, dropping every other
   * eager load already on the query
   *
   * Only the relation map changes: the base query, its wheres and its columns
   * stay exactly as they were.
   * Laravel: Eloquent\Builder::withOnly()
   */
  withOnly(relations: string | string[] | Record<string, any>): this {
    this.eagerLoad = {};

    return this.with(relations);
  }

  /**
   * Prevent the given relations from being eager loaded
   *
   * A constraint on the removed name is dropped with it; anything else about
   * the query - nested paths under a different top level included - is left
   * alone.
   * Laravel: Eloquent\Builder::without()
   */
  without(relations: string | string[]): this {
    for (const relation of typeof relations === 'string' ? [relations] : relations) {
      delete this.eagerLoad[relation];
    }

    return this;
  }

  /**
   * Flush every eager load from the query
   * Laravel: Eloquent\Builder::withoutEagerLoads()
   */
  withoutEagerLoads(): this {
    return this.setEagerLoads({});
  }

  /**
   * Get the relationships being eagerly loaded
   * Laravel: Eloquent\Builder::getEagerLoads()
   */
  getEagerLoads(): Record<string, (query: any) => void> {
    return { ...this.eagerLoad };
  }

  /**
   * Set the relationships being eagerly loaded
   * Laravel: Eloquent\Builder::setEagerLoads()
   */
  setEagerLoads(eagerLoad: Record<string, (query: any) => void>): this {
    this.eagerLoad = { ...eagerLoad };

    return this;
  }

  /**
   * Specify attributes that should be added to any models this builder creates
   *
   * The pairs land on the hydrated models before anything reads them; by
   * default they also constrain the query, which is what lets a builder hand
   * out rows and defaults from one call.
   * Laravel: Eloquent\Builder::withAttributes()
   */
  withAttributes(attributes: Record<string, any> | string, value?: any, asConditions: boolean = true): this {
    const pairs = typeof attributes === 'string' ? { [attributes]: value } : attributes;

    if (asConditions) {
      for (const [column, columnValue] of Object.entries(pairs)) {
        this.where(this.model.qualifyColumn(column), columnValue);
      }
    }

    this.pendingAttributes = { ...this.pendingAttributes, ...pairs };

    return this;
  }

  /**
   * Apply query-time casts to the hydrated models
   *
   * The casts join the ones the model class declares for every row this query
   * produces; other queries for the same table are untouched.
   * Laravel: Eloquent\Builder::withCasts()
   */
  withCasts(casts: Record<string, CastDefinition>): this {
    this.queryCasts = { ...this.queryCasts, ...casts };

    return this;
  }

  /**
   * Parse the with-style relation spellings into one flat eager-load map
   *
   * `['posts', 'posts.comments']`, `{ 'posts.comments': fn }` and
   * `{ posts: ['comments' => fn] }` all arrive here and all leave as
   * `name` => constraint pairs with every ancestor path present, so the
   * loader has exactly one shape to handle.
   * Laravel: Eloquent\Builder::parseWithRelations()
   */
  protected parseWithRelations(
    relations: string | string[] | Record<string, any> | Array<string | Record<string, any>>,
    prefix: string = ''
  ): Record<string, (query: any) => void> {
    const results: Record<string, (query: any) => void> = {};

    const items = this.withEntries(relations);

    for (const [key, value] of items) {
      const { name, constraint } = this.parseNameAndSelect(key);

      if (name === '') {
        throw new Error('Eager loading expects a relation name.');
      }

      const path = prefix ? `${prefix}.${name}` : name;

      this.addNestedWiths(path, results);
      results[path] = this.combineConstraints([results[path], constraint]);

      if (typeof value === 'function') {
        results[path] = this.combineConstraints([results[path], value]);
      } else if (value !== undefined && value !== null) {
        if (typeof value !== 'object') {
          throw new Error(
            `Cannot eager load [${path}]: the constraint must be a callback or a nested list of relations.`
          );
        }

        for (const [nested, constraints] of Object.entries(this.parseWithRelations(value, path))) {
          results[nested] = results[nested] ? this.combineConstraints([results[nested], constraints]) : constraints;
        }
      }
    }

    return results;
  }

  /**
   * Reduce the accepted input shapes to `[name, constraint]` pairs
   */
  protected withEntries(
    relations: string | string[] | Record<string, any> | Array<string | Record<string, any>>
  ): Array<[string, any]> {
    if (typeof relations === 'string') {
      return [[relations, undefined]];
    }

    if (Array.isArray(relations)) {
      const entries: Array<[string, any]> = [];

      for (const item of relations) {
        if (typeof item === 'string') {
          entries.push([item, undefined]);
        } else {
          entries.push(...Object.entries(item));
        }
      }

      return entries;
    }

    return Object.entries(relations);
  }

  /**
   * Split a `name:column,column` selection out of a relation name
   *
   * The selected columns constrain the relation's own query, qualified when the
   * relation joins through a pivot table and a bare name would be ambiguous.
   * Laravel: Eloquent\Builder::createSelectWithConstraint()
   */
  protected parseNameAndSelect(key: string): { name: string; constraint?: (query: any) => void } {
    const colon = key.indexOf(':');

    if (colon === -1) {
      return { name: key.trim(), constraint: undefined };
    }

    const name = key.slice(0, colon).trim();
    const columns = key
      .slice(colon + 1)
      .split(',')
      .map((column) => column.trim())
      .filter((column) => column !== '');

    return {
      name,
      constraint: (query: any) => {
        const throughPivot = query instanceof BelongsToMany;
        const selected = columns.map((column) =>
          column === '*' || column.includes('.')
            ? column
            : throughPivot
              ? (query as BelongsToMany<any, any>).getRelated().qualifyColumn(column)
              : column
        );

        query.getQuery().select(...selected);
      },
    };
  }

  /**
   * Make every ancestor of a dotted path an eager-load entry of its own
   *
   * Loading `posts.comments` means loading `posts` first; registering the
   * ancestor with an empty constraint is what puts it in the loader's way.
   * Laravel: Eloquent\Builder::addNestedWiths()
   */
  protected addNestedWiths(name: string, results: Record<string, (query: any) => void>): void {
    const progress: string[] = [];

    for (const segment of name.split('.')) {
      progress.push(segment);

      const path = progress.join('.');

      if (!(path in results)) {
        results[path] = () => {};
      }
    }
  }

  /**
   * Fold several constraints into the one closure the loader calls
   * Laravel: Eloquent\Builder::combineConstraints()
   */
  protected combineConstraints(constraints: Array<((query: any) => void) | undefined>): (query: any) => void {
    const calls = constraints.filter(
      (constraint): constraint is (query: any) => void => typeof constraint === 'function'
    );

    return (query: any) => {
      for (const constraint of calls) {
        constraint(query);
      }
    };
  }

  /**
   * Eagerly load the relationships onto a set of models
   *
   * One pass per top-level relation: a dotted path never runs its parent
   * twice, because the nested segments travel with the parent's own query as
   * eager loads of their own. That is the whole anti-N+1 contract in one place.
   * Laravel: Eloquent\Builder::eagerLoadRelations()
   */
  async eagerLoadRelations(models: Ensemble[]): Promise<void> {
    if (models.length === 0) {
      return;
    }

    const loaded = new Set<string>();

    for (const name of Object.keys(this.eagerLoad)) {
      const top = name.split('.')[0];

      if (loaded.has(top)) {
        continue;
      }

      loaded.add(top);

      await this.eagerLoadRelation(models, top, this.eagerLoad[top] ?? (() => {}));
    }
  }

  /**
   * Eagerly load one relationship, and everything nested under it, onto models
   * Laravel: Eloquent\Builder::eagerLoadRelation()
   */
  protected async eagerLoadRelation(
    models: Ensemble[],
    name: string,
    constraints: (query: any) => void
  ): Promise<void> {
    // Get the relation instance from the first model
    const relation = this.getRelation(models[0], name);

    // Trashed-aware eager loads lift the soft-delete exclusion on the
    // relation query before its constraints are added - and hand the request
    // to the relation's own eager loads, which is how the flag survives every
    // level of a nested path.
    if (this.eagerLoadTrashed) {
      relation.getQuery().withTrashed();
      relation.getQuery().withTrashedRelations();
    }

    // Nested paths ride along on the relation's query: the related models are
    // hydrated by this query, and their sub-relations by the same machinery
    // one level down, without this pass ever revisiting them.
    const nested = this.relationsNestedUnder(name);

    if (Object.keys(nested).length > 0) {
      relation.getQuery().with(nested);
    }

    // Set the eager constraints
    relation.addEagerConstraints(models);

    // Apply any additional constraints
    constraints(relation);

    // Initialize the relation on all models
    relation.initRelation(models, name);

    // Get the eager results
    const results = await relation.getEager();

    // Match the results back to their parent models
    relation.match(models, new EnsembleCollection(results), name);
  }

  /**
   * The eager loads registered deeper under one top-level relation, with the
   * relation's own segment removed from each name
   * Laravel: Eloquent\Builder::relationsNestedUnder()
   */
  protected relationsNestedUnder(relation: string): Record<string, (query: any) => void> {
    const nested: Record<string, (query: any) => void> = {};
    const prefix = `${relation}.`;

    for (const [name, constraints] of Object.entries(this.eagerLoad)) {
      if (name.startsWith(prefix)) {
        nested[name.slice(prefix.length)] = constraints;
      }
    }

    return nested;
  }

  /**
   * Get the relation instance for the given relation name
   */
  protected getRelation(model: Ensemble, name: string): Relation<any, any> {
    const relationMethod = (model as any)[name];

    if (typeof relationMethod !== 'function') {
      throw new Error(`Call to undefined relationship [${name}] on model [${model.constructor.name}]`);
    }

    // Built with the relationship's own constraints switched off: sub-selects
    // and eager loads supply the keys they need, never the parent's where clause.
    return Relation.noConstraints(() => {
      const relation = relationMethod.call(model);

      if (!(relation instanceof Relation)) {
        throw new Error(`Relationship method [${name}] must return a Relation instance`);
      }

      return relation;
    });
  }

  // -------------------------------------------------------------------------
  // Relationship existence queries
  // -------------------------------------------------------------------------

  /**
   * Add a relationship count or exists condition to the query
   *
   * `has('comments')` keeps the rows the relation has at least one row for;
   * `has('comments', '>=', 2)` compares a counted sub-select instead, and
   * `has('comments', 2)` is the same query written the shorter way.
   */
  has(
    relation: string,
    operator: string | number = '>=',
    count: number = 1,
    boolean: 'and' | 'or' = 'and',
    callback?: (query: any) => void
  ): this {
    return this.addHasWhere(relation, operator, count, boolean, callback);
  }

  /**
   * Add a relationship existence condition joined with `or`
   */
  orHas(relation: string, operator: string | number = '>=', count: number = 1): this {
    return this.addHasWhere(relation, operator, count, 'or');
  }

  /**
   * Add a relationship condition that the relation has no rows
   */
  doesntHave(relation: string, boolean: 'and' | 'or' = 'and', callback?: (query: any) => void): this {
    return this.addHasWhere(relation, '<', 1, boolean, callback);
  }

  /**
   * Add a "does not have" relationship condition joined with `or`
   */
  orDoesntHave(relation: string, callback?: (query: any) => void): this {
    return this.doesntHave(relation, 'or', callback);
  }

  /**
   * Add a relationship condition with constraints on the related query
   */
  whereHas(
    relation: string,
    callback?: (query: any) => void,
    operator: string | number = '>=',
    count: number = 1
  ): this {
    return this.addHasWhere(relation, operator, count, 'and', callback);
  }

  /**
   * Add a constrained relationship condition joined with `or`
   */
  orWhereHas(
    relation: string,
    callback?: (query: any) => void,
    operator: string | number = '>=',
    count: number = 1
  ): this {
    return this.addHasWhere(relation, operator, count, 'or', callback);
  }

  /**
   * Add a "does not have" relationship condition with constraints on the
   * related query
   */
  whereDoesntHave(relation: string, callback?: (query: any) => void): this {
    return this.doesntHave(relation, 'and', callback);
  }

  /**
   * Add a constrained "does not have" condition joined with `or`
   */
  orWhereDoesntHave(relation: string, callback?: (query: any) => void): this {
    return this.doesntHave(relation, 'or', callback);
  }

  /**
   * Add a relationship condition that constrains the related query by a column
   *
   * `whereRelation('comments', 'approved', '=', true)` reads the same as the
   * `whereHas` it delegates to, which is the point: a basic constraint should
   * not cost the caller a closure.
   */
  whereRelation(relation: string, column: string, operator?: any, value?: any): this {
    return this.addHasWhere(relation, '>=', 1, 'and', (query) => this.constrainColumn(query, column, operator, value));
  }

  /**
   * Add a column constraint on a related query joined with `or`
   */
  orWhereRelation(relation: string, column: string, operator?: any, value?: any): this {
    return this.addHasWhere(relation, '>=', 1, 'or', (query) => this.constrainColumn(query, column, operator, value));
  }

  /**
   * Add a condition on an inverse relationship by the related model itself
   *
   * The parent's foreign key is compared with the owner keys of the models
   * handed in, so `whereBelongsTo($user)` needs no query of its own.
   */
  whereBelongsTo(related: RelatedModels, relationshipName?: string, boolean: 'and' | 'or' = 'and'): this {
    const models =
      related instanceof Ensemble ? [related] : related instanceof EnsembleCollection ? related.all() : related;

    if (models.length === 0) {
      throw new Error('The models given to whereBelongsTo may not be empty.');
    }

    const name = relationshipName ?? Str.camel(models[0].constructor.name);
    const relation = this.getRelation(this.model, name);

    if (!(relation instanceof BelongsTo)) {
      throw new Error(
        `Relationship [${name}] on model [${this.model.constructor.name}] is not a belongs-to relationship.`
      );
    }

    const keys = models
      .map((model) => model.getAttribute(relation.getOwnerKeyName()))
      .filter((key) => key !== null && key !== undefined);

    if (keys.length === 0) {
      throw new Error('The models given to whereBelongsTo carry no owner key to compare against.');
    }

    return this.whereIn(relation.getQualifiedParentForeignKey(), keys, boolean);
  }

  /**
   * Add an inverse-relationship condition joined with `or`
   */
  orWhereBelongsTo(related: RelatedModels, relationshipName?: string): this {
    return this.whereBelongsTo(related, relationshipName, 'or');
  }

  /**
   * Build the existence or counted sub-select a `has` style call runs
   *
   * Nested paths are split at the first segment and the rest is pushed into the
   * sub-select as its own constraint, which is how `posts.comments` keeps
   * correlating row by row all the way down.
   */
  protected addHasWhere(
    relation: string,
    operator: string | number,
    count: number,
    boolean: 'and' | 'or',
    callback?: (query: any) => void
  ): this {
    let normalizedOperator = operator;

    if (typeof normalizedOperator === 'number') {
      count = normalizedOperator;
      normalizedOperator = '>=';
    }

    if (relation.includes('.')) {
      return this.addNestedHasWhere(relation, normalizedOperator as string, count, boolean, callback);
    }

    const query = this.existenceQuery(relation, callback);

    if (this.canUseExistsForExistenceCheck(normalizedOperator as string, count)) {
      return this.whereExists(query, boolean, normalizedOperator === '<');
    }

    return this.whereSub(
      query.addSelectRaw(this.grammar.compileAggregate('count', '*')),
      normalizedOperator as string,
      count,
      boolean
    );
  }

  /**
   * Nest one existence check inside the next, so a dotted relation path
   * constrains every step of it.
   */
  protected addNestedHasWhere(
    relation: string,
    operator: string,
    count: number,
    boolean: 'and' | 'or',
    callback?: (query: any) => void
  ): this {
    const [first, ...rest] = relation.split('.');

    // `doesntHave` on a path asks for no rows at the deepest level, so the
    // outer steps are checked with a plain existence test and the caller's
    // operator belongs to the last segment only.
    const doesntHave = operator === '<' && count === 1;
    const deepest = { operator: doesntHave ? '>=' : operator, count: doesntHave ? 1 : count };

    // Each remaining segment becomes an existence check inside the previous
    // one's sub-select, which is what keeps the whole path correlated row by
    // row instead of matching any row of the last table.
    const constrain = (query: EnsembleBuilder<any>, segments: string[]): void => {
      const [segment, ...next] = segments;

      if (next.length > 0) {
        query.has(segment, '>=', 1, 'and', (child: EnsembleBuilder<any>) => constrain(child, next));
        return;
      }

      query.has(segment, deepest.operator, deepest.count, 'and', callback);
    };

    return this.has(first, doesntHave ? '<' : '>=', 1, boolean, (query) => constrain(query, rest));
  }

  /**
   * The sub-select of the rows related to this query's rows
   */
  protected existenceQuery(relation: string, callback?: (query: any) => void): EnsembleBuilder<any> {
    const instance = this.getRelation(this.model, relation);
    const query = instance.getRelated().newQuery();

    // Trashed-aware queries lift the soft-delete exclusion on the relation too
    if (this.eagerLoadTrashed) {
      query.withTrashed();
    }

    instance.getRelationExistenceQuery(query);

    if (callback) {
      callback(query);
    }

    // Scopes are applied here rather than at execution: the compiled text is
    // embedded in this query as it stands.
    query.applyScopes();

    return query;
  }

  /**
   * Whether the condition can be answered by `exists` instead of a count
   */
  protected canUseExistsForExistenceCheck(operator: string, count: number): boolean {
    return (operator === '>=' || operator === '<') && count === 1;
  }

  /**
   * Add one column constraint to a related query, with or without an operator
   */
  protected constrainColumn(query: EnsembleBuilder<any>, column: string, operator?: any, value?: any): void {
    if (operator === undefined) {
      throw new Error(`The relation constraint on [${column}] needs a value to compare it with.`);
    }

    if (value === undefined) {
      query.where(column, operator);
      return;
    }

    query.where(column, operator, value);
  }

  // -------------------------------------------------------------------------
  // Relationship aggregates
  // -------------------------------------------------------------------------

  /**
   * Eager load an aggregate of a relationship onto the models
   *
   * Every aggregate entry point funnels through here, so a new aggregate is a
   * descriptor in the function registry plus a wrapper: the sub-select, the
   * grouping and the matching are written once.
   */
  withAggregate(relations: AggregateRelations, column: string, type: string): this {
    this.aggregateLoads.push(...createAggregateLoads(type, relations, column));

    return this;
  }

  /**
   * Eager load the number of related rows, as `{relation}_count`
   */
  withCount(relations: AggregateRelations): this {
    return this.withAggregate(relations, '*', 'count');
  }

  /**
   * Eager load the sum of a related column
   */
  withSum(relations: AggregateRelations, column: string): this {
    return this.withAggregate(relations, column, 'sum');
  }

  /**
   * Eager load the average of a related column
   */
  withAvg(relations: AggregateRelations, column: string): this {
    return this.withAggregate(relations, column, 'avg');
  }

  /**
   * Eager load the smallest value of a related column
   */
  withMin(relations: AggregateRelations, column: string): this {
    return this.withAggregate(relations, column, 'min');
  }

  /**
   * Eager load the largest value of a related column
   */
  withMax(relations: AggregateRelations, column: string): this {
    return this.withAggregate(relations, column, 'max');
  }

  /**
   * Eager load whether the relation has any rows, as `{relation}_exists`
   */
  withExists(relations: AggregateRelations): this {
    return this.withAggregate(relations, '*', 'exists');
  }

  /**
   * Attach aggregate values to already loaded models
   *
   * One grouped query per aggregate covers every model handed in, which is what
   * keeps `loadCount` on a collection at one query rather than one per model.
   */
  async loadAggregates(models: Ensemble[], loads: AggregateLoad[]): Promise<void> {
    if (models.length === 0) {
      return;
    }

    for (const load of loads) {
      await this.loadAggregate(models, load);
    }
  }

  /**
   * Run one aggregate load and write its value onto every model
   */
  protected async loadAggregate(models: Ensemble[], load: AggregateLoad): Promise<void> {
    const relation = this.getRelation(models[0], load.relation);
    const fn = aggregateFunction(load.type);

    const keys = [
      ...new Set(
        models
          .map((model) => model.getAttribute(relation.getAggregateParentKey()))
          .filter((key) => key !== null && key !== undefined)
      ),
    ];

    if (keys.length === 0) {
      for (const model of models) {
        model.setComputedAttribute(load.as, fn.empty);
      }

      return;
    }

    const query = relation.getRelated().newQuery();

    if (this.eagerLoadTrashed) {
      query.withTrashed();
    }

    relation.constrainRelatedQuery(query);

    // Constraints belong to the related query, so they run before the keys the
    // grouped select filters by and keep the binding order of the statement.
    if (load.constraints) {
      load.constraints(query);
    }

    const keyColumn = relation.getAggregateKeyColumn();

    query
      .select(`${keyColumn} as aggregate_key`)
      .addSelectRaw(this.grammar.compileAggregate(fn.func, relation.qualifyAggregateColumn(load.column)))
      .whereIn(keyColumn, keys)
      .groupBy(keyColumn);

    query.applyScopes();

    const grouped = new Map<string, any>();

    for (const row of await this.plainRows(query)) {
      grouped.set(String(row['aggregate_key']), row['aggregate']);
    }

    const parentKey = relation.getAggregateParentKey();

    for (const model of models) {
      const key = model.getAttribute(parentKey);
      const value = key === null || key === undefined ? undefined : grouped.get(String(key));

      model.setComputedAttribute(load.as, value === undefined ? fn.empty : fn.cast ? fn.cast(value) : value);
    }
  }

  /**
   * Run an Ensemble query as a plain select
   *
   * Aggregate rows are a key and a number, not models: hydrating them would
   * fire retrieved events and cast columns nobody asked for.
   */
  protected async plainRows(query: EnsembleBuilder<any>): Promise<any[]> {
    const raw = new QueryBuilder<any>(query.adapter, query.grammar);
    query.copyStateInto(raw);

    return raw.get();
  }

  /**
   * Create a new model and store it in the database
   */
  async create(attributes: Record<string, any>): Promise<T> {
    const instance = this.newModelInstance(attributes);
    await instance.save();
    return instance;
  }

  /**
   * Create a new model without raising any of its lifecycle events
   *
   * The row lands in the table; observers and listeners never hear about it.
   * A database failure still travels up untouched - quiet means silent, not
   * forgiving.
   * Laravel: Eloquent\Builder::createQuietly()
   */
  async createQuietly(attributes: Record<string, any> = {}): Promise<T> {
    const instance = this.newModelInstance(attributes);
    await (this.model.constructor as typeof Ensemble).withoutEvents(() => instance.save());
    return instance;
  }

  /**
   * Create a new model with mass assignment protection off
   *
   * The guarded columns are written just this once; the class keeps its lists.
   * Anything `withAttributes()` pinned on the builder rides along with the
   * attributes, the way it does for every row this builder creates.
   * Laravel: Eloquent\Builder::forceCreate()
   */
  async forceCreate(attributes: Record<string, any>): Promise<T> {
    const instance = this.newModelInstance();

    await instance.unguard(async (model) => {
      model.fill({ ...this.pendingAttributes, ...attributes });
      await model.save();
    });

    return instance;
  }

  /**
   * Create with mass assignment off and nobody notified
   * Laravel: Eloquent\Builder::forceCreateQuietly()
   */
  async forceCreateQuietly(attributes: Record<string, any> = {}): Promise<T> {
    const instance = this.newModelInstance();

    await (this.model.constructor as typeof Ensemble).withoutEvents(async () => {
      await instance.unguard(async (model) => {
        model.fill({ ...this.pendingAttributes, ...attributes });
        await model.save();
      });
    });

    return instance;
  }

  /**
   * Find the first model matching the attributes or return an unsaved instance
   *
   * The search pairs also seed the built model: it comes back carrying what
   * it was looked for by, plus the values, and the caller decides whether it
   * is worth writing.
   * Laravel: Eloquent\Builder::firstOrNew()
   */
  async firstOrNew(
    attributes: Record<string, any> = {},
    values: Record<string, any> | (() => Record<string, any> | Promise<Record<string, any>>) = {}
  ): Promise<T> {
    const existing = await this.matchingWhere(attributes).first();

    return existing ?? this.newModelInstance({ ...attributes, ...(await EnsembleBuilder.resolveValues(values)) });
  }

  /**
   * Get the first record matching the attributes, or create it
   *
   * A row that is already there comes back untouched. When the search misses,
   * the write goes through `createOrFirst`, so the unique index - not a read
   * that ended before somebody else's insert - decides what a race costs.
   * Laravel: Eloquent\Builder::firstOrCreate()
   */
  async firstOrCreate(
    attributes: Record<string, any> = {},
    values: Record<string, any> | (() => Record<string, any> | Promise<Record<string, any>>) = {}
  ): Promise<T> {
    const existing = await this.matchingWhere(attributes).first();

    if (existing) {
      return existing;
    }

    return this.createOrFirst(attributes, values);
  }

  /**
   * Create the model, or return the row that beat it to the unique index
   *
   * The insert runs first, so the index is what decides whether this process
   * wrote the row. Only a unique-constraint conflict is turned into a re-read:
   * every other failure keeps travelling up the stack untouched. Inside a
   * transaction the write runs in a savepoint, so a refused insert rolls back
   * its own statement instead of poisoning the transaction around it.
   * Laravel: Eloquent\Builder::createOrFirst()
   */
  async createOrFirst(
    attributes: Record<string, any> = {},
    values: Record<string, any> | (() => Record<string, any> | Promise<Record<string, any>>) = {}
  ): Promise<T> {
    const merged = { ...attributes, ...(await EnsembleBuilder.resolveValues(values)) };

    try {
      return await this.withSavepointIfNeeded(() => this.create(merged));
    } catch (error) {
      if (!EnsembleBuilder.isUniqueViolation(error)) {
        throw error;
      }

      const raced = await this.matchingWhere(attributes).useWritePdo().first();

      if (!raced) {
        throw error;
      }

      return raced;
    }
  }

  /**
   * Create or update a record matching the attributes, and fill it with values
   *
   * A row this call wrote is already filled: the values were part of the
   * insert. Only a row that was found waiting gets the values saved onto it.
   * Laravel: Eloquent\Builder::updateOrCreate()
   */
  async updateOrCreate(
    attributes: Record<string, any>,
    values: Record<string, any> | (() => Record<string, any> | Promise<Record<string, any>>) = {}
  ): Promise<T> {
    const instance = await this.firstOrCreate(attributes, values);

    if (!instance.wasRecentlyCreated) {
      instance.fill(await EnsembleBuilder.resolveValues(values));
      await instance.save();
    }

    return instance;
  }

  /**
   * Create a record matching the attributes, or increment the existing one
   *
   * A fresh row starts at the default; a row that was already there moves by
   * the step through the database's own arithmetic, so two callers counting
   * the same key add up rather than overwrite.
   * Laravel: Eloquent\Builder::incrementOrCreate()
   */
  async incrementOrCreate(
    attributes: Record<string, any>,
    column: string = 'count',
    defaultValue: number = 1,
    step: number = 1,
    extra: Record<string, any> = {}
  ): Promise<T> {
    const instance = await this.firstOrCreate(attributes, { ...extra, [column]: defaultValue });

    if (!instance.wasRecentlyCreated) {
      await instance.increment(column, step, extra);
    }

    return instance;
  }

  /**
   * Execute the callback in a savepoint when a transaction is already open
   *
   * Outside a transaction the callback runs on its own: there is nothing to
   * roll back to, and wrapping it would only announce a savepoint nobody asked
   * for. Inside one, the callback's failure unwinds to this point while the
   * work the outer transaction already did stays in place.
   * Laravel: Eloquent\Builder::withSavepointIfNeeded()
   */
  async withSavepointIfNeeded<TResult>(scope: () => TResult | Promise<TResult>): Promise<TResult> {
    const connection = this.model.getConnection();

    if (connection.getTransactionLevel() > 0) {
      return connection.transaction(async () => scope());
    }

    return await scope();
  }

  /**
   * The query that matches an attribute map, each pair applied as an equality
   * constraint - which is how Eloquent reads `where(['email' => ...])` - on a
   * clone, so a find-or-write never leaves its wheres behind on the caller's
   * builder.
   */
  protected matchingWhere(attributes: Record<string, any>): EnsembleBuilder<T> {
    const query = this.clone();

    for (const [column, value] of Object.entries(attributes)) {
      query.where(column, '=', value);
    }

    return query;
  }

  /**
   * The values half of a find-or-write, resolved once: Eloquent lets a
   * callback stand in for the attribute map.
   */
  protected static async resolveValues(
    values: Record<string, any> | (() => Record<string, any> | Promise<Record<string, any>>)
  ): Promise<Record<string, any>> {
    return typeof values === 'function' ? await values() : values;
  }

  /**
   * Whether a failed write was rejected by a unique index, the one conflict
   * `createOrFirst` can resolve by reading the row somebody else committed.
   */
  protected static isUniqueViolation(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);

    return /unique|duplicate/i.test(message);
  }

  /**
   * Insert new records or update the existing ones
   *
   * The unique columns decide which rows conflict, the update list which
   * columns a conflicting row takes from the incoming values (or a bound
   * replacement for). With timestamps on, every row is stamped going in and
   * `updated_at` joins the update list, so a refresh moves the clock without
   * rewriting when the row was created. Returns how many rows the statement
   * wrote.
   * Laravel: Eloquent\Builder::upsert()
   */
  async upsert(
    values: Record<string, any> | Record<string, any>[],
    uniqueBy: string | string[],
    update?: string[] | Record<string, any>
  ): Promise<number> {
    const rows = Array.isArray(values) ? values : [values];

    if (rows.length === 0) {
      return 0;
    }

    // The default update list is read off the caller's own columns - before
    // the timestamps go in - so `created_at` never becomes a conflict column
    // the caller did not ask to rewrite.
    const updateEntries =
      update === undefined || update === null
        ? Object.keys(rows[0]).map((column): UpsertEntry => [column, undefined])
        : upsertEntries(update);

    return super.upsert(
      this.addTimestampsToUpsertValues(rows),
      uniqueBy,
      this.addUpdatedAtToUpsertColumns(updateEntries)
    );
  }

  /**
   * Stamp every upsert row with the model's clock, keeping any timestamp the
   * caller set themselves.
   * Laravel: Eloquent\Builder::addTimestampsToUpsertValues()
   */
  protected addTimestampsToUpsertValues(rows: Record<string, any>[]): Record<string, any>[] {
    if (!this.model.usesTimestamps()) {
      return rows;
    }

    const columns = [this.model.getCreatedAtColumn(), this.model.getUpdatedAtColumn()].filter(
      (column): column is string => typeof column === 'string'
    );

    if (columns.length === 0) {
      return rows;
    }

    const time = new Date();

    return rows.map((row) => {
      let stamped = row;

      for (const column of columns) {
        stamped = { [column]: time, ...stamped };
      }

      return stamped;
    });
  }

  /**
   * Make `updated_at` one of the columns an upsert conflict refreshes, the way
   * a plain save would move the clock.
   * Laravel: Eloquent\Builder::addUpdatedAtToUpsertColumns()
   */
  protected addUpdatedAtToUpsertColumns(update: UpsertEntry[]): UpsertEntry[] {
    if (!this.model.usesTimestamps()) {
      return update;
    }

    const column = this.model.getUpdatedAtColumn();

    if (!column || update.some(([name]) => name === column)) {
      return update;
    }

    return [...update, [column, undefined]];
  }

  /**
   * Update the `updated_at` column of every matching row (and nothing else)
   *
   * A column name - or a list of them - stamps those columns instead, the way
   * the relation `touch()` uses it. With timestamps off there is no clock to
   * move and nothing is written.
   * Laravel: Eloquent\Builder::touch()
   */
  async touch(column?: string | string[]): Promise<number | false> {
    const time = new Date();

    if (column !== undefined && column !== null && (typeof column === 'string' || column.length > 0)) {
      const names = typeof column === 'string' ? [column] : column;
      const values: Record<string, any> = {};

      for (const name of names) {
        values[name] = time;
      }

      return this.update(values);
    }

    const updatedAt = this.model.getUpdatedAtColumn();

    if (!this.model.usesTimestamps() || !updatedAt) {
      return false;
    }

    return this.update({ [updatedAt]: time });
  }

  /**
   * Increment a column's value on every matching row, stamping the clock
   * Laravel: Eloquent\Builder::increment()
   */
  async increment(column: string, amount: number = 1, extra: Record<string, any> = {}): Promise<number> {
    this.applyScopes();

    return super.increment(column, amount, this.addUpdatedAtColumn(extra));
  }

  /**
   * Decrement a column's value on every matching row, stamping the clock
   * Laravel: Eloquent\Builder::decrement()
   */
  async decrement(column: string, amount: number = 1, extra: Record<string, any> = {}): Promise<number> {
    this.applyScopes();

    return super.decrement(column, amount, this.addUpdatedAtColumn(extra));
  }

  /**
   * Increment several columns in one statement, stamping the clock
   * Laravel: Eloquent\Builder::incrementEach()
   */
  async incrementEach(columns: Record<string, number | string>, extra: Record<string, any> = {}): Promise<number> {
    this.applyScopes();

    return super.incrementEach(columns, this.addUpdatedAtColumn(extra));
  }

  /**
   * Decrement several columns in one statement, stamping the clock
   * Laravel: Eloquent\Builder::decrementEach()
   */
  async decrementEach(columns: Record<string, number | string>, extra: Record<string, any> = {}): Promise<number> {
    this.applyScopes();

    return super.decrementEach(columns, this.addUpdatedAtColumn(extra));
  }

  /**
   * Add the model's `updated_at` stamp to a bulk write's values, leaving a
   * value the caller set themselves in charge.
   * Laravel: Eloquent\Builder::addUpdatedAtColumn()
   */
  protected addUpdatedAtColumn(values: Record<string, any>): Record<string, any> {
    if (!this.model.usesTimestamps()) {
      return values;
    }

    const column = this.model.getUpdatedAtColumn();

    if (!column || column in values) {
      return values;
    }

    return { [column]: new Date(), ...values };
  }

  /**
   * Hard delete every model with the given keys, trashed rows included
   *
   * Each row is loaded and force-deleted through its own model, so a
   * soft-deleting class really removes its rows here - the whole point of
   * `forceDestroy` next to `destroy` - and every delete runs the lifecycle.
   * Laravel: Eloquent\Model::forceDestroy()
   */
  async forceDestroy(keys: any[]): Promise<number> {
    const query = this.clone().withTrashed().whereIn(this.model.getKeyName(), keys);

    let deleted = 0;

    for (const model of await query.get()) {
      if (await model.forceDelete()) {
        deleted++;
      }
    }

    return deleted;
  }

  /**
   * Update records in the database
   */
  async update(values: Record<string, any>): Promise<number> {
    this.applyScopes();

    return await super.update(values);
  }

  /**
   * Delete records from the database
   */
  async delete(): Promise<number> {
    this.applyScopes();

    return await super.delete();
  }

  /**
   * Restore the trashed rows matching the query
   *
   * The soft-delete exclusion is never applied here: the query narrows itself
   * to trashed rows (`deleted_at IS NOT NULL`) through the `SoftDeletingScope`
   * and clears the column in one statement, leaving live rows untouched.
   */
  async restore(): Promise<number> {
    this.onlyTrashed();

    return this.update({ [this.model.getDeletedAtColumn()]: null });
  }

  /**
   * Hard delete the rows matching the query, trashed ones included
   *
   * This is the purge entry point: without an explicit `onlyTrashed()` the
   * statement removes every matching row whether or not it is soft deleted.
   */
  async forceDelete(): Promise<number> {
    if (!this.isOnlyTrashed()) {
      this.withTrashed();
    }

    return this.delete();
  }

  /**
   * Execute an aggregate function with global scopes applied
   *
   * Aggregates run against a plain query builder so the driver's count row is
   * read directly, never a hydrated model. Scopes are applied to this builder
   * first, then copied into the raw clone.
   */
  protected async aggregate(func: string, column: string): Promise<any> {
    this.applyScopes();

    const raw = new QueryBuilder<any>(this.adapter, this.grammar);
    this.copyStateInto(raw);
    raw.selectRaw(this.grammar.compileAggregate(func, column));

    const result = await raw.first();

    return result ? (result as any)['aggregate'] : null;
  }

  /**
   * Get a paginated result
   *
   * The total runs through the same aggregate path as `count()` - scopes
   * included - and the page itself is fetched with the query's own wheres,
   * orders, and eager loads. With no page size given, the model's own
   * `getPerPage()` decides it, which is what `setPerPage()` sets.
   * Laravel: Eloquent\Builder::paginate()
   */
  async paginate(
    perPage?: number,
    page: number = 1,
    columns: string[] = ['*'],
    options: LengthAwareOptions = {}
  ): Promise<LengthAwarePaginator<T>> {
    const size = perPage ?? this.model.getPerPage();
    const total = await this.clone().count();

    const items =
      total > 0
        ? await this.clone()
            .select(...columns)
            .forPage(page, size)
            .get()
        : [];

    return new LengthAwarePaginator<T>(items, total, size, page, options);
  }

  /**
   * Get a simply paginated result: one extra row answers whether a next page
   * exists, so no count query runs
   * Laravel: Eloquent\Builder::simplePaginate()
   */
  async simplePaginate(
    perPage?: number,
    page: number = 1,
    columns: string[] = ['*'],
    options: PaginationOptions = {}
  ): Promise<Paginator<T>> {
    const size = perPage ?? this.model.getPerPage();
    const rows = await this.clone()
      .select(...columns)
      .offset((page - 1) * size)
      .limit(size + 1)
      .get();

    return new Paginator<T>(rows, size, page, options);
  }

  /**
   * Get a cursor-paginated result
   *
   * Pages move by ordered points instead of offsets, so inserts and deletes
   * cannot shift rows into the wrong page. The query's own order columns form
   * the cursor index (falling back to the primary key), and a cursor marked
   * as travelling backwards flips the comparisons and the order.
   * Laravel: Eloquent\Builder::cursorPaginate()
   */
  async cursorPaginate(
    perPage?: number,
    cursor?: string | Cursor | null,
    columns: string[] = ['*'],
    options: PaginationOptions & { cursorName?: string } = {}
  ): Promise<CursorPaginator<T>> {
    const size = perPage ?? this.model.getPerPage();
    const query = this.clone();
    const decoded =
      cursor === null || cursor === undefined || cursor === ''
        ? null
        : typeof cursor === 'string'
          ? Cursor.fromEncoded(cursor)
          : cursor;

    let orders = query.getOrderings();

    if (orders.length === 0) {
      const keyColumn = this.model.getKeyName();

      query.orderBy(keyColumn, 'asc');
      orders = [{ column: keyColumn, direction: 'asc' }];
    }

    // The cursor keys its comparisons on column names, which an expression
    // ordering - a vector distance, say - does not have.
    const named = this.requireNamedOrders(orders);

    const index: Record<string, CursorDirection> = {};
    for (const order of named) {
      index[order.column] = order.direction === 'desc' ? 'desc' : 'asc';
    }

    if (decoded !== null) {
      // Scopes land before the cursor comparison, the way Eloquent's globals
      // frame the query before pagination constraints are added
      query.applyScopes();
      this.constrainByCursor(query, decoded, named);
    }

    const back = decoded !== null && decoded.isBackward();

    // The walk direction decides the ORDER BY: backwards pages fetch in the
    // reverse order and flip the result back for display
    query.reorder();
    for (const order of named) {
      query.orderBy(order.column, back ? this.oppositeDirection(order.direction) : order.direction);
    }

    const rows = await query
      .select(...columns)
      .limit(size + 1)
      .get();

    let items: T[];
    let hasMore: boolean;
    let hasPrevious: boolean;

    if (back) {
      // The extra row sits at the far end of the walk, first once flipped
      hasPrevious = rows.length > size;
      const forward = [...rows].reverse();
      items = hasPrevious ? forward.slice(1) : forward;
      hasMore = items.length > 0;
    } else {
      hasMore = rows.length > size;
      items = hasMore ? rows.slice(0, size) : rows;
      hasPrevious = decoded !== null;
    }

    return new CursorPaginator<T>(items, size, decoded, { ...options, index, hasMore, hasPrevious });
  }

  /**
   * The order columns a cursor can key on: a distance expression has no name to
   * look up in the encoded point, so it fails here rather than silently paging
   * from a key that does not exist.
   */
  protected requireNamedOrders(orders: OrderByClause[]): Array<{ column: string; direction: OrderDirection }> {
    return orders.map((order) => {
      if (typeof order.column !== 'string') {
        throw new Error(
          'Cursor pagination can only key on named columns; expression orderings such as vector distance are not supported.'
        );
      }

      return { column: order.column, direction: order.direction };
    });
  }

  /**
   * Keep only the rows after (or before) the point a cursor encodes
   *
   * Each ordered column adds one OR-group: the rows that tie on every
   * column before it and then continue strictly in that column's direction.
   * The whole condition goes in as one raw clause because the groups nest
   * with OR inside a single AND to the query's other wheres.
   */
  protected constrainByCursor(
    query: EnsembleBuilder<any>,
    cursor: Cursor,
    orders: Array<{ column: string; direction: OrderDirection }>
  ): void {
    const groups: string[] = [];
    const bindings: any[] = [];

    orders.forEach((order, position) => {
      const operator = this.cursorOperator(order.direction, cursor.isBackward());
      const parts: string[] = [];

      for (let tie = 0; tie < position; tie++) {
        parts.push(`${this.grammar.wrap(orders[tie].column)} = ?`);
        bindings.push(this.cursorParameter(cursor, orders[tie].column));
      }

      parts.push(`${this.grammar.wrap(order.column)} ${operator} ?`);
      bindings.push(this.cursorParameter(cursor, order.column));

      groups.push(`(${parts.join(' AND ')})`);
    });

    // A single ordered column needs no outer group of its own
    query.whereRaw(groups.length === 1 ? groups[0] : `(${groups.join(' OR ')})`, bindings);
  }

  /**
   * The comparison a cursor column runs: the direction it walks in decides
   * whether "after this point" means greater or smaller
   */
  protected cursorOperator(direction: OrderDirection, back: boolean): '>' | '<' {
    const forward: '>' | '<' = direction === 'desc' ? '<' : '>';

    if (!back) {
      return forward;
    }

    return forward === '>' ? '<' : '>';
  }

  /**
   * One ordered column's value out of the cursor's point
   */
  protected cursorParameter(cursor: Cursor, column: string): any {
    if (!(column in cursor.parameters)) {
      throw new InvalidCursorException(cursor.toEncoded());
    }

    return cursor.parameters[column];
  }

  /**
   * The direction opposite to the one given
   */
  protected oppositeDirection(direction: OrderDirection): OrderDirection {
    return direction === 'desc' ? 'asc' : 'desc';
  }

  /**
   * Chunk the results of the query
   *
   * Offset paging, so the query needs a stable order to page against: when the
   * caller did not give one, the primary key decides it, the way Eloquent
   * enforces it before chunking. Returns false when a callback stopped the walk.
   * Laravel: BuildsQueries::chunk()
   */
  async chunk(
    count: number,
    callback: (models: T[], page: number) => Promise<boolean | void> | boolean | void
  ): Promise<boolean> {
    this.enforceOrderBy();

    let page = 1;

    while (true) {
      const results = await this.clone().forPage(page, count).get();

      if (results.length === 0) {
        return true;
      }

      if ((await callback(results, page)) === false) {
        return false;
      }

      if (results.length < count) {
        return true;
      }

      page++;
    }
  }

  /**
   * Chunk the results by comparing primary keys
   *
   * Each page asks for the rows past the last id seen rather than skipping a
   * row count, so rows written concurrently cannot shift the window: a chunk
   * walk sees every row once and only once, which offset paging cannot promise
   * while the table moves underneath it.
   * Laravel: BuildsQueries::chunkById()
   */
  async chunkById(
    count: number,
    callback: (models: T[], page: number) => Promise<boolean | void> | boolean | void,
    column?: string,
    alias?: string
  ): Promise<boolean> {
    const key = column ?? this.model.getKeyName();
    const name = alias ?? key;

    let lastId: any = null;
    let page = 1;

    while (true) {
      const results = await this.clone().forPageAfterId(count, lastId, key).get();

      if (results.length === 0) {
        return true;
      }

      if ((await callback(results, page)) === false) {
        return false;
      }

      lastId = results[results.length - 1].getAttribute(name);

      if (lastId === null || lastId === undefined) {
        throw new Error(
          `The chunkById operation was aborted because the [${name}] column is not present in the query result.`
        );
      }

      if (results.length < count) {
        return true;
      }

      page++;
    }
  }

  /**
   * Run a callback over each model, pulling them in chunks
   *
   * The walk is chunked rather than fetched whole, and a callback that returns
   * false stops it - the same contract `chunk` documents.
   * Laravel: BuildsQueries::each()
   */
  async each(
    callback: (model: T, index: number) => Promise<boolean | void> | boolean | void,
    count: number = 1000
  ): Promise<boolean> {
    return this.chunk(count, async (models) => {
      for (const [index, model] of models.entries()) {
        if ((await callback(model, index)) === false) {
          return false;
        }
      }
    });
  }

  /**
   * Stream the results one row at a time from a single statement
   *
   * The whole result set is never turned into models at once: each row is
   * hydrated the moment the consumer asks for it. Eager loads are deliberately
   * not run here - a cursor walks one pass of the base query, the same rule
   * Eloquent applies.
   * Laravel: Eloquent\Builder::cursor()
   */
  cursor(): LazyCollection<T> {
    const self = this;

    return LazyCollection.fromAsync(async function* (): AsyncGenerator<T> {
      const query = self.clone();
      query.applyScopes();

      const rows = await self.plainRows(query);

      for (const row of rows) {
        yield query.newModelInstance(row, true);
      }
    });
  }

  /**
   * Lazily walk the results in pages of the given size
   *
   * No page is fetched before the consumer drains the one in hand, so taking
   * a few models off the front costs one select, not the whole table. Each
   * page runs through the regular `get()`, so eager loads and aggregates
   * apply while the memory of the run stays bounded.
   * Laravel: BuildsQueries::lazy()
   */
  lazy(size: number = 1000): LazyCollection<T> {
    this.requireChunkSize(size);
    this.enforceOrderBy();

    const self = this;

    return LazyCollection.fromAsync(async function* (): AsyncGenerator<T> {
      let page = 1;

      while (true) {
        const results = await self.clone().forPage(page++, size).get();

        for (const model of results) {
          yield model;
        }

        if (results.length < size) {
          return;
        }
      }
    });
  }

  /**
   * Lazily walk the results by keyset chunks
   *
   * Like `lazy`, but the window moves by the last key seen, so it stays correct
   * while rows are written concurrently.
   * Laravel: BuildsQueries::lazyById()
   */
  lazyById(size: number = 1000, column?: string, alias?: string): LazyCollection<T> {
    this.requireChunkSize(size);

    const key = column ?? this.model.getKeyName();
    const name = alias ?? key;
    const self = this;

    return LazyCollection.fromAsync(async function* (): AsyncGenerator<T> {
      let lastId: any = null;

      while (true) {
        const results = await self.clone().forPageAfterId(size, lastId, key).get();

        for (const model of results) {
          yield model;
        }

        if (results.length < size) {
          return;
        }

        lastId = results[results.length - 1].getAttribute(name);

        if (lastId === null || lastId === undefined) {
          throw new Error(
            `The lazyById operation was aborted because the [${name}] column is not present in the query result.`
          );
        }
      }
    });
  }

  /**
   * The chunk size a lazy walk needs at minimum
   */
  protected requireChunkSize(size: number): void {
    if (size < 1) {
      throw new Error('The chunk size should be at least 1');
    }
  }

  /**
   * Give the query a deterministic order when it has none
   *
   * Paging without one lets the database return rows in any order, so the
   * primary key takes over - the same fallback Eloquent installs before
   * chunking or lazily walking a query.
   */
  protected enforceOrderBy(): void {
    if (this._orders.length === 0) {
      this.orderBy(`${this.model.getTable()}.${this.model.getKeyName()}`, 'asc');
    }
  }

  /**
   * Get an array with the primary keys of every matching row
   *
   * Keys come straight off the base query: the rows are never hydrated, so a
   * key list of a million models still costs one statement and no objects.
   * Laravel: Eloquent\Builder::modelKeys()
   */
  async modelKeys(): Promise<any[]> {
    return (await this.pluck(`${this.model.getTable()}.${this.model.getKeyName()}`)) as any[];
  }

  /**
   * Get all of the models from the database
   * Laravel: Model::all()
   */
  async all(columns: string[] = ['*']): Promise<T[]> {
    return this.clone().get(columns);
  }

  /**
   * Get the model instance being queried
   * Laravel: Eloquent\Builder::getModel()
   */
  getModel(): T {
    return this.model;
  }

  /**
   * Get the underlying plain query builder, scopes not yet applied
   *
   * The Ensemble builder extends the query builder, so the base view is a
   * copy that executes the identical statement and hands back rows.
   * Laravel: Eloquent\Builder::getQuery()
   */
  getQuery(): QueryBuilder<any> {
    return this.toRaw();
  }

  /**
   * Get the underlying query builder with the model's global scopes applied
   *
   * Running it answers with plain rows: no hydration, no eager loads, no
   * aggregates - the statement as the database sees it.
   * Laravel: Eloquent\Builder::toBase()
   */
  toBase(): QueryBuilder<any> {
    return this.applyScopes().toRaw();
  }

  /**
   * Copy the builder's state into a plain query builder
   */
  protected toRaw(): QueryBuilder<any> {
    const raw = new QueryBuilder<any>(this.adapter, this.grammar);
    this.copyStateInto(raw);

    return raw;
  }

  /**
   * Clone the query builder
   */
  clone(): EnsembleBuilder<T> {
    const cloned = new EnsembleBuilder<T>(this.adapter, this.grammar, this.model);
    this.copyStateInto(cloned);
    cloned.eagerLoad = { ...this.eagerLoad };
    cloned.aggregateLoads = [...this.aggregateLoads];
    cloned.removedGlobalScopes = new Set(this.removedGlobalScopes);
    cloned.scopesApplied = this.scopesApplied;
    cloned.trashedState = this.trashedState;
    cloned.eagerLoadTrashed = this.eagerLoadTrashed;
    cloned.pendingAttributes = { ...this.pendingAttributes };
    cloned.queryCasts = { ...this.queryCasts };
    return cloned;
  }
}
