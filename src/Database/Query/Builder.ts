/**
 * Query Builder
 *
 * Fluent query builder for constructing database queries.
 *
 * The builder owns query state and the fluent API only. Compiling that state
 * into SQL is the grammar's job, so a new driver means a new grammar, not a new
 * branch in here. Bindings are collected per clause (`select`, `join`, `where`,
 * `having`, `order`) and flattened in SQL order, which keeps raw select
 * expressions and raw where clauses bound in the order they appear in the
 * statement.
 */

import { DatabaseAdapter } from '@/Database/Contracts/DatabaseAdapter';
import { EMBEDDING_RESOLVER_BINDING, EmbeddingResolver } from '@/Database/Contracts/EmbeddingResolver';
import {
  Arrayable,
  QueryBuilderInterface,
  SubSelect,
  VectorInput,
  WhereOperator,
  OrderDirection,
  JoinType,
  HavingClause,
  WhereClause,
  JoinClause,
  OrderByClause,
} from '@/Database/Contracts/QueryBuilderInterface';
import { getGlobalApp } from '@/Support/helpers';
import { LazyCollection } from '@/Support/LazyCollection';
import { Expression } from './Expression';
import { isListOperator, QueryGrammar, type QueryState, type UpsertEntry } from './Grammars';

/**
 * The clause a binding belongs to. Flattened in this order so bindings always
 * line up with the placeholders their clause produced.
 */
export type BindingClause = 'select' | 'join' | 'where' | 'having' | 'order';

/**
 * Order the binding groups are flattened in: the order the clauses appear in
 * the compiled statement.
 */
const BINDING_ORDER: BindingClause[] = ['select', 'join', 'where', 'having', 'order'];

/**
 * Validate a vector's components and hand back the single parameter the driver
 * binds for it.
 *
 * Vectors travel as a JSON text parameter - pgvector and MariaDB both parse that
 * form - so their contents are never interpolated into SQL. Every component must
 * be a finite number: `NaN` or `Infinity` would poison the distance and a nested
 * value would not be a vector at all, so malformed input fails here, before the
 * query reaches the database.
 */
function vectorParameter(vector: unknown, label: string): string {
  let components: unknown[];

  if (Array.isArray(vector)) {
    components = vector;
  } else if (vector !== null && vector !== undefined && typeof (vector as Arrayable<number>).toArray === 'function') {
    const converted = (vector as Arrayable<number>).toArray();

    if (!Array.isArray(converted)) {
      throw new Error(`Invalid ${label}: the collection did not return an array of numbers.`);
    }

    components = converted;
  } else {
    throw new Error(
      `Invalid ${label}: expected a non-empty array or collection of finite numbers, ` +
        `or a string prompt for the bound embedding resolver.`
    );
  }

  if (components.length === 0) {
    throw new Error(`Invalid ${label}: a vector must have at least one component.`);
  }

  components.forEach((component, index) => {
    if (typeof component !== 'number' || !Number.isFinite(component)) {
      throw new Error(`Invalid ${label}: component [${String(component)}] at index [${index}] is not a finite number.`);
    }
  });

  return JSON.stringify(components);
}

/**
 * One prompt waiting on the container's embedding resolver.
 *
 * A resolver may be asynchronous, and builder methods are not, so the clause is
 * compiled with this placeholder standing in for the vector parameter. The
 * placeholder is settled before the query reaches the driver; until then the
 * bindings refuse to be read out.
 */
class PendingEmbedding {
  /** The finished JSON parameter, once the resolver has resolved. */
  value?: string;
  /** The failure the resolver produced, kept so retries report it identically. */
  error?: unknown;

  private inflight?: Promise<void>;

  constructor(
    readonly text: string,
    private readonly resolution: Promise<unknown>
  ) {}

  /**
   * Await the resolver once and validate what it produced.
   */
  settle(): Promise<void> {
    if (this.value !== undefined) {
      return Promise.resolve();
    }

    if (this.error !== undefined) {
      return Promise.reject(this.error);
    }

    this.inflight ??= this.run();

    return this.inflight;
  }

  private async run(): Promise<void> {
    try {
      this.value = vectorParameter(await this.resolution, `embedding for prompt [${this.text}]`);
    } catch (error) {
      this.error = error instanceof Error ? error : new Error(String(error));

      throw this.error;
    }
  }
}

/**
 * The sentinel sitting in a binding group for a `PendingEmbedding`. Clones share
 * the instance, so one resolver call settles every builder holding the clause.
 */
class PendingVectorBinding {
  constructor(readonly pending: PendingEmbedding) {}
}

/**
 * The payload a vector clause binds: the finished JSON parameter, or a sentinel
 * waiting for a prompt to be embedded.
 */
type VectorBinding = string | PendingVectorBinding;

/**
 * Read an upsert's update list as columns to set: a plain list of names takes
 * the value the insert carried for that column, and a map binds the value given
 * for it instead.
 * Laravel: the mixed list/map `$update` array Eloquent hands the grammar.
 */
export function upsertEntries(update: string[] | Record<string, any> | UpsertEntry[]): UpsertEntry[] {
  if (Array.isArray(update)) {
    return update.map(
      (entry): UpsertEntry => (Array.isArray(entry) ? [String(entry[0]), entry[1]] : [String(entry), undefined])
    );
  }

  return Object.entries(update);
}

export class Builder<T = any> implements QueryBuilderInterface<T> {
  protected _columns: (string | Expression)[] = ['*'];
  protected _distinct: boolean = false;
  protected _table?: string;
  protected _wheres: WhereClause[] = [];
  protected _joins: JoinClause[] = [];
  protected _orders: OrderByClause[] = [];
  protected _groups: string[] = [];
  protected _havings: HavingClause[] = [];
  protected _limit?: number;
  protected _offset?: number;
  protected _returning?: string[];
  protected _lock?: 'update' | 'share';
  protected _useWritePdo: boolean = false;
  protected _bindings: Record<BindingClause, any[]> = { select: [], join: [], where: [], having: [], order: [] };

