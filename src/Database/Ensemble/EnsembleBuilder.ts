/**
 * EnsembleBuilder
 *
 * Extends the query builder to work with Ensemble models
 */

import type { OrderByClause, OrderDirection } from '@/Database/Contracts/QueryBuilderInterface';
import type { QueryGrammar } from '@/Database/Query/Grammars';
import type { PaginationOptions } from '@/Pagination/AbstractPaginator';
import type { CursorDirection } from '@/Pagination/Cursor';
import type { LengthAwareOptions } from '@/Pagination/LengthAwarePaginator';
import { DatabaseAdapter } from '@/Database/Contracts/DatabaseAdapter';
import { Builder as QueryBuilder } from '@/Database/Query/Builder';
import { Cursor, InvalidCursorException } from '@/Pagination/Cursor';
import { CursorPaginator } from '@/Pagination/CursorPaginator';
import { LengthAwarePaginator } from '@/Pagination/LengthAwarePaginator';
import { Paginator } from '@/Pagination/Paginator';
import { Str } from '@/Support/Str';
import { aggregateFunction, createAggregateLoads, type AggregateLoad, type AggregateRelations } from './Aggregates';
import { Ensemble } from './Ensemble';
import { EnsembleCollection } from './EnsembleCollection';
import { GlobalScopeRegistry } from './GlobalScopeRegistry';
import { Relation } from './Relations';
import { BelongsTo } from './Relations/BelongsTo';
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
   * Find a model by its primary key
   */
  async find(id: any): Promise<T | null> {
    return this.where(this.model.getKeyName(), '=', id).first();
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
      throw new Error(`No query results for model [${model.name}]`);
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
   */
  async get(): Promise<T[]> {
    this.applyScopes();

    const results = await super.get();
    const models = this.hydrate(results);

    if (Object.keys(this.eagerLoad).length > 0) {
      await this.eagerLoadRelations(models);
    }

    if (this.aggregateLoads.length > 0) {
      await this.loadAggregates(models, this.aggregateLoads);
    }

    return models;
  }

  /**
   * Get the first record
   */
  async first(): Promise<T | null> {
    const results = await this.limit(1).get();
    return results[0] || null;
  }

  /**
   * Read one column off the first matching row
   *
   * The plain builder would pluck the value out of the result row; here the
   * row is already a model, so the value is read through `getAttribute()` and
   * the column's casts and accessors apply the way they do everywhere else.
   * Laravel: Eloquent\Builder::value()
   */
  async value(column: string): Promise<any> {
    const model = await this.select(column).first();

    return model ? model.getAttribute(column) : null;
  }

  /**
   * Read one column off every matching row
   */
  async pluck(column: string): Promise<any[]> {
    const models = await this.select(column).get();

    return models.map((model) => model.getAttribute(column));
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
    const instance = new ModelClass(attributes, exists);
    (instance as any).exists = exists;
    (instance as any).syncOriginal();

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
   */
  with(relations: string | string[] | Record<string, (query: any) => void>): this {
    if (typeof relations === 'string') {
      this.eagerLoad[relations] = () => {};
    } else if (Array.isArray(relations)) {
      for (const relation of relations) {
        this.eagerLoad[relation] = () => {};
      }
    } else {
      for (const [relation, callback] of Object.entries(relations)) {
        this.eagerLoad[relation] = callback;
      }
    }

    return this;
  }

  /**
   * Eager load the relationships for the models
   */
  protected async eagerLoadRelations(models: T[]): Promise<void> {
    for (const [name, constraints] of Object.entries(this.eagerLoad)) {
      if (models.length === 0) {
        continue;
      }

      // Parse nested relations (e.g., "posts.comments")
      const segments = name.split('.');

      if (segments.length > 1) {
        await this.eagerLoadNestedRelations(models, name, constraints);
      } else {
        await this.eagerLoadRelation(models, name, constraints);
      }
    }
  }

  /**
   * Eagerly load the relationship on a set of models
   */
  protected async eagerLoadRelation(models: T[], name: string, constraints: (query: any) => void): Promise<void> {
    // Get the relation instance from the first model
    const relation = this.getRelation(models[0], name);

    // Trashed-aware eager loads lift the soft-delete exclusion on the
    // relation query before its constraints are added
    if (this.eagerLoadTrashed) {
      relation.getQuery().withTrashed();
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
   * Eagerly load nested relationships
   */
  protected async eagerLoadNestedRelations(
    models: T[],
    name: string,
    constraints: (query: any) => void
  ): Promise<void> {
    const segments = name.split('.');
    const firstSegment = segments[0];
    const remainingSegments = segments.slice(1).join('.');

    // Load the first level relationship
    await this.eagerLoadRelation(models, firstSegment, () => {});

    // Get all the loaded models from the first relationship
    const relatedModels: Ensemble[] = [];
    for (const model of models) {
      const related = model.getRelation(firstSegment);
      if (related) {
        if (Array.isArray(related)) {
          relatedModels.push(...related);
        } else if (related instanceof EnsembleCollection) {
          relatedModels.push(...related);
        } else {
          relatedModels.push(related);
        }
      }
    }

    // Recursively load the nested relationships
    if (relatedModels.length > 0 && relatedModels[0]) {
      const nestedBuilder = relatedModels[0].newQuery();

      // The trashed-relations request propagates down every level
      if (this.eagerLoadTrashed) {
        nestedBuilder.withTrashedRelations();
      }

      nestedBuilder.eagerLoad[remainingSegments] = constraints;
      await nestedBuilder.eagerLoadRelations(relatedModels as any[]);
    }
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
   * orders, and eager loads.
   * Laravel: Eloquent\Builder::paginate()
   */
  async paginate(
    perPage: number = 15,
    page: number = 1,
    columns: string[] = ['*'],
    options: LengthAwareOptions = {}
  ): Promise<LengthAwarePaginator<T>> {
    const total = await this.clone().count();

    const items =
      total > 0
        ? await this.clone()
            .select(...columns)
            .forPage(page, perPage)
            .get()
        : [];

    return new LengthAwarePaginator<T>(items, total, perPage, page, options);
  }

  /**
   * Get a simply paginated result: one extra row answers whether a next page
   * exists, so no count query runs
   * Laravel: Eloquent\Builder::simplePaginate()
   */
  async simplePaginate(
    perPage: number = 15,
    page: number = 1,
    columns: string[] = ['*'],
    options: PaginationOptions = {}
  ): Promise<Paginator<T>> {
    const rows = await this.clone()
      .select(...columns)
      .offset((page - 1) * perPage)
      .limit(perPage + 1)
      .get();

    return new Paginator<T>(rows, perPage, page, options);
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
    perPage: number = 15,
    cursor?: string | Cursor | null,
    columns: string[] = ['*'],
    options: PaginationOptions & { cursorName?: string } = {}
  ): Promise<CursorPaginator<T>> {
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
      .limit(perPage + 1)
      .get();

    let items: T[];
    let hasMore: boolean;
    let hasPrevious: boolean;

    if (back) {
      // The extra row sits at the far end of the walk, first once flipped
      hasPrevious = rows.length > perPage;
      const forward = [...rows].reverse();
      items = hasPrevious ? forward.slice(1) : forward;
      hasMore = items.length > 0;
    } else {
      hasMore = rows.length > perPage;
      items = hasMore ? rows.slice(0, perPage) : rows;
      hasPrevious = decoded !== null;
    }

    return new CursorPaginator<T>(items, perPage, decoded, { ...options, index, hasMore, hasPrevious });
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
   */
  async chunk(count: number, callback: (models: T[]) => Promise<boolean | void>): Promise<void> {
    let page = 1;

    while (true) {
      const results = await this.clone()
        .offset((page - 1) * count)
        .limit(count)
        .get();

      if (results.length === 0) {
        break;
      }

      const shouldContinue = await callback(results);
      if (shouldContinue === false) {
        break;
      }

      page++;
    }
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
    return cloned;
  }
}