  constructor(
    protected adapter: DatabaseAdapter,
    protected grammar: QueryGrammar
  ) {}

  /**
   * Get the grammar that compiles this query
   */
  getGrammar(): QueryGrammar {
    return this.grammar;
  }

  /**
   * Set the columns to be selected
   *
   * A single string may list several columns (`select('id, name')`), which is
   * split so every column is quoted as its own identifier.
   */
  select(...columns: string[]): this {
    const parsed: (string | Expression)[] = [];

    for (const column of columns) {
      if (typeof column !== 'string') {
        parsed.push(column);
        continue;
      }

      for (const part of column.split(',')) {
        if (part.trim() !== '') {
          parsed.push(part.trim());
        }
      }
    }

    this._columns = parsed.length > 0 ? parsed : ['*'];
    return this;
  }

  /**
   * Add a raw select expression
   */
  selectRaw(sql: string, bindings: any[] = []): this {
    this._columns.push(new Expression(sql));
    this.addBindings(bindings, 'select');
    return this;
  }

  /**
   * Select a column's distance to a vector as an extra column
   *
   * The alias defaults to `<column>_distance`, mirroring Laravel. The vector is
   * bound as a parameter of the select clause, so its position in the flattened
   * bindings matches the placeholder the expression puts in the statement.
   */
  selectVectorDistance(column: string, vector: VectorInput, as?: string): this {
    const distance = this.vectorDistanceExpression(column);

    this.addBindings([this.vectorBinding(column, vector)], 'select');
    this._columns.push(new Expression(`${distance} as ${this.grammar.wrap(as ?? `${column}_distance`)}`));

    return this;
  }

  /**
   * Force the query to only return distinct results
   */
  distinct(): this {
    this._distinct = true;
    return this;
  }

  /**
   * Set the table which the query is targeting
   */
  from(table: string): this {
    this._table = table;
    return this;
  }

  /**
   * Add a basic where clause
   */
  where(column: string, operator?: WhereOperator | any, value?: any): this {
    return this.addWhere('and', column, operator, value, arguments.length);
  }

  /**
   * Add an "or where" clause
   */
  orWhere(column: string, operator?: WhereOperator | any, value?: any): this {
    return this.addWhere('or', column, operator, value, arguments.length);
  }

  /**
   * Add a where in clause
   */
  whereIn(column: string, values: any[], boolean: 'and' | 'or' = 'and'): this {
    return this.addWhereClause(boolean, column, 'in', values);
  }

  /**
   * Add a where not in clause
   */
  whereNotIn(column: string, values: any[], boolean: 'and' | 'or' = 'and'): this {
    return this.addWhereClause(boolean, column, 'not in', values);
  }

  /**
   * Add an "or where in" clause
   */
  orWhereIn(column: string, values: any[]): this {
    return this.whereIn(column, values, 'or');
  }

  /**
   * Add a where null clause
   */
  whereNull(column: string): this {
    this._wheres.push({
      column,
      operator: 'is null',
      value: null,
      boolean: 'and',
    });

    return this;
  }

  /**
   * Add a where not null clause
   */
  whereNotNull(column: string): this {
    this._wheres.push({
      column,
      operator: 'is not null',
      value: null,
      boolean: 'and',
    });

    return this;
  }

  /**
   * Add a where between clause
   */
  whereBetween(column: string, values: [any, any]): this {
    return this.addWhereClause('and', column, 'between', values);
  }

  /**
   * Add a raw where clause
   */
  whereRaw(sql: string, bindings: any[] = [], boolean: 'and' | 'or' = 'and'): this {
    this._wheres.push({
      column: new Expression(sql),
      operator: 'raw',
      value: null,
      boolean,
    });

    this.addBindings(bindings, 'where');

    return this;
  }

  /**
   * Keep rows whose vector column is at least `minSimilarity` similar to the
   * given vector, and order the result by distance unless `order` is false.
   *
   * Similarity is `1 - cosine distance`, so the filter is the same distance
   * bound flipped: `distance <= 1 - minSimilarity`. The float subtraction is
   * left exact (like Laravel's), and the vector is embedded once for both
   * clauses it feeds.
   */
  whereVectorSimilarTo(column: string, vector: VectorInput, minSimilarity: number = 0.6, order: boolean = true): this {
    const binding = this.vectorBinding(column, vector);
    const maxDistance = 1 - this.finiteNumber(minSimilarity, 'min similarity');

    this.addVectorDistanceWhere(column, binding, maxDistance);

    if (order) {
      this.addVectorDistanceOrder(column, binding);
    }

    return this;
  }

  /**
   * Add a where clause keeping only rows closer to the vector than
   * `maxDistance`
   */
  whereVectorDistanceLessThan(
    column: string,
    vector: VectorInput,
    maxDistance: number,
    boolean: 'and' | 'or' = 'and'
  ): this {
    return this.whereRaw(
      `${this.vectorDistanceExpression(column)} <= ?`,
      [this.vectorBinding(column, vector), this.finiteNumber(maxDistance, 'max distance')],
      boolean
    );
  }

  /**
   * Add an "or where" vector distance clause
   */
  orWhereVectorDistanceLessThan(column: string, vector: VectorInput, maxDistance: number): this {
    return this.whereVectorDistanceLessThan(column, vector, maxDistance, 'or');
  }

  /**
   * Add a where clause comparing two columns
   *
   * The comparison side is never bound: both halves are identifiers the
   * grammar wraps, which is what lets a sub-select refer back to the row the
   * outer query is looking at.
   */
  whereColumn(first: string, operator?: any, second?: any, boolean: 'and' | 'or' = 'and'): this {
    if (arguments.length === 2) {
      second = operator;
      operator = '=';
    }

    this._wheres.push({
      column: first,
      operator: operator as string,
      value: second,
      boolean,
      compare: 'column',
    });

    return this;
  }

  /**
   * Add an "or where" clause comparing two columns
   */
  orWhereColumn(first: string, operator?: any, second?: any): this {
    if (arguments.length === 2) {
      return this.whereColumn(first, '=', operator, 'or');
    }

    return this.whereColumn(first, operator, second, 'or');
  }

  /**
   * Add a where clause keeping only rows a sub-select matches
   *
   * The sub-select's bindings join this clause's own place in the where list,
   * so the flattened bindings always line up with the compiled statement.
   */
  whereExists(sub: SubSelect, boolean: 'and' | 'or' = 'and', not: boolean = false): this {
    this._wheres.push({
      column: new Expression(sub.toSql()),
      operator: not ? 'not exists' : 'exists',
      value: null,
      boolean,
    });

    this.addBindings(sub.getBindings(), 'where');

    return this;
  }

  /**
   * Add a where clause keeping only rows a sub-select matches no result for
   */
  whereNotExists(sub: SubSelect, boolean: 'and' | 'or' = 'and'): this {
    return this.whereExists(sub, boolean, true);
  }

  /**
   * Add an "or where" clause for a sub-select existence check
   */
  orWhereExists(sub: SubSelect, not: boolean = false): this {
    return this.whereExists(sub, 'or', not);
  }

  /**
   * Add a where clause comparing a scalar sub-select with a value
   *
   * `where` cannot take an expression column, and the sub-select's bindings
   * have to precede the compared value; this keeps both orders straight.
   */
  whereSub(sub: SubSelect, operator: string, value: any, boolean: 'and' | 'or' = 'and'): this {
    this._wheres.push({
      column: new Expression(`(${sub.toSql()})`),
      operator,
      value,
      boolean,
    });

    this.addBindings(sub.getBindings(), 'where');

    if (value !== undefined) {
      this.addBinding(value, 'where');
    }

    return this;
  }

  /**
   * Add a join clause
   */
  join(table: string, first: string, operator: string = '=', second?: string): this {
    return this.addJoin('inner', table, first, operator, second);
  }

  /**
   * Add a left join clause
   */
  leftJoin(table: string, first: string, operator: string = '=', second?: string): this {
    return this.addJoin('left', table, first, operator, second);
  }

  /**
   * Add a right join clause
   */
  rightJoin(table: string, first: string, operator: string = '=', second?: string): this {
    return this.addJoin('right', table, first, operator, second);
  }

  /**
   * Add an order by clause
   */
  orderBy(column: string, direction: OrderDirection = 'asc'): this {
    this._orders.push({ column, direction });
    return this;
  }

  /**
   * Order by latest (descending created_at)
   */
  latest(column: string = 'created_at'): this {
    return this.orderBy(column, 'desc');
  }

  /**
   * Order by oldest (ascending created_at)
   */
  oldest(column: string = 'created_at'): this {
    return this.orderBy(column, 'asc');
  }

  /**
   * Order rows by their vector column's distance to the given vector, nearest
   * first.
   *
   * The ordering is an expression, so the vector arrives through the order
   * bindings rather than the statement text, exactly like every other bound
   * clause.
   */
  orderByVectorDistance(column: string, vector: VectorInput): this {
    this.addVectorDistanceOrder(column, this.vectorBinding(column, vector));

    return this;
  }

  /**
   * Add a group by clause
   */
  groupBy(...columns: string[]): this {
    this._groups.push(...columns);
    return this;
  }

  /**
   * Add a having clause
   */
  having(column: string, operator?: string, value?: any): this {
    if (arguments.length === 2) {
      value = operator;
      operator = '=';
    }

    this._havings.push({ column, operator: operator as string, value });

    if (value !== undefined) {
      this.addBinding(value, 'having');
    }

    return this;
  }

  /**
   * Set the limit
   */
  limit(value: number): this {
    this._limit = value;
    return this;
  }

  /**
   * Alias for limit
   */
  take(value: number): this {
    return this.limit(value);
  }

  /**
   * Set the offset
   */
  offset(value: number): this {
    this._offset = value;
    return this;
  }

  /**
   * Alias for offset
   */
  skip(value: number): this {
    return this.offset(value);
  }

  /**
   * Set the limit and offset for a given page
   * Laravel: Builder::forPage()
   */
  forPage(page: number, perPage: number = 15): this {
    const offset = (Math.max(page, 1) - 1) * perPage;

    return this.offset(offset).limit(perPage);
  }

  /**
   * Constrain the query to the next page of results after a given ID
   *
   * Keyset paging: the window moves by the last id seen rather than by a row
   * offset, so rows inserted below the cursor while the walk runs can never
   * shift the next page out from under it.
   * Laravel: Builder::forPageAfterId()
   */
  forPageAfterId(perPage: number = 15, lastId: any = null, column: string = 'id'): this {
    this._orders = this.removeExistingOrdersFor(column);

    if (lastId !== null && lastId !== undefined) {
      this.where(column, '>', lastId);
    }

    return this.orderBy(column, 'asc').limit(perPage);
  }

  /**
   * Constrain the query to the previous page of results before a given ID
   * Laravel: Builder::forPageBeforeId()
   */
  forPageBeforeId(perPage: number = 15, lastId: any = null, column: string = 'id'): this {
    this._orders = this.removeExistingOrdersFor(column);

    if (lastId !== null && lastId !== undefined) {
      this.where(column, '<', lastId);
    }

    return this.orderBy(column, 'desc').limit(perPage);
  }

  /**
   * Orders that do not name the paging column: a competing order on that very
   * column would decide the page boundary twice, so it has to go. A qualified
   * spelling of the same column (`users.id` and `id`) is the same order too.
   */
  protected removeExistingOrdersFor(column: string): OrderByClause[] {
    return this._orders.filter(
      (order) => typeof order.column !== 'string' || (order.column !== column && !order.column.endsWith(`.${column}`))
    );
  }

  /**
   * Lock the selected rows for an update statement
   * Laravel: Builder::lockForUpdate()
   */
  lockForUpdate(): this {
    this._lock = 'update';
    return this;
  }

  /**
   * Share-lock the selected rows
   * Laravel: Builder::sharedLock()
   */
  sharedLock(): this {
    this._lock = 'share';
    return this;
  }

  /**
   * Run this statement against the write connection
   *
   * Orchestr connections have one handle per configuration, so the flag rides
   * along with the state for resolvers that do split read and write handles;
   * it never changes the compiled statement.
   * Laravel: Builder::useWritePdo()
   */
  useWritePdo(): this {
    this._useWritePdo = true;
    return this;
  }

  /**
   * Get the current order-by clauses of the query
   */
  getOrderings(): OrderByClause[] {
    return [...this._orders];
  }

  /**
   * Clear the query's orders, optionally ordering by one fresh column
   * Laravel: Builder::reorder()
   */
  reorder(column?: string, direction: OrderDirection = 'asc'): this {
    this._orders = [];

    if (column !== undefined && column !== null) {
      this.orderBy(column, direction);
    }

    return this;
  }

  /**
   * Get all records
   */
  async get(): Promise<T[]> {
    await this.resolveVectors();

    const sql = this.toSql();
    const results = await this.adapter.select<T>(sql, this.getBindings());
    return results;
  }

  /**
   * Lazily stream the results as a LazyCollection
   *
   * The rows are paged through the same clone-and-forPage path `chunk()` uses,
   * but only one page is in memory at a time and the next page is never
   * queried until the consumer pulls past the current one - so taking a few
   * values off the front never loads the full result set.
   *
   * Consume it with `for await`, `allAsync()`, `collectAsync()`, `eachAsync()`,
   * `takeAsync()`, `mapAsync()` or `filterAsync()`.
   * Laravel: Builder::lazy()
   */
  lazy(size = 1024): LazyCollection<T> {
    const pageSize = Math.max(Math.trunc(size) || 0, 1);
    const self = this;

    return LazyCollection.fromAsync(async function* (): AsyncGenerator<T> {
      let page = 1;

      while (true) {
        const results = await self.clone().forPage(page, pageSize).get();

        if (results.length === 0) {
          return;
        }

        for (const result of results) {
          yield result;
        }

        if (results.length < pageSize) {
          return;
        }

        page++;
      }
    });
  }

  /**
   * Get the first record
   */
  async first(): Promise<T | null> {
    const results = await this.limit(1).get();
    return results[0] || null;
  }

  /**
   * Find a record by ID
   */
  async find(id: any): Promise<T | null> {
    return this.where('id', '=', id).first();
  }

  /**
   * Get a single column's value
   */
  async value(column: string): Promise<any> {
    const result = await this.select(column).first();
    return result ? (result as any)[column] : null;
  }

  /**
   * Get an array of column values
   */
  async pluck(column: string): Promise<any[]> {
    const results = await this.select(column).get();
    return results.map((row) => (row as any)[column]);
  }

  /**
   * Determine if any rows exist
   */
  async exists(): Promise<boolean> {
    const count = await this.count();
    return count > 0;
  }

  /**
   * Get the count of records
   */
  async count(column: string = '*'): Promise<number> {
    return this.aggregate('COUNT', column);
  }

  /**
   * Get the maximum value of a column
   */
  async max(column: string): Promise<number | null> {
    return this.aggregate('MAX', column);
  }

  /**
   * Get the minimum value of a column
   */
  async min(column: string): Promise<number | null> {
    return this.aggregate('MIN', column);
  }

  /**
   * Get the average value of a column
   */
  async avg(column: string): Promise<number | null> {
    return this.aggregate('AVG', column);
  }

  /**
   * Get the sum of a column's values
   */
  async sum(column: string): Promise<number> {
    return this.aggregate('SUM', column) || 0;
  }

  /**
   * Execute an aggregate function
   *
   * The aggregate expression and the bindings it joins are transient, so the
   * query the caller built is left exactly as it was.
   */
  protected async aggregate(func: string, column: string): Promise<any> {
    const previousColumns = [...this._columns];
    const previousSelectBindings = this._bindings.select.slice();

    this.selectRaw(this.grammar.compileAggregate(func, column));

    const result = await this.first();

    this._columns = previousColumns;
    this.setBindings(previousSelectBindings, 'select');

    return result ? (result as any)['aggregate'] : null;
  }

  /**
   * Insert a new record
   */
  insert(values: Record<string, any> | Record<string, any>[]): Promise<boolean> & {
    returning(columns?: string | string[], key?: string): Promise<any | any[]>;
  } {
    const returningFn = (columns?: string | string[], key?: string) => this.insertReturning(values, columns, key);
    const exec = () => this.executeInsert(values);
    const chain: any = {
      returning: returningFn,
      then: (onfulfilled: any, onrejected: any) => exec().then(onfulfilled, onrejected),
      catch: (onrejected: any) => exec().catch(onrejected),
      finally: (onfinally: any) => exec().finally(onfinally),
    };
    return chain as Promise<boolean> & { returning: typeof returningFn };
  }

  /**
   * Run a plain insert, with no rows handed back
   */
  protected async executeInsert(values: Record<string, any> | Record<string, any>[]): Promise<boolean> {
    if (!this._table) {
      throw new Error('Cannot insert without specifying a table');
    }

    const records = Array.isArray(values) ? values : [values];
    if (records.length === 0) {
      return true;
    }

    const sql = this.grammar.compileInsert(this.toQueryState(), records);
    await this.adapter.insert(sql, this.insertBindings(records));
    return true;
  }

  /**
   * Specify returning columns for insert/update operations
   */
  returning(columns?: string | string[]): this {
    if (!columns) {
      this._returning = ['*'];
    } else if (Array.isArray(columns)) {
      this._returning = columns;
    } else {
      this._returning = [columns];
    }
    return this;
  }

  /**
   * Insert and return selected columns
   * - Single insert: returns one row (object)
   * - Bulk insert: returns array of rows
   * - Drivers without RETURNING (e.g., MySQL) need the key column to read the row back
   */
  async insertReturning(
    values: Record<string, any> | Record<string, any>[],
    columns?: string | string[],
    key?: string
  ): Promise<any | any[]> {
    if (!this._table) {
      throw new Error('Cannot insert without specifying a table');
    }

    const records = Array.isArray(values) ? values : [values];
    if (records.length === 0) {
      return Array.isArray(values) ? [] : null;
    }

    const returning = this.resolveReturningColumns(columns);

    if (this.grammar.supportsReturning()) {
      try {
        const sql = this.grammar.compileInsertReturning(this.toQueryState(), records, returning);
        const rows = await this.adapter.select<any>(sql, this.insertBindings(records));

        this._returning = undefined;

        return records.length === 1 ? (rows[0] ?? null) : rows;
      } catch (error) {
        // A RETURNING-capable driver that still reports a generated key can
        // recover by inserting plainly and reading the row back.
        if (this.grammar.usesLastInsertId()) {
          return await this.insertAndReadBack(records, returning, key);
        }

        throw error;
      }
    }

    return await this.insertAndReadBack(records, returning, key);
  }

  /**
   * Insert without a RETURNING clause and read a single row back by its
   * generated key. Used for MySQL and for SQLite builds older than 3.35.
   */
  protected async insertAndReadBack(records: Record<string, any>[], returning: string[], key?: string): Promise<any> {
    const sql = this.grammar.compileInsert(this.toQueryState(), records);
    const generatedKey = await this.adapter.insert(sql, this.insertBindings(records));

    this._returning = undefined;

    if (records.length > 1) {
      throw new Error(
        'returning() is not supported for bulk inserts on this driver. Insert succeeded without returning rows.'
      );
    }

    if (!key) {
      throw new Error(
        'Cannot return the inserted row: this driver has no RETURNING support and no key column was configured. ' +
          'Pass the generated key column, e.g. insert(values).returning(["id"], "id") or insertGetId(values).'
      );
    }

    // The driver handed back no generated key, so there is nothing to look the
    // row up by; report the insert as done without a row rather than guessing.
    if (generatedKey === undefined || generatedKey === null) {
      return null;
    }

    const row = await new Builder<any>(this.adapter, this.grammar)
      .from(this._table as string)
      .select(...returning)
      .where(key, '=', generatedKey)
      .first();

    return row ?? null;
  }

  /**
   * Resolve the columns a returning() call asks for, defaulting to `*`.
   */
  protected resolveReturningColumns(columns?: string | string[]): string[] {
    if (columns === undefined) {
      return this._returning && this._returning.length > 0 ? this._returning : ['*'];
    }

    return Array.isArray(columns) ? columns : [columns];
  }

  /**
   * Insert a new record and get the ID
   *
   * The way the key is read back is a dialect detail: SQLite uses
   * `lastInsertRowid`, MySQL uses `insertId` (both from the driver result),
   * PostgreSQL asks for it with `RETURNING`. `sequence` names the key column so
   * no column name is assumed.
   */
  async insertGetId(values: Record<string, any>, sequence?: string): Promise<any> {
    if (!this._table) {
      throw new Error('Cannot insert without specifying a table');
    }

    if (Array.isArray(values)) {
      throw new Error('Cannot get the insert ID for more than one record');
    }

    const columns = Object.keys(values);

    if (columns.length === 0) {
      throw new Error('Cannot insert a record without any columns');
    }

    const sql = this.grammar.compileInsertGetId(this.toQueryState(), values, sequence);
    const bindings = columns.map((column) => values[column]);

    if (this.grammar.usesLastInsertId()) {
      return await this.adapter.insert(sql, bindings);
    }

    const rows = await this.adapter.select<any>(sql, bindings);
    const key = this.grammar.generatedKeyColumn(this.toQueryState(), sequence);

    return rows.length > 0 ? (rows[0][key] ?? null) : null;
  }

  /**
   * Update records
   *
   * The set bindings come first, then the where bindings: the order the
   * compiled statement puts its placeholders in.
   */
  async update(values: Record<string, any>): Promise<number> {
    if (!this._table) {
      throw new Error('Cannot update without specifying a table');
    }

    await this.resolveVectors();

    const sql = this.grammar.compileUpdate(this.toQueryState(), values);
    const bindings = [...Object.values(values), ...this.getBindingsFor(['where'])];

    return await this.adapter.update(sql, bindings);
  }

  /**
   * Delete records
   */
  async delete(): Promise<number> {
    if (!this._table) {
      throw new Error('Cannot delete without specifying a table');
    }

    await this.resolveVectors();

    const sql = this.grammar.compileDelete(this.toQueryState());

    return await this.adapter.delete(sql, this.getBindingsFor(['where']));
  }

  /**
   * Increment a column's value on every matching row
   *
   * The statement adjusts the stored value itself, so the binding order is the
   * amount, then any `extra` columns, then the where clauses: the order the
   * compiled placeholders appear in. Laravel: Query\Builder::increment()
   */
  async increment(column: string, amount: number = 1, extra: Record<string, any> = {}): Promise<number> {
    return this.incrementOrDecrement(column, amount, extra, false);
  }

  /**
   * Decrement a column's value on every matching row
   */
  async decrement(column: string, amount: number = 1, extra: Record<string, any> = {}): Promise<number> {
    return this.incrementOrDecrement(column, amount, extra, true);
  }

  /**
   * The shared increment/decrement statement: one statement, and the operator
   * is all that differs.
   */
  protected async incrementOrDecrement(
    column: string,
    amount: number,
    extra: Record<string, any>,
    decrement: boolean
  ): Promise<number> {
    if (!this._table) {
      throw new Error('Cannot increment or decrement without specifying a table');
    }

    await this.resolveVectors();

    const sql = this.grammar.compileIncrement(this.toQueryState(), column, extra, decrement);
    const bindings = [amount, ...Object.values(extra), ...this.getBindingsFor(['where'])];

    return await this.adapter.update(sql, bindings);
  }

  /**
   * Add the given amounts to the given columns of every matching row
   *
   * Each column moves against its own stored value (`votes = votes + ?`) and
   * all of them move in one statement, so a set of counters is raised or
   * lowered atomically rather than column by column.
   * Laravel: Query\Builder::incrementEach()
   */
  async incrementEach(columns: Record<string, number | string>, extra: Record<string, any> = {}): Promise<number> {
    return this.incrementOrDecrementEach(columns, extra, false);
  }

  /**
   * Subtract the given amounts from the given columns of every matching row
   * Laravel: Query\Builder::decrementEach()
   */
  async decrementEach(columns: Record<string, number | string>, extra: Record<string, any> = {}): Promise<number> {
    return this.incrementOrDecrementEach(columns, extra, true);
  }

  /**
   * The shared multi-column increment/decrement: one statement per walk, the
   * arithmetic operator as the only difference - the single-column method's
   * rule stretched to a whole map.
   */
  protected async incrementOrDecrementEach(
    columns: Record<string, number | string>,
    extra: Record<string, any>,
    decrement: boolean
  ): Promise<number> {
    if (!this._table) {
      throw new Error('Cannot increment or decrement without specifying a table');
    }

    const word = decrement ? 'decrement' : 'increment';
    const entries = Object.entries(columns);

    if (entries.length > 0 && entries.every(([column]) => /^\d+$/.test(column))) {
      throw new Error(`Non-associative array passed to ${word}Each method.`);
    }

    const amounts = entries.map(([column, amount]) => {
      const numeric = typeof amount === 'string' && amount.trim() !== '' ? Number(amount) : amount;

      if (typeof numeric !== 'number' || !Number.isFinite(numeric)) {
        throw new Error(`Non-numeric value passed as ${word} amount for column: '${column}'.`);
      }

      return numeric;
    });

    await this.resolveVectors();

    const sql = this.grammar.compileIncrementEach(
      this.toQueryState(),
      entries.map(([column]) => column),
      extra,
      decrement
    );
    const bindings = [...amounts, ...Object.values(extra), ...this.getBindingsFor(['where'])];

    return await this.adapter.update(sql, bindings);
  }

  /**
   * Insert new records, or update the ones the unique index already holds
   *
   * One statement carries the whole write: rows with the index free insert,
   * rows that collide refresh the columns the caller names, and the driver's
   * affected count answers how many rows moved. Every value is bound - only
   * grammar-owned identifiers reach the statement text.
   * Laravel: Query\Builder::upsert()
   */
  async upsert(
    values: Record<string, any> | Record<string, any>[],
    uniqueBy: string | string[],
    update?: string[] | Record<string, any> | UpsertEntry[]
  ): Promise<number> {
    if (!this._table) {
      throw new Error('Cannot upsert without specifying a table');
    }

    const uniqueColumns = Array.isArray(uniqueBy) ? uniqueBy : [uniqueBy];

    if (uniqueColumns.length === 0) {
      throw new Error('The unique columns must not be empty.');
    }

    const records = this.recordsInColumnOrder(values);

    if (records.length === 0) {
      return 0;
    }

    // An explicitly empty update list means "insert what is new and leave the
    // rest alone" - the rows go in, but a conflict never rewrites anything.
    if (update !== undefined && update !== null && upsertEntries(update).length === 0) {
      return (await this.insert(records)) ? 1 : 0;
    }

    const updateEntries =
      update === undefined || update === null
        ? Object.keys(records[0]).map((column): UpsertEntry => [column, undefined])
        : upsertEntries(update);

    await this.resolveVectors();

    const sql = this.grammar.compileUpsert(this.toQueryState(), records, uniqueColumns, updateEntries);
    const bindings = [
      ...this.insertBindings(records),
      ...updateEntries.filter(([, value]) => value !== undefined).map(([, value]) => value),
    ];

    return await this.adapter.update(sql, bindings);
  }

  /**
   * Insert new records, skipping the rows a unique index refuses
   * Laravel: Query\Builder::insertOrIgnore()
   */
  async insertOrIgnore(values: Record<string, any> | Record<string, any>[]): Promise<number> {
    if (!this._table) {
      throw new Error('Cannot insert without specifying a table');
    }

    const records = Array.isArray(values) ? values : [values];

    if (records.length === 0) {
      return 0;
    }

    const sql = this.grammar.compileInsertOrIgnore(this.toQueryState(), records);

    return await this.adapter.update(sql, this.insertBindings(records));
  }

  /**
   * Insert new records without failing on conflicts, handing the written rows
   * back
   *
   * The rows come through `RETURNING` so the caller can tell an insert from a
   * skip: an empty result means the index refused the row, and the model never
   * pretends to hold a key it did not get.
   * Laravel: Query\Builder::insertOrIgnoreReturning()
   */
  async insertOrIgnoreReturning(
    values: Record<string, any> | Record<string, any>[],
    columns?: string | string[],
    uniqueBy?: string | string[] | null
  ): Promise<any[]> {
    if (!this._table) {
      throw new Error('Cannot insert without specifying a table');
    }

    const records = Array.isArray(values) ? values : [values];

    if (records.length === 0) {
      return [];
    }

    let uniqueColumns: string[] | undefined;

    if (uniqueBy !== undefined && uniqueBy !== null) {
      uniqueColumns = Array.isArray(uniqueBy) ? uniqueBy : [uniqueBy];

      if (uniqueColumns.length === 0) {
        throw new Error('The unique columns must not be empty.');
      }
    }

    const returning = this.resolveReturningColumns(columns);
    const sql = this.grammar.compileInsertOrIgnoreReturning(this.toQueryState(), records, returning, uniqueColumns);

    return await this.adapter.select(sql, this.insertBindings(records));
  }

  /**
   * Insert the row the attributes describe, or update the rows they match
   *
   * The attribute pairs double as the search and the seed: they constrain the
   * lookup, they go into a row that turns out to be missing, and the values
   * name what an existing row is refreshed with. The caller's builder keeps the
   * where clauses either way, so the rows the lookup found are the rows the
   * write touches.
   * Laravel: Query\Builder::updateOrInsert()
   */
  async updateOrInsert(
    attributes: Record<string, any>,
    values: Record<string, any> | ((exists: boolean) => Record<string, any> | Promise<Record<string, any>>) = {}
  ): Promise<boolean> {
    for (const [column, value] of Object.entries(attributes)) {
      this.where(column, '=', value);
    }

    const exists = await this.exists();
    const resolved = typeof values === 'function' ? await values(exists) : values;

    if (!exists) {
      return await this.insert({ ...attributes, ...resolved });
    }

    if (Object.keys(resolved).length === 0) {
      return true;
    }

    return (await this.limit(1).update(resolved)) > 0;
  }

  /**
   * The records an upsert writes, each column list sorted into key order
   *
   * Laravel's `upsert()` sorts every row's keys before compiling: one column
   * list is drawn for the whole batch, and each row's values have to sit in the
   * order the statement names its columns in.
   */
  protected recordsInColumnOrder(values: Record<string, any> | Record<string, any>[]): Record<string, any>[] {
    const records = Array.isArray(values) ? values : [values];

    return records.map((record) =>
      Object.fromEntries(Object.entries(record).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
    );
  }

  /**
   * Truncate the table
   */
  async truncate(): Promise<void> {
    if (!this._table) {
      throw new Error('Cannot truncate without specifying a table');
    }

    await this.adapter.query(this.grammar.compileTruncate(this.toQueryState()));
  }

  /**
   * Get the SQL query string
   */
  toSql(): string {
    return this.grammar.compileSelect(this.toQueryState());
  }

  /**
   * Get the query with its bindings interpolated in, for debugging only.
   *
   * The interpolated statement is never executed: `toSql()` plus
   * `getBindings()` remain the parameterized pair passed to the driver.
   */
  toRawSql(): string {
    return this.grammar.substituteBindings(this.toSql(), this.getBindings());
  }

  /**
   * Get the bindings for the query, flattened in SQL clause order
   */
  getBindings(): any[] {
    this.ensureVectorsResolved();

    return this.getBindingsFor(BINDING_ORDER);
  }

  /**
   * Get the bindings of the given clauses, each in declaration order
   */
  protected getBindingsFor(clauses: BindingClause[]): any[] {
    return clauses.flatMap((clause) => this._bindings[clause]);
  }

  /**
   * Get the bindings grouped by clause. The groups are what keeps raw select,
   * where and having bindings in the order the compiled statement needs them.
   */
  getRawBindings(): Record<BindingClause, any[]> {
    return {
      select: [...this._bindings.select],
      join: [...this._bindings.join],
      where: [...this._bindings.where],
      having: [...this._bindings.having],
      order: [...this._bindings.order],
    };
  }

  /**
   * Replace the bindings of a single clause
   */
  protected setBindings(values: any[], clause: BindingClause): void {
    this._bindings[clause] = [...values];
  }

  /**
   * Add a binding for a clause. Callers declare which clause a value belongs to
   * so the flattened order always matches the compiled statement.
   */
  protected addBinding(value: any, clause: BindingClause): void {
    this._bindings[clause].push(value);
  }

  /**
   * Add several bindings for a clause, preserving their order
   */
  protected addBindings(values: any[], clause: BindingClause): void {
    this._bindings[clause].push(...values);
  }

  /**
   * The state the grammar compiles from. Column and binding arrays are handed
   * over by reference because grammars only read them.
   */
  protected toQueryState(): QueryState {
    return {
      table: this._table,
      columns: this._columns,
      distinct: this._distinct,
      joins: this._joins,
      wheres: this._wheres,
      groups: this._groups,
      havings: this._havings,
      orders: this._orders,
      limit: this._limit,
      offset: this._offset,
      returning: this._returning,
      lock: this._lock,
    };
  }

  /**
   * Add a where clause and the bindings its operator expects
   */
  protected addWhereClause(boolean: 'and' | 'or', column: string, operator: string, value?: any): this {
    this._wheres.push({ column, operator, value, boolean });

    if (isListOperator(operator)) {
      this.addBindings(this.listValues(value, operator), 'where');
    } else if (value !== undefined && !this.isNullOperator(operator)) {
      this.addBinding(value, 'where');
    }

    return this;
  }

  /**
   * Normalise the `where(column, value)` and null-check shorthand forms into a
   * clause plus the bindings that clause needs.
   */
  protected addWhere(boolean: 'and' | 'or', column: string, operator: any, value: any, argCount: number): this {
    // Handle where(column, value) syntax
    if (argCount === 2) {
      value = operator;
      operator = '=';
    }

    if (this.isNullOperator(operator)) {
      this._wheres.push({ column, operator, value: null, boolean });
      return this;
    }

    return this.addWhereClause(boolean, column, operator, value);
  }

  /**
   * Whether an operator checks for NULL instead of binding a value
   */
  protected isNullOperator(operator: any): boolean {
    return operator === 'is null' || operator === 'is not null';
  }

  /**
   * The values a list operator (`in`, `between`) binds
   */
  protected listValues(value: any, operator: string): any[] {
    if (!Array.isArray(value)) {
      throw new Error(`The "${operator}" operator expects an array of values.`);
    }

    return value;
  }

  /**
   * Add a join clause
   */
  protected addJoin(type: JoinType, table: string, first: string, operator: string, second?: string): this {
    this._joins.push({ type, table, first, operator, second });
    return this;
  }

  /**
   * The bindings an insert of these records needs, column by column
   */
  protected insertBindings(records: Record<string, any>[]): any[] {
    const columns = Object.keys(records[0]);
    return records.flatMap((record) => columns.map((column) => record[column]));
  }

  // -------------------------------------------------------------------------
  // Vector internals
  // -------------------------------------------------------------------------

  /**
   * Turn a vector input into the parameter its clause binds.
   *
   * The grammar is asked before anything else, so a prompt never spends an
   * embedding call on a driver that will reject the query; number arrays and
   * collections are validated straight away, and strings go through the bound
   * `EmbeddingResolver`. A resolver that needs the event loop leaves a sentinel
   * in the bindings until `resolveVectors()` settles it.
   */
  protected vectorBinding(column: string, vector: VectorInput): VectorBinding {
    this.ensureVectorSupport();

    if (typeof vector === 'string') {
      return this.embedPrompt(vector);
    }

    return vectorParameter(vector, `vector for column [${column}]`);
  }

  /**
   * The compiled `<column> distance ?` fragment, guarded so an unsupported
   * driver fails before it could emit invalid SQL.
   */
  protected vectorDistanceExpression(column: string): string {
    this.ensureVectorSupport();

    return this.grammar.compileVectorDistanceExpression(column);
  }

  /**
   * Fail unless the grammar can compare a column against a bound vector.
   */
  protected ensureVectorSupport(): void {
    if (!this.grammar.supportsVectorDistance()) {
      throw new Error('Vector distance queries are only supported by Postgres and MariaDB.');
    }
  }

  /**
   * Add a `distance <= ?` where clause for an already-prepared vector binding.
   */
  protected addVectorDistanceWhere(
    column: string,
    binding: VectorBinding,
    maxDistance: number,
    boolean: 'and' | 'or' = 'and'
  ): this {
    return this.whereRaw(`${this.vectorDistanceExpression(column)} <= ?`, [binding, maxDistance], boolean);
  }

  /**
   * Add an ascending order-by for an already-prepared vector binding.
   * `whereVectorSimilarTo()` runs both clauses off one embedding with these
   * two helpers, which is why the binding is passed in rather than re-parsed.
   */
  protected addVectorDistanceOrder(column: string, binding: VectorBinding): void {
    this.addBinding(binding, 'order');
    this._orders.push({ column: new Expression(this.vectorDistanceExpression(column)), direction: 'asc' });
  }

  /**
   * Validate a distance bound before it reaches the statement.
   */
  protected finiteNumber(value: number, label: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Invalid ${label} value [${String(value)}]: expected a finite number.`);
    }

    return value;
  }

  /**
   * Ask the container's embedding resolver for a prompt's vector.
   *
   * No bound resolver - or one that hands back something that is neither an
   * array nor a promise - fails with a message that says what to bind, rather
   * than pretending the framework can embed text itself.
   */
  protected embedPrompt(text: string): VectorBinding {
    const app = getGlobalApp();
    let resolver: EmbeddingResolver | undefined;

    if (app && app.bound(EMBEDDING_RESOLVER_BINDING)) {
      resolver = app.make<EmbeddingResolver>(EMBEDDING_RESOLVER_BINDING);
    }

    if (!resolver || typeof resolver.toEmbedding !== 'function') {
      throw new Error(
        `Cannot embed the prompt [${text}]: no embedding resolver is bound to the container. ` +
          `Bind an EmbeddingResolver implementation (app.singleton('${EMBEDDING_RESOLVER_BINDING}', ` +
          '() => new MyEmbeddingResolver())) or pass a numeric vector to the query method instead.'
      );
    }

    const result = resolver.toEmbedding(text);
    const resolution = result as unknown;

    if (resolution !== null && typeof (resolution as { then?: unknown }).then === 'function') {
      return new PendingVectorBinding(new PendingEmbedding(text, Promise.resolve(resolution as Promise<unknown>)));
    }

    return vectorParameter(result, `embedding for prompt [${text}]`);
  }

  /**
   * Await any prompt embeddings the query is still waiting on and replace their
   * sentinels in the bindings.
   *
   * Every execution path runs this first, so a sentinel can never reach the
   * driver; calling it directly lets a caller inspect `getBindings()` without
   * executing the query. One resolver call settles every clause sharing the
   * prompt, including on builders cloned from this one.
   */
  async resolveVectors(): Promise<this> {
    const pendings = new Set<PendingEmbedding>();

    for (const clause of BINDING_ORDER) {
      for (const binding of this._bindings[clause]) {
        if (binding instanceof PendingVectorBinding) {
          pendings.add(binding.pending);
        }
      }
    }

    if (pendings.size === 0) {
      return this;
    }

    await Promise.all(Array.from(pendings, (pending) => pending.settle()));

    for (const clause of BINDING_ORDER) {
      const group = this._bindings[clause];

      for (let index = 0; index < group.length; index += 1) {
        const binding = group[index];

        if (binding instanceof PendingVectorBinding) {
          group[index] = binding.pending.value;
        }
      }
    }

    return this;
  }

  /**
   * Refuse to hand out bindings while any vector clause still waits on its
   * embedding: the flattened list is exactly what reaches the driver, so an
   * unresolved sentinel must never appear in it.
   */
  protected ensureVectorsResolved(): void {
    for (const clause of BINDING_ORDER) {
      if (this._bindings[clause].some((binding) => binding instanceof PendingVectorBinding)) {
        throw new Error(
          'This query still has string-vector clauses waiting on the embedding resolver. ' +
            'Await resolveVectors() - or run the query, which resolves them first - before reading bindings.'
        );
      }
    }
  }

  /**
   * Clone the query builder
   */
  clone(): Builder<T> {
    const cloned = new Builder<T>(this.adapter, this.grammar);
    this.copyStateInto(cloned);
    return cloned;
  }

  /**
   * Copy this builder's state into another one. Subclasses use it to clone
   * without reaching into each other's private fields.
   */
  protected copyStateInto(cloned: Builder<T>): void {
    cloned._columns = [...this._columns];
    cloned._distinct = this._distinct;
    cloned._table = this._table;
    cloned._wheres = [...this._wheres];
    cloned._joins = [...this._joins];
    cloned._orders = [...this._orders];
    cloned._groups = [...this._groups];
    cloned._havings = [...this._havings];
    cloned._limit = this._limit;
    cloned._offset = this._offset;
    cloned._returning = this._returning ? [...this._returning] : undefined;
    cloned._lock = this._lock;
    cloned._useWritePdo = this._useWritePdo;
    cloned._bindings = this.getRawBindings();
  }
}
