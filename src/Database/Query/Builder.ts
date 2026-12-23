/**
 * Query Builder
 *
 * Fluent query builder for constructing database queries.
 *
 * The builder owns query state and the fluent API only. Compiling that state
 * into SQL is the grammar's job, so a new driver means a new grammar, not a new
 * branch in here. Bindings are collected per clause (`select`, `join`, `where`,
 * `group`, `having`, `order`, `union`, `unionOrder`) and flattened in SQL
 * order, which keeps raw expressions, sub-selects and every where family bound
 * in the order they appear in the statement.
 */

import { DatabaseAdapter } from '@/Database/Contracts/DatabaseAdapter';
import { EMBEDDING_RESOLVER_BINDING, EmbeddingResolver } from '@/Database/Contracts/EmbeddingResolver';
import {
  Arrayable,
  DateWhereType,
  FullTextOptions,
  IndexHint,
  JoinType,
  LockMode,
  QueryBuilderInterface,
  SubSelect,
  UnionClause,
  VectorInput,
  WhereOperator,
  OrderDirection,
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
export type { BindingClause } from '@/Database/Contracts/QueryBuilderInterface';
import type { BindingClause } from '@/Database/Contracts/QueryBuilderInterface';

/**
 * The callback form of a nested where group.
 */
type WhereCallback = (query: Builder) => void;

/**
 * A sub-select argument: an already-built query, anything that hands over SQL
 * and bindings, or the raw SQL itself.
 */
type SubSelectInput = SubSelect | string | ((query: Builder) => void);

/**
 * What the debug halting helpers raise in place of Laravel's `dd()` process
 * exit: a library cannot exit the process from a query call without taking
 * every open handle down with it, so execution stops by unwinding instead.
 */
export class QueryHaltedAfterDump extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueryHaltedAfterDump';
  }
}

/**
 * Order the binding groups are flattened in: the order the clauses appear in
 * the compiled statement.
 */
const BINDING_ORDER: BindingClause[] = ['select', 'join', 'where', 'group', 'having', 'order', 'union', 'unionOrder'];

/**
 * Operators a clause accepts as its comparison. Anything else passed where an
 * operator belongs is treated as the value instead - the shorthand Laravel's
 * `where('a', 'b')` and `whereDate('a', 'b')` both rely on.
 */
const COMPARISON_OPERATORS = new Set([
  '=',
  '<',
  '>',
  '<=',
  '>=',
  '<>',
  '!=',
  'like',
  'not like',
  'ilike',
  'not ilike',
  'in',
  'not in',
  'between',
  'not between',
  'is null',
  'is not null',
]);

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

/**
 * Whether a value is a raw SQL expression the grammar passes through.
 */
function isExpressionValue(value: unknown): value is Expression {
  return (
    typeof value === 'object' && value !== null && typeof (value as { getValue?: unknown }).getValue === 'function'
  );
}

/**
 * The raw text of an expression or string.
 */
function expressionText(value: string | Expression): string {
  return isExpressionValue(value) ? value.getValue() : value;
}

export class Builder<T = any> implements QueryBuilderInterface<T> {
  protected _columns: (string | Expression)[] = ['*'];
  protected _distinct: boolean = false;
  protected _table?: string;
  protected _wheres: WhereClause[] = [];
  protected _joins: JoinClause[] = [];
  protected _orders: OrderByClause[] = [];
  protected _groups: (string | Expression)[] = [];
  protected _havings: HavingClause[] = [];
  protected _limit?: number;
  protected _offset?: number;
  protected _returning?: string[];
  protected _lock?: LockMode;
  protected _unions: UnionClause[] = [];
  protected _unionOrders: OrderByClause[] = [];
  protected _unionLimit?: number;
  protected _unionOffset?: number;
  protected _indexHint?: IndexHint;
  protected _useWritePdo: boolean = false;
  protected _bindings: Record<BindingClause, any[]> = {
    select: [],
    join: [],
    where: [],
    group: [],
    having: [],
    order: [],
    union: [],
    unionOrder: [],
  };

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
   * Select a sub-query as a named column
   *
   * The sub-select's bindings join the select group at the point the column is
   * added, which is where its placeholder lands in the statement.
   * Laravel: Query\Builder::selectSub()
   */
  selectSub(sub: SubSelectInput, as: string): this {
    const [sql, bindings] = this.createSub(sub);

    return this.selectRaw(`(${sql}) as ${this.grammar.wrap(as)}`, bindings);
  }

  /**
   * Select a raw expression under an alias
   *
   * Unlike `selectRaw`, the expression arrives as a value the grammar wraps
   * into the select list rather than as statement text with its own bindings.
   * Laravel: Query\Builder::selectExpression()
   */
  selectExpression(expression: string | Expression, as: string): this {
    return this.selectRaw(`(${expressionText(expression)}) as ${this.grammar.wrap(as)}`);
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
   * Tell the planner to run this query through one index
   * Laravel: Query\Builder::forceIndex()
   */
  forceIndex(index: string | string[]): this {
    return this.addIndexHint('force', index);
  }

  /**
   * Suggest an index to the planner
   * Laravel: Query\Builder::useIndex()
   */
  useIndex(index: string | string[]): this {
    return this.addIndexHint('use', index);
  }

  /**
   * Tell the planner to leave an index alone
   * Laravel: Query\Builder::ignoreIndex()
   */
  ignoreIndex(index: string | string[]): this {
    return this.addIndexHint('ignore', index);
  }

  protected addIndexHint(type: IndexHint['type'], index: string | string[]): this {
    const names = Array.isArray(index) ? index.map((name) => String(name).trim()) : [String(index).trim()];

    if (names.length === 0 || names.some((name) => name === '')) {
      throw new Error('An index hint needs at least one index name.');
    }

    this._indexHint = { type, index: names.join(', ') };

    return this;
  }

  /**
   * Add a basic where clause
   *
   * Beyond the `where(column, value)` shorthand, a callback opens a nested
   * group and a map adds one equality per entry.
   */
  where(
    column: string | Expression | Record<string, any> | WhereCallback,
    operator?: WhereOperator | any,
    value?: any,
    boolean: 'and' | 'or' = 'and'
  ): this {
    if (typeof column === 'function') {
      return this.whereNested(column as WhereCallback, boolean);
    }

    if (typeof column === 'object' && column !== null && !isExpressionValue(column)) {
      return this.addArrayOfWheres(column as Record<string, any>, boolean);
    }

    return this.addWhere(boolean, column as string | Expression, operator, value, arguments.length);
  }

  /**
   * Add an "or where" clause
   */
  orWhere(
    column: string | Expression | Record<string, any> | WhereCallback,
    operator?: WhereOperator | any,
    value?: any
  ): this {
    if (typeof column === 'function') {
      return this.whereNested(column as WhereCallback, 'or');
    }

    if (typeof column === 'object' && column !== null && !isExpressionValue(column)) {
      return this.addArrayOfWheres(column as Record<string, any>, 'or');
    }

    return this.addWhere('or', column as string | Expression, operator, value, arguments.length);
  }

  /**
   * Add a nested where group: `(a = ? OR b = ?)`
   * Laravel: Query\Builder::whereNested()
   */
  whereNested(callback: WhereCallback, boolean: 'and' | 'or' = 'and'): this {
    const nested = new Builder(this.adapter, this.grammar);
    callback(nested);

    return this.addNestedWhere(nested, boolean, false);
  }

  /**
   * Negate a clause, or a whole nested group
   *
   * `whereNot('a', '=', 1)` reads `NOT "a" = ?`; a callback reads
   * `NOT (group)` - the negated-group half of the where family.
   * Laravel: Query\Builder::whereNot()
   */
  whereNot(column: string | WhereCallback, operator?: any, value?: any, boolean: 'and' | 'or' = 'and'): this {
    if (typeof column === 'function') {
      const nested = new Builder(this.adapter, this.grammar);
      column(nested);

      return this.addNestedWhere(nested, boolean, true);
    }

    return this.addWhereNot(boolean, column, operator, value, arguments.length);
  }

  /**
   * Add an "or where" negated clause or group
   */
  orWhereNot(column: string | WhereCallback, operator?: any, value?: any): this {
    if (typeof column === 'function') {
      return this.whereNot(column, undefined, undefined, 'or');
    }

    return this.addWhereNot('or', column, operator, value, arguments.length);
  }

  /**
   * One negated clause: `NOT column op value`, with NULL compared through
   * `IS NOT NULL` the way a negated equality against NULL must be.
   */
  protected addWhereNot(boolean: 'and' | 'or', column: string, operator: any, value: any, argCount: number): this {
    if (argCount === 2) {
      value = operator;
      operator = '=';
    }

    if (value === null || value === undefined) {
      this._wheres.push({ column, operator: 'is not null', value: null, boolean });

      return this;
    }

    this._wheres.push({ column, operator, value, boolean, not: true });

    if (!isExpressionValue(value)) {
      this.addBinding(value, 'where');
    }

    return this;
  }

  /**
   * Require every one of the columns to match the comparison
   * Laravel: Query\Builder::whereAll()
   */
  whereAll(columns: string[], operator?: any, value?: any, boolean: 'and' | 'or' = 'and'): this {
    const [op, val] = this.prepareValueAndOperator(operator, value, arguments.length === 2);

    return this.addColumnsWhere(columns, op, val, boolean, false, 'and');
  }

  /**
   * Add an "or where" match-all group
   */
  orWhereAll(columns: string[], operator?: any, value?: any): this {
    const [op, val] = this.prepareValueAndOperator(operator, value, arguments.length === 2);

    return this.whereAll(columns, op, val, 'or');
  }

  /**
   * Require at least one of the columns to match the comparison
   * Laravel: Query\Builder::whereAny()
   */
  whereAny(columns: string[], operator?: any, value?: any, boolean: 'and' | 'or' = 'and'): this {
    const [op, val] = this.prepareValueAndOperator(operator, value, arguments.length === 2);

    return this.addColumnsWhere(columns, op, val, boolean, false, 'or');
  }

  /**
   * Add an "or where" match-any group
   */
  orWhereAny(columns: string[], operator?: any, value?: any): this {
    const [op, val] = this.prepareValueAndOperator(operator, value, arguments.length === 2);

    return this.whereAny(columns, op, val, 'or');
  }

  /**
   * Require none of the columns to match the comparison
   * Laravel: Query\Builder::whereNone()
   */
  whereNone(columns: string[], operator?: any, value?: any, boolean: 'and' | 'or' = 'and'): this {
    const [op, val] = this.prepareValueAndOperator(operator, value, arguments.length === 2);

    return this.addColumnsWhere(columns, op, val, boolean, true, 'or');
  }

  /**
   * Add an "or where" match-none group
   */
  orWhereNone(columns: string[], operator?: any, value?: any): this {
    const [op, val] = this.prepareValueAndOperator(operator, value, arguments.length === 2);

    return this.whereNone(columns, op, val, 'or');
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
   * Add an "or where not in" clause
   */
  orWhereNotIn(column: string, values: any[]): this {
    return this.whereNotIn(column, values, 'or');
  }

  /**
   * Add a where null clause
   */
  whereNull(column: string | string[], boolean: 'and' | 'or' = 'and'): this {
    for (const one of Array.isArray(column) ? column : [column]) {
      this._wheres.push({
        column: one,
        operator: 'is null',
        value: null,
        boolean,
      });
    }

    return this;
  }

  /**
   * Add a where not null clause
   */
  whereNotNull(column: string | string[], boolean: 'and' | 'or' = 'and'): this {
    for (const one of Array.isArray(column) ? column : [column]) {
      this._wheres.push({
        column: one,
        operator: 'is not null',
        value: null,
        boolean,
      });
    }

    return this;
  }

  /**
   * Add an "or where null" clause
   */
  orWhereNull(column: string): this {
    return this.whereNull(column, 'or');
  }

  /**
   * Add an "or where not null" clause
   */
  orWhereNotNull(column: string): this {
    return this.whereNotNull(column, 'or');
  }

  /**
   * Add a where between clause
   */
  whereBetween(column: string, values: [any, any], boolean: 'and' | 'or' = 'and', not: boolean = false): this {
    return this.addWhereClause(boolean, column, not ? 'not between' : 'between', values);
  }

  /**
   * Add a where not between clause
   */
  whereNotBetween(column: string, values: [any, any], boolean: 'and' | 'or' = 'and'): this {
    return this.whereBetween(column, values, boolean, true);
  }

  /**
   * Add an "or where between" clause
   */
  orWhereBetween(column: string, values: [any, any]): this {
    return this.whereBetween(column, values, 'or');
  }

  /**
   * Add an "or where not between" clause
   */
  orWhereNotBetween(column: string, values: [any, any]): this {
    return this.whereNotBetween(column, values, 'or');
  }

  /**
   * Require a column to fall between two other columns
   *
   * Nothing is bound: all three sides are identifiers the grammar wraps.
   * Laravel: Query\Builder::whereBetweenColumns()
   */
  whereBetweenColumns(
    column: string,
    values: [string, string],
    boolean: 'and' | 'or' = 'and',
    not: boolean = false
  ): this {
    this._wheres.push({
      column,
      operator: not ? 'not between columns' : 'between columns',
      value: null,
      boolean,
      range: values,
    });

    return this;
  }

  /**
   * Require a column to fall outside two other columns
   */
  whereNotBetweenColumns(column: string, values: [string, string], boolean: 'and' | 'or' = 'and'): this {
    return this.whereBetweenColumns(column, values, boolean, true);
  }

  /**
   * Add an "or where" clause comparing a column with two other columns
   */
  orWhereBetweenColumns(column: string, values: [string, string]): this {
    return this.whereBetweenColumns(column, values, 'or');
  }

  /**
   * Add an "or where" clause keeping a column outside two other columns
   */
  orWhereNotBetweenColumns(column: string, values: [string, string]): this {
    return this.whereBetweenColumns(column, values, 'or', true);
  }

  /**
   * Require a value to fall between two columns
   *
   * The mirror of `whereBetweenColumns()`: the value is the one binding, the
   * bounds are identifiers.
   * Laravel: Query\Builder::whereValueBetween()
   */
  whereValueBetween(value: any, columns: [string, string], boolean: 'and' | 'or' = 'and', not = false): this {
    this._wheres.push({
      column: '',
      operator: not ? 'value not between' : 'value between',
      value,
      boolean,
      range: columns,
    });

    if (!isExpressionValue(value)) {
      this.addBinding(value, 'where');
    }

    return this;
  }

  /**
   * Require a value to fall outside two columns
   */
  whereValueNotBetween(value: any, columns: [string, string], boolean: 'and' | 'or' = 'and'): this {
    return this.whereValueBetween(value, columns, boolean, true);
  }

  /**
   * Add an "or where" clause putting a value between two columns
   */
  orWhereValueBetween(value: any, columns: [string, string]): this {
    return this.whereValueBetween(value, columns, 'or');
  }

  /**
   * Add an "or where" clause putting a value outside two columns
   */
  orWhereValueNotBetween(value: any, columns: [string, string]): this {
    return this.whereValueBetween(value, columns, 'or', true);
  }

  /**
   * Add a like clause, case-sensitive or not
   *
   * What "case-sensitive" means is the grammar's call: `GLOB`, `LIKE BINARY`,
   * or the plain `LIKE` - and a dialect without a case-sensitive form throws
   * rather than quietly matching the wrong rows.
   * Laravel: Query\Builder::whereLike()
   */
  whereLike(
    column: string,
    value: any,
    caseSensitive: boolean = false,
    boolean: 'and' | 'or' = 'and',
    not = false
  ): this {
    this._wheres.push({
      column,
      operator: not ? 'not like' : 'like',
      value,
      boolean,
      caseSensitive,
    });

    if (!isExpressionValue(value)) {
      this.addBinding(this.grammar.prepareWhereLikeBinding(value, caseSensitive), 'where');
    }

    return this;
  }

  /**
   * Add an "or where" like clause
   */
  orWhereLike(column: string, value: any, caseSensitive: boolean = false): this {
    return this.whereLike(column, value, caseSensitive, 'or');
  }

  /**
   * Add a not-like clause, case-sensitive or not
   */
  whereNotLike(column: string, value: any, caseSensitive: boolean = false, boolean: 'and' | 'or' = 'and'): this {
    return this.whereLike(column, value, caseSensitive, boolean, true);
  }

  /**
   * Add an "or where" not-like clause
   */
  orWhereNotLike(column: string, value: any, caseSensitive: boolean = false): this {
    return this.whereNotLike(column, value, caseSensitive, 'or');
  }

  /**
   * Compare a column with a value without NULL ever failing the match
   *
   * `NULL IS NOT DISTINCT FROM NULL` is true where `=` would answer neither -
   * each grammar spells the comparison with its own operator.
   * Laravel: Query\Builder::whereNullSafeEquals()
   */
  whereNullSafeEquals(column: string, value: any, boolean: 'and' | 'or' = 'and'): this {
    this._wheres.push({ column, operator: 'null safe equals', value, boolean });

    if (!isExpressionValue(value)) {
      this.addBinding(value, 'where');
    }

    return this;
  }

  /**
   * Add an "or where" null-safe equality clause
   */
  orWhereNullSafeEquals(column: string, value: any): this {
    return this.whereNullSafeEquals(column, value, 'or');
  }

  /**
   * Add a where clause over an inlined list of integers
   *
   * The values are validated as integers and written into the statement, so a
   * long id list costs no bindings at all.
   * Laravel: Query\Builder::whereIntegerInRaw()
   */
  whereIntegerInRaw(column: string, values: any[], boolean: 'and' | 'or' = 'and', not = false): this {
    this._wheres.push({
      column,
      operator: not ? 'not in raw' : 'in raw',
      value: this.integerValues(values, not ? 'whereIntegerNotInRaw' : 'whereIntegerInRaw'),
      boolean,
    });

    return this;
  }

  /**
   * Add an "or where" integer-in-raw clause
   */
  orWhereIntegerInRaw(column: string, values: any[]): this {
    return this.whereIntegerInRaw(column, values, 'or');
  }

  /**
   * Add a where clause keeping the column off an inlined list of integers
   */
  whereIntegerNotInRaw(column: string, values: any[], boolean: 'and' | 'or' = 'and'): this {
    return this.whereIntegerInRaw(column, values, boolean, true);
  }

  /**
   * Add an "or where" integer-not-in-raw clause
   */
  orWhereIntegerNotInRaw(column: string, values: any[]): this {
    return this.whereIntegerNotInRaw(column, values, 'or');
  }

  /**
   * Compare a row of columns against a row of values
   *
   * `(a, b) = (1, 2)` as one clause, with every value bound in order.
   * Laravel: Query\Builder::whereRowValues()
   */
  whereRowValues(columns: string[], operator: string, values: any[], boolean: 'and' | 'or' = 'and'): this {
    if (columns.length !== values.length) {
      throw new Error('The number of columns must match the number of values');
    }

    if (!COMPARISON_OPERATORS.has(String(operator).trim().toLowerCase())) {
      throw new Error('Invalid operator passed to whereRowValues method.');
    }

    this._wheres.push({
      column: '',
      operator: 'row values',
      value: values,
      boolean,
      columns,
      comparison: operator,
    });

    this.addBindings(
      values.filter((value) => !isExpressionValue(value)),
      'where'
    );

    return this;
  }

  /**
   * Add an "or where" row-values clause
   */
  orWhereRowValues(columns: string[], operator: string, values: any[]): this {
    return this.whereRowValues(columns, operator, values, 'or');
  }

  /**
   * Compare a column's date part with a value
   * Laravel: Query\Builder::whereDate()
   */
  whereDate(column: string, operator?: any, value?: any, boolean: 'and' | 'or' = 'and'): this {
    return this.addDateWhere('date', column, operator, value, boolean, arguments.length);
  }

  /**
   * Add an "or where" date clause
   */
  orWhereDate(column: string, operator?: any, value?: any): this {
    return this.whereDate(column, operator, value, 'or');
  }

  /**
   * Compare a column's time part with a value
   */
  whereTime(column: string, operator?: any, value?: any, boolean: 'and' | 'or' = 'and'): this {
    return this.addDateWhere('time', column, operator, value, boolean, arguments.length);
  }

  /**
   * Add an "or where" time clause
   */
  orWhereTime(column: string, operator?: any, value?: any): this {
    return this.whereTime(column, operator, value, 'or');
  }

  /**
   * Compare a column's day of the month with a value
   */
  whereDay(column: string, operator?: any, value?: any, boolean: 'and' | 'or' = 'and'): this {
    return this.addDateWhere('day', column, operator, value, boolean, arguments.length);
  }

  /**
   * Add an "or where" day clause
   */
  orWhereDay(column: string, operator?: any, value?: any): this {
    return this.whereDay(column, operator, value, 'or');
  }

  /**
   * Compare a column's month with a value
   */
  whereMonth(column: string, operator?: any, value?: any, boolean: 'and' | 'or' = 'and'): this {
    return this.addDateWhere('month', column, operator, value, boolean, arguments.length);
  }

  /**
   * Add an "or where" month clause
   */
  orWhereMonth(column: string, operator?: any, value?: any): this {
    return this.whereMonth(column, operator, value, 'or');
  }

  /**
   * Compare a column's year with a value
   */
  whereYear(column: string, operator?: any, value?: any, boolean: 'and' | 'or' = 'and'): this {
    return this.addDateWhere('year', column, operator, value, boolean, arguments.length);
  }

  /**
   * Add an "or where" year clause
   */
  orWhereYear(column: string, operator?: any, value?: any): this {
    return this.whereYear(column, operator, value, 'or');
  }

  /**
   * Require a JSON column to contain a value
   *
   * The value is prepared the way the dialect's JSON functions want it; a
   * `column->path` target narrows the check to one document position.
   * Laravel: Query\Builder::whereJsonContains()
   */
  whereJsonContains(column: string, value: any, boolean: 'and' | 'or' = 'and', not = false): this {
    this._wheres.push({ column, operator: 'json contains', value, boolean, not });

    if (!isExpressionValue(value)) {
      this.addBinding(this.grammar.prepareBindingForJsonContains(value), 'where');
    }

    return this;
  }

  /**
   * Add an "or where" JSON-contains clause
   */
  orWhereJsonContains(column: string, value: any): this {
    return this.whereJsonContains(column, value, 'or');
  }

  /**
   * Require a JSON column not to contain a value
   */
  whereJsonDoesntContain(column: string, value: any, boolean: 'and' | 'or' = 'and'): this {
    return this.whereJsonContains(column, value, boolean, true);
  }

  /**
   * Add an "or where" JSON-does-not-contain clause
   */
  orWhereJsonDoesntContain(column: string, value: any): this {
    return this.whereJsonDoesntContain(column, value, 'or');
  }

  /**
   * Require a JSON column to share an element (or a scalar) with the given
   * value
   *
   * The value always travels as JSON text so the dialect's array comparison can
   * read it, whatever the driver calls its overlap check.
   * Laravel: Query\Builder::whereJsonOverlaps()
   */
  whereJsonOverlaps(column: string, value: any, boolean: 'and' | 'or' = 'and', not = false): this {
    this._wheres.push({ column, operator: 'json overlaps', value, boolean, not });

    if (!isExpressionValue(value)) {
      this.addBinding(JSON.stringify(value), 'where');
    }

    return this;
  }

  /**
   * Add an "or where" JSON-overlaps clause
   */
  orWhereJsonOverlaps(column: string, value: any): this {
    return this.whereJsonOverlaps(column, value, 'or');
  }

  /**
   * Require a JSON column to share nothing with the given value
   */
  whereJsonDoesntOverlap(column: string, value: any, boolean: 'and' | 'or' = 'and'): this {
    return this.whereJsonOverlaps(column, value, boolean, true);
  }

  /**
   * Add an "or where" JSON-does-not-overlap clause
   */
  orWhereJsonDoesntOverlap(column: string, value: any): this {
    return this.whereJsonDoesntOverlap(column, value, 'or');
  }

  /**
   * Require a JSON column to carry a key (or array index)
   *
   * Nothing is bound: the path lives inside the clause.
   * Laravel: Query\Builder::whereJsonContainsKey()
   */
  whereJsonContainsKey(column: string, boolean: 'and' | 'or' = 'and', not = false): this {
    this._wheres.push({ column, operator: 'json contains key', value: null, boolean, not });

    return this;
  }

  /**
   * Add an "or where" JSON-contains-key clause
   */
  orWhereJsonContainsKey(column: string): this {
    return this.whereJsonContainsKey(column, 'or');
  }

  /**
   * Require a JSON column to lack a key (or array index)
   */
  whereJsonDoesntContainKey(column: string, boolean: 'and' | 'or' = 'and'): this {
    return this.whereJsonContainsKey(column, boolean, true);
  }

  /**
   * Add an "or where" JSON-does-not-contain-key clause
   */
  orWhereJsonDoesntContainKey(column: string): this {
    return this.whereJsonDoesntContainKey(column, 'or');
  }

  /**
   * Compare the length of a JSON array with a number
   * Laravel: Query\Builder::whereJsonLength()
   */
  whereJsonLength(column: string, operator: any, value?: any, boolean: 'and' | 'or' = 'and'): this {
    let [op, val] = this.prepareValueAndOperator(operator, value, arguments.length === 2);

    if (!COMPARISON_OPERATORS.has(String(op).trim().toLowerCase())) {
      [val, op] = [op, '='];
    }

    const length = typeof val === 'number' ? val : Number(val);

    if (!Number.isFinite(length)) {
      throw new Error(`Non-numeric value passed to whereJsonLength method: [${String(val)}].`);
    }

    this._wheres.push({ column, operator: 'json length', value: Math.trunc(length), boolean, comparison: op });
    this.addBinding(Math.trunc(length), 'where');

    return this;
  }

  /**
   * Add an "or where" JSON-length clause
   */
  orWhereJsonLength(column: string, operator: any, value?: any): this {
    return this.whereJsonLength(column, operator, value, 'or');
  }

  /**
   * Match rows through the driver's full-text index
   *
   * Options are the grammar's: MySQL reads `mode` and `expanded`, PostgreSQL
   * reads `language`, `mode` and `vector`. A driver without full-text search
   * throws when the statement compiles.
   * Laravel: Query\Builder::whereFullText()
   */
  whereFullText(
    columns: string | string[],
    value: any,
    options: FullTextOptions = {},
    boolean: 'and' | 'or' = 'and'
  ): this {
    this._wheres.push({
      column: '',
      operator: 'fulltext',
      value,
      boolean,
      columns: Array.isArray(columns) ? columns : [columns],
      options,
    });

    if (!isExpressionValue(value)) {
      this.addBinding(value, 'where');
    }

    return this;
  }

  /**
   * Add an "or where" full-text clause
   */
  orWhereFullText(columns: string | string[], value: any, options: FullTextOptions = {}): this {
    return this.whereFullText(columns, value, options, 'or');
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
   * Add an "or where" raw clause
   */
  orWhereRaw(sql: string, bindings: any[] = []): this {
    return this.whereRaw(sql, bindings, 'or');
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
   * Add a where clause keeping only rows a vector is closer to than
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
   * outer query is looking at. A map compares several pairs at once.
   */
  whereColumn(
    first: string | Record<string, string>,
    operator?: any,
    second?: any,
    boolean: 'and' | 'or' = 'and'
  ): this {
    if (typeof first === 'object' && first !== null) {
      const pairs = Object.entries(first).map(([left, right]) => [left, '=', right] as [string, string, string]);

      return this.addNested(
        pairs.map(([left, op, right]) => this.columnClause(left, op, right, 'and')),
        boolean
      );
    }

    if (arguments.length === 2) {
      second = operator;
      operator = '=';
    }

    if (second === undefined) {
      second = operator;
      operator = '=';
    }

    this._wheres.push(this.columnClause(first, operator, second, boolean));

    return this;
  }

  /**
   * Add an "or where" clause comparing two columns
   */
  orWhereColumn(first: string | Record<string, string>, operator?: any, second?: any): this {
    if (typeof first === 'object' && first !== null) {
      return this.whereColumn(first, undefined, undefined, 'or');
    }

    if (arguments.length === 2) {
      return this.whereColumn(first, '=', operator, 'or');
    }

    return this.whereColumn(first, operator, second, 'or');
  }

  /**
   * One column-to-column comparison clause.
   */
  protected columnClause(first: string, operator: any, second: any, boolean: 'and' | 'or'): WhereClause {
    if (!COMPARISON_OPERATORS.has(String(operator).trim().toLowerCase())) {
      second = operator;
      operator = '=';
    }

    return { column: first, operator, value: second, boolean, compare: 'column' };
  }

  /**
   * Add a where clause keeping only rows a sub-select matches
   *
   * The sub-select's bindings join this clause's own place in the where list,
   * so the flattened bindings always line up with the compiled statement.
   */
  whereExists(sub: SubSelectInput, boolean: 'and' | 'or' = 'and', not: boolean = false): this {
    const [sql, bindings] = this.createSub(sub);

    this._wheres.push({
      column: new Expression(sql),
      operator: not ? 'not exists' : 'exists',
      value: null,
      boolean,
    });

    this.addBindings(bindings, 'where');

    return this;
  }

  /**
   * Add a where clause keeping only rows a sub-select matches no result for
   */
  whereNotExists(sub: SubSelectInput, boolean: 'and' | 'or' = 'and'): this {
    return this.whereExists(sub, boolean, true);
  }

  /**
   * Add an "or where" clause for a sub-select existence check
   */
  orWhereExists(sub: SubSelectInput, not: boolean = false): this {
    return this.whereExists(sub, 'or', not);
  }

  /**
   * Add an "or where not exists" clause
   */
  orWhereNotExists(sub: SubSelectInput): this {
    return this.whereNotExists(sub, 'or');
  }

  /**
   * Add a where clause comparing a scalar sub-select with a value
   *
   * `where` cannot take an expression column, and the sub-select's bindings
   * have to precede the compared value; this keeps both orders straight.
   */
  whereSub(sub: SubSelectInput, operator: string, value: any, boolean: 'and' | 'or' = 'and'): this {
    const [sql, bindings] = this.createSub(sub);

    this._wheres.push({
      column: new Expression(`(${sql})`),
      operator,
      value,
      boolean,
    });

    this.addBindings(bindings, 'where');

    if (value !== undefined && !isExpressionValue(value)) {
      this.addBinding(value, 'where');
    }

    return this;
  }

  /**
   * Add a join clause
   *
   * `join(table, a, b)` compares two columns with `=`; the operator is only
   * spelled out when a fourth argument names the right-hand column.
   */
  join(table: string, first: string, operator?: string, second?: string): this {
    return this.addJoin('inner', table, first, operator, second);
  }

  /**
   * Add a left join clause
   */
  leftJoin(table: string, first: string, operator?: string, second?: string): this {
    return this.addJoin('left', table, first, operator, second);
  }

  /**
   * Add a right join clause
   */
  rightJoin(table: string, first: string, operator?: string, second?: string): this {
    return this.addJoin('right', table, first, operator, second);
  }

  /**
   * Add a cross join, plain or with a condition
   *
   * A bare cross join is the cartesian product; a condition rides on it the
   * way MySQL and SQLite accept one.
   * Laravel: Query\Builder::crossJoin()
   */
  crossJoin(table: string, first?: string, operator?: string, second?: string): this {
    if (first === undefined) {
      this._joins.push({ type: 'cross', table, first: '', operator: '=', second: undefined });

      return this;
    }

    return this.addJoin('cross', table, first, operator, second);
  }

  /**
   * Join a sub-select under an alias
   *
   * The sub-select becomes the join target as `(select ...) as "alias"`, and
   * its bindings join the join group ahead of this clause's own condition.
   * Laravel: Query\Builder::joinSub()
   */
  joinSub(
    sub: SubSelectInput,
    as: string,
    first: string,
    operator?: any,
    second?: string,
    type: JoinType = 'inner'
  ): this {
    const [sql, bindings] = this.createSub(sub);

    this.addBindings(bindings, 'join');

    return this.addJoin(type, new Expression(`(${sql}) as ${this.grammar.wrapTable(as)}`), first, operator, second);
  }

  /**
   * Left-join a sub-select under an alias
   */
  leftJoinSub(sub: SubSelectInput, as: string, first: string, operator?: any, second?: string): this {
    return this.joinSub(sub, as, first, operator, second, 'left');
  }

  /**
   * Right-join a sub-select under an alias
   */
  rightJoinSub(sub: SubSelectInput, as: string, first: string, operator?: any, second?: string): this {
    return this.joinSub(sub, as, first, operator, second, 'right');
  }

  /**
   * Cross-join a sub-select under an alias
   */
  crossJoinSub(sub: SubSelectInput, as: string): this {
    const [sql, bindings] = this.createSub(sub);

    this.addBindings(bindings, 'join');
    this._joins.push({
      type: 'cross',
      table: new Expression(`(${sql}) as ${this.grammar.wrapTable(as)}`),
      first: '',
      operator: '=',
      second: undefined,
    });

    return this;
  }

  /**
   * Add a join whose condition compares against a bound value
   *
   * This is `join()` with the right-hand side moved into the join bindings -
   * `on "a" = ?` rather than `on "a" = "b"`.
   * Laravel: Query\Builder::joinWhere()
   */
  joinWhere(table: string, first: string, operator: string, second: any, type: JoinType = 'inner'): this {
    this._joins.push({ type, table, first, operator, second, where: true });

    if (!isExpressionValue(second)) {
      this.addBinding(second, 'join');
    }

    return this;
  }

  /**
   * Add a join whose condition is a nested group
   *
   * The callback builder's where clauses all become join conditions, grouped
   * exactly the way a nested where group would.
   */
  joinNested(table: string, callback: WhereCallback, type: JoinType = 'inner', boolean: 'and' | 'or' = 'and'): this {
    const nested = new Builder(this.adapter, this.grammar);
    callback(nested);

    const clauses = nested.getWheres();

    if (clauses.length === 0) {
      return this;
    }

    this._joins.push({ type, table, first: '', operator: '=', second: undefined });
    this._wheres.push({
      column: '',
      operator: 'nested',
      value: null,
      boolean,
      clauses: clauses.map((clause) => ({ ...clause })),
    });
    this.addBindings(nested.getRawBindings().where, 'where');

    return this;
  }

  /**
   * Join a sub-select laterally, so it can reference earlier tables
   *
   * A dialect without lateral derived tables throws when the statement
   * compiles, rather than emitting SQL the server would reject.
   * Laravel: Query\Builder::joinLateral()
   */
  joinLateral(sub: SubSelectInput, as: string, type: 'inner' | 'left' = 'inner'): this {
    const [sql, bindings] = this.createSub(sub);

    this.addBindings(bindings, 'join');
    this._joins.push({
      type,
      table: new Expression(`(${sql}) as ${this.grammar.wrapTable(as)}`),
      first: '',
      operator: '=',
      second: undefined,
      lateral: true,
    });

    return this;
  }

  /**
   * Left-join a sub-select laterally
   */
  leftJoinLateral(sub: SubSelectInput, as: string): this {
    return this.joinLateral(sub, as, 'left');
  }

  /**
   * Add an order by clause
   */
  orderBy(column: string, direction: OrderDirection = 'asc'): this {
    return this.pushOrder({ column, direction });
  }

  /**
   * Add a descending order by clause
   * Laravel: Query\Builder::orderByDesc()
   */
  orderByDesc(column: string): this {
    return this.orderBy(column, 'desc');
  }

  /**
   * Add a raw order by expression
   *
   * Raw orders carry their own bindings and never spell a direction; on a
   * compound select they order the whole union, not just the base leg.
   * Laravel: Query\Builder::orderByRaw()
   */
  orderByRaw(sql: string, bindings: any[] = []): this {
    this.pushOrder({ column: new Expression(sql), direction: 'asc', raw: true });
    this.addBindings(bindings, this.orderBindingClause());

    return this;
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
   * Order rows at random
   *
   * MySQL takes a numeric seed and makes the shuffle reproducible; other
   * dialects ignore it.
   * Laravel: Query\Builder::inRandomOrder()
   */
  inRandomOrder(seed: string | number = ''): this {
    return this.orderByRaw(this.grammar.compileRandom(seed));
  }

  /**
   * Order rows by where they fall in the given list of values, pushing rows
   * outside the list behind all the ones inside it.
   * Laravel: Query\Builder::inOrderOf()
   */
  inOrderOf(column: string, values: any[]): this {
    const list = Array.isArray(values) ? values : ((values as any as Arrayable<any>)?.toArray?.() ?? []);

    if (list.length === 0) {
      return this;
    }

    this.pushOrder({ column, direction: 'asc', operator: 'in order of', values: list });
    this.addBindings(
      list.filter((value) => !isExpressionValue(value)),
      this.orderBindingClause()
    );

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
   * Add a raw group by expression
   *
   * Grouping by an expression is why the group bindings have their own clause
   * group: their placeholders sit after the where bindings and before having.
   * Laravel: Query\Builder::groupByRaw()
   */
  groupByRaw(sql: string, bindings: any[] = []): this {
    this._groups.push(new Expression(sql));
    this.addBindings(bindings, 'group');

    return this;
  }

  /**
   * Add a having clause
   */
  having(column: string | Expression, operator?: string, value?: any, boolean: 'and' | 'or' = 'and'): this {
    if (arguments.length === 2) {
      value = operator;
      operator = '=';
    }

    if (isExpressionValue(column)) {
      this._havings.push({ column, operator: 'raw', value: null, boolean });
      return this;
    }

    this._havings.push({ column, operator: operator as string, value, boolean });

    if (value !== undefined && !isExpressionValue(value)) {
      this.addBinding(value, 'having');
    }

    return this;
  }

  /**
   * Add an "or having" clause
   */
  orHaving(column: string | Expression, operator?: string, value?: any): this {
    if (arguments.length === 2) {
      return this.having(column, '=', operator, 'or');
    }

    return this.having(column, operator, value, 'or');
  }

  /**
   * Add a raw having clause
   * Laravel: Query\Builder::havingRaw()
   */
  havingRaw(sql: string, bindings: any[] = [], boolean: 'and' | 'or' = 'and'): this {
    this._havings.push({ column: new Expression(sql), operator: 'raw', value: null, boolean });
    this.addBindings(bindings, 'having');

    return this;
  }

  /**
   * Add an "or having" raw clause
   */
  orHavingRaw(sql: string, bindings: any[] = []): this {
    return this.havingRaw(sql, bindings, 'or');
  }

  /**
   * Require an aggregate to fall between two values
   * Laravel: Query\Builder::havingBetween()
   */
  havingBetween(
    column: string | Expression,
    values: [any, any],
    boolean: 'and' | 'or' = 'and',
    not: boolean = false
  ): this {
    this._havings.push({
      column,
      operator: not ? 'not between' : 'between',
      value: null,
      boolean,
      values,
    });
    this.addBindings(values, 'having');

    return this;
  }

  /**
   * Require an aggregate to fall outside two values
   */
  havingNotBetween(column: string | Expression, values: [any, any], boolean: 'and' | 'or' = 'and'): this {
    return this.havingBetween(column, values, boolean, true);
  }

  /**
   * Add an "or having" between clause
   */
  orHavingBetween(column: string | Expression, values: [any, any]): this {
    return this.havingBetween(column, values, 'or');
  }

  /**
   * Add an "or having" not-between clause
   */
  orHavingNotBetween(column: string | Expression, values: [any, any]): this {
    return this.havingNotBetween(column, values, 'or');
  }

  /**
   * Require an aggregate to be null
   * Laravel: Query\Builder::havingNull()
   */
  havingNull(column: string | Expression, boolean: 'and' | 'or' = 'and'): this {
    this._havings.push({ column, operator: 'is null', value: null, boolean });

    return this;
  }

  /**
   * Require an aggregate not to be null
   */
  havingNotNull(column: string | Expression, boolean: 'and' | 'or' = 'and'): this {
    this._havings.push({ column, operator: 'is not null', value: null, boolean });

    return this;
  }

  /**
   * Add an "or having" null clause
   */
  orHavingNull(column: string | Expression): this {
    return this.havingNull(column, 'or');
  }

  /**
   * Add an "or having" not-null clause
   */
  orHavingNotNull(column: string | Expression): this {
    return this.havingNotNull(column, 'or');
  }

  /**
   * Combine the query with another select
   *
   * The unioned query is stored already compiled; its bindings join the union
   * group, which flattens after every base-query group. Ordering, limiting and
   * pagination declared from here on apply to the whole compound select, not
   * to the base leg.
   * Laravel: Query\Builder::union()
   */
  union(query: SubSelectInput, all = false): this {
    const [sql, bindings] = this.createSub(query);

    this._unions.push({ query: new Expression(sql), all });
    this.addBindings(bindings, 'union');

    return this;
  }

  /**
   * Combine the query with another select, keeping duplicate rows
   * Laravel: Query\Builder::unionAll()
   */
  unionAll(query: SubSelectInput): this {
    return this.union(query, true);
  }

  /**
   * Set the limit
   *
   * On a compound select the limit belongs to the whole union.
   */
  limit(value: number): this {
    if (this._unions.length > 0) {
      this._unionLimit = value;
    } else {
      this._limit = value;
    }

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
   *
   * On a compound select the offset belongs to the whole union.
   */
  offset(value: number): this {
    if (this._unions.length > 0) {
      this._unionOffset = value;
    } else {
      this._offset = value;
    }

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
   * Lock the rows the statement reads
   *
   * The mode names the intent; each grammar compiles the modes its engine
   * actually has (SQLite locks whole transactions, so it compiles none of
   * them). A locked read always belongs to the write connection.
   * Laravel: Builder::lock()
   */
  lock(value: LockMode | boolean = 'update'): this {
    this._lock = typeof value === 'boolean' ? (value ? 'update' : 'share') : value;
    this._useWritePdo = true;

    return this;
  }

  /**
   * Lock the selected rows for an update statement
   * Laravel: Builder::lockForUpdate()
   */
  lockForUpdate(): this {
    return this.lock('update');
  }

  /**
   * Lock the selected rows without blocking key updates
   *
   * Only PostgreSQL has this mode; every other engine's nearest equivalent -
   * or, on SQLite, its silence - comes from the grammar.
   * Laravel: Builder::lockForNoKeyUpdate()
   */
  lockForNoKeyUpdate(): this {
    return this.lock(this.grammar.getNoKeyUpdateLock());
  }

  /**
   * Share-lock the selected rows
   * Laravel: Builder::sharedLock()
   */
  sharedLock(): this {
    return this.lock('share');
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
   * Get the where clauses of the query
   */
  getWheres(): WhereClause[] {
    return [...this._wheres];
  }

  /**
   * Clear the query's orders, optionally ordering by one fresh column
   * Laravel: Builder::reorder()
   */
  reorder(column?: string, direction: OrderDirection = 'asc'): this {
    this._orders = [];
    this._unionOrders = [];
    this.setBindings([], 'order');
    this.setBindings([], 'unionOrder');

    if (column !== undefined && column !== null) {
      this.orderBy(column, direction);
    }

    return this;
  }

  /**
   * Clear the query's orders and sort one column descending
   * Laravel: Builder::reorderDesc()
   */
  reorderDesc(column: string): this {
    return this.reorder(column, 'desc');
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
   * Get the single value a raw expression computes on the server
   *
   * The expression takes the whole select list - not a column appended to the
   * caller's one - and the first value of the row answers, mirroring Laravel's
   * `(array) first()` cast.
   * Laravel: Builder::rawValue()
   */
  async rawValue(expression: string | Expression, bindings: any[] = []): Promise<any> {
    const probe = this.cloneWithout(['columns']);

    probe._columns = [new Expression(expressionText(expression))];
    probe.addBindings(bindings, 'select');

    const result = await probe.limit(1).first();

    if (!result) {
      return null;
    }

    const values = Object.values(result as Record<string, any>);

    return values.length > 0 ? values[0] : null;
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
   * Ask the driver how it would run this query
   *
   * The plan comes back as the driver's own rows; a dialect without `EXPLAIN`
   * refuses instead of the statement failing at the server.
   * Laravel: Concerns\ExplainsQueries::explain()
   */
  async explain(): Promise<any[]> {
    await this.resolveVectors();

    return await this.adapter.select(this.grammar.compileExplain(this.toQueryState()), this.getBindings());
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
   * Insert the rows a select produces
   *
   * The column list names what the select's columns feed; the select's own
   * bindings - not this builder's where clauses - are the statement's
   * bindings, because the base query never appears in the statement at all.
   * Laravel: Query\Builder::insertUsing()
   */
  async insertUsing(columns: string[], query: SubSelectInput): Promise<number> {
    if (!this._table) {
      throw new Error('Cannot insert without specifying a table');
    }

    const [sql, bindings] = this.createSub(query);

    return await this.adapter.update(this.grammar.compileInsertUsing(this.toQueryState(), columns, sql), bindings);
  }

  /**
   * Insert the rows a select produces, skipping the ones an index refuses
   * Laravel: Query\Builder::insertOrIgnoreUsing()
   */
  async insertOrIgnoreUsing(columns: string[], query: SubSelectInput): Promise<number> {
    if (!this._table) {
      throw new Error('Cannot insert without specifying a table');
    }

    const [sql, bindings] = this.createSub(query);

    return await this.adapter.update(
      this.grammar.compileInsertOrIgnoreUsing(this.toQueryState(), columns, sql),
      bindings
    );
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
   * Wrap a string as a raw SQL expression this builder can place anywhere an
   * expression is accepted.
   * Laravel: Connection::raw()
   */
  raw(value: string): Expression {
    return new Expression(value);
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
   * Print the query's SQL and bindings without executing it
   * Laravel: Builder::dump()
   */
  dump(...args: any[]): this {
    console.log(this.toSql());
    console.log(this.getBindings());

    for (const arg of args) {
      console.log(arg);
    }

    return this;
  }

  /**
   * Print the fully interpolated query without executing it
   * Laravel: Builder::dumpRawSql()
   */
  dumpRawSql(): this {
    console.log(this.toRawSql());

    return this;
  }

  /**
   * Print the query and halt execution
   *
   * Laravel's `dd()` exits the process; a library halts by unwinding with a
   * dedicated error instead, so callers can still catch and clean up.
   * Laravel: Builder::dd()
   */
  dd(...args: any[]): never {
    this.dump(...args);

    throw new QueryHaltedAfterDump('dd(): the query was dumped and execution halted.');
  }

  /**
   * Print the interpolated query and halt execution
   * Laravel: Builder::ddRawSql()
   */
  ddRawSql(): never {
    this.dumpRawSql();

    throw new QueryHaltedAfterDump('ddRawSql(): the query was dumped and execution halted.');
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
    const groups = {} as Record<BindingClause, any[]>;

    for (const clause of BINDING_ORDER) {
      groups[clause] = [...this._bindings[clause]];
    }

    return groups;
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
      unions: this._unions,
      unionOrders: this._unionOrders,
      unionLimit: this._unionLimit,
      unionOffset: this._unionOffset,
      indexHint: this._indexHint,
    };
  }

  /**
   * Add a where clause and the bindings its operator expects
   */
  protected addWhereClause(boolean: 'and' | 'or', column: string | Expression, operator: string, value?: any): this {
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
  protected addWhere(
    boolean: 'and' | 'or',
    column: string | Expression,
    operator: any,
    value: any,
    argCount: number
  ): this {
    // Handle where(column, value) syntax
    if (argCount === 2) {
      value = operator;
      operator = '=';
    }

    if (this.isNullOperator(operator)) {
      this._wheres.push({ column, operator, value: null, boolean });
      return this;
    }

    if (
      (value === null || value === undefined) &&
      typeof operator === 'string' &&
      COMPARISON_OPERATORS.has(operator.trim().toLowerCase()) &&
      !['=', '<>', '!='].includes(operator.trim().toLowerCase())
    ) {
      throw new Error('Illegal operator and value combination.');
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
   * Turn `where(column, value)` into `['=', value]`, and reject the operator
   * and value combinations that could never mean anything.
   * Laravel: Query\Builder::prepareValueAndOperator()
   */
  protected prepareValueAndOperator(operator: any, value: any, useDefault: boolean): [any, any] {
    if (useDefault) {
      return ['=', operator];
    }

    const normalized = typeof operator === 'string' ? operator.trim().toLowerCase() : operator;

    if (
      (value === null || value === undefined) &&
      typeof normalized === 'string' &&
      COMPARISON_OPERATORS.has(normalized) &&
      !['=', '<>', '!=', 'is null', 'is not null'].includes(normalized)
    ) {
      throw new Error('Illegal operator and value combination.');
    }

    return [operator, value];
  }

  /**
   * Add `columns.every(...)` / `columns.some(...)` style groups: one clause
   * per column, combined inside a parenthesized group of its own.
   */
  protected addColumnsWhere(
    columns: string[],
    operator: any,
    value: any,
    boolean: 'and' | 'or',
    not: boolean,
    combine: 'and' | 'or'
  ): this {
    const nested = new Builder(this.adapter, this.grammar);

    for (const column of columns) {
      if (combine === 'or') {
        nested.orWhere(column, operator, value);
      } else {
        nested.where(column, operator, value);
      }
    }

    return this.addNestedWhere(nested, boolean, not);
  }

  /**
   * Wrap one builder's where clauses into this query as a `( ... )` group.
   * The child's where bindings join this query's where list at the point the
   * group is added, which is exactly the order the compiler reads them back.
   */
  protected addNestedWhere(nested: Builder, boolean: 'and' | 'or', not: boolean): this {
    const clauses = nested.getWheres();

    if (clauses.length === 0) {
      return this;
    }

    this._wheres.push({ column: '', operator: 'nested', value: null, boolean, not, clauses });
    this.addBindings(nested.getRawBindings().where, 'where');

    return this;
  }

  /**
   * Add a map (or list) of where clauses as one nested group, like Laravel's
   * `where(['a' => 1])` and `where([['a', '=', 1]])`.
   */
  protected addArrayOfWheres(columns: Record<string, any>, boolean: 'and' | 'or'): this {
    const entries = Object.entries(columns);

    const addOne = (query: Builder, key: string, value: any) => {
      if (/^\d+$/.test(key) && Array.isArray(value)) {
        if (value.length >= 3) {
          query.where(value[0], value[1], value[2], boolean);
        } else if (value.length === 2) {
          query.where(value[0], '=', value[1], boolean);
        } else {
          throw new Error('An array where clause needs at least a column and a value.');
        }

        return;
      }

      if (Array.isArray(value)) {
        query.whereIn(key, value, boolean);
      } else if (value === null) {
        query.whereNull(key, boolean);
      } else {
        query.where(key, '=', value, boolean);
      }
    };

    if (entries.length === 1) {
      addOne(this, entries[0][0], entries[0][1]);

      return this;
    }

    return this.whereNested((query) => {
      for (const [key, value] of entries) {
        addOne(query, key, value);
      }
    }, boolean);
  }

  /**
   * Add a prebuilt group of clauses without a builder of its own.
   */
  protected addNested(clauses: WhereClause[], boolean: 'and' | 'or'): this {
    if (clauses.length === 0) {
      return this;
    }

    this._wheres.push({ column: '', operator: 'nested', value: null, boolean, clauses });
    this.addBindings(
      clauses.filter((clause) => !clause.compare && !clause.not).map((clause) => clause.value),
      'where'
    );

    return this;
  }

  /**
   * A date-based where clause: the part is extracted per dialect, and a date
   * object arrives formatted the way that part reads.
   * Laravel: Query\Builder::addDateBasedWhere()
   */
  protected addDateWhere(
    type: DateWhereType,
    column: string,
    operator: any,
    value: any,
    boolean: 'and' | 'or',
    argCount: number
  ): this {
    let [op, val] = this.prepareValueAndOperator(operator, value, argCount === 2);

    if (typeof op !== 'string' || !COMPARISON_OPERATORS.has(op.trim().toLowerCase())) {
      val = op;
      op = '=';
    }

    val = this.datePartValue(type, val);

    this._wheres.push({ column, operator: type, value: val, boolean, comparison: op });

    if (!isExpressionValue(val)) {
      this.addBinding(val, 'where');
    }

    return this;
  }

  /**
   * Format a date value down to the part the clause compares. Arrays flatten
   * to their first element the way Laravel's `flattenValue` does, and dates
   * are rendered in the part's own picture.
   */
  protected datePartValue(type: DateWhereType, value: any): any {
    let part = value;

    if (Array.isArray(part) && part.length > 0) {
      part = part[0];
    }

    if (part === null || part === undefined || isExpressionValue(part)) {
      return part;
    }

    if (part instanceof Date) {
      switch (type) {
        case 'date':
          return part.toISOString().slice(0, 10);
        case 'time':
          return part.toISOString().slice(11, 19);
        case 'day':
          return String(part.getUTCDate()).padStart(2, '0');
        case 'month':
          return String(part.getUTCMonth() + 1).padStart(2, '0');
        case 'year':
          return String(part.getUTCFullYear());
      }
    }

    if (type === 'day' || type === 'month') {
      const numeric = Number(part);

      if (Number.isFinite(numeric)) {
        return String(Math.trunc(numeric)).padStart(2, '0');
      }
    }

    return part;
  }

  /**
   * The integer list `whereIntegerInRaw()` writes into the statement. Values
   * are truncated toward zero - the same cast Laravel applies - and anything
   * that cannot be a number fails before it could poison the SQL text.
   */
  protected integerValues(values: any, method: string): number[] {
    const list = Array.isArray(values) ? values : ((values as any as Arrayable<any>)?.toArray?.() ?? undefined);

    if (!Array.isArray(list)) {
      throw new Error(`The "${method}" method expects an array of integers.`);
    }

    return list.map((value) => {
      const numeric = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;

      if (typeof numeric !== 'number' || !Number.isFinite(numeric)) {
        throw new Error(`Non-numeric value passed to ${method} method.`);
      }

      return Math.trunc(numeric);
    });
  }

  /**
   * The clause group an order declaration binds into: raw and `in order of`
   * orders join the whole union once one exists.
   */
  protected orderBindingClause(): BindingClause {
    return this._unions.length > 0 ? 'unionOrder' : 'order';
  }

  /**
   * Push an order clause into the base leg or the compound tail, which is the
   * same rule `orderByRaw()` follows.
   */
  protected pushOrder(order: OrderByClause): this {
    if (this._unions.length > 0) {
      this._unionOrders.push(order);
    } else {
      this._orders.push(order);
    }

    return this;
  }

  /**
   * Resolve a sub-select argument into its SQL and bindings.
   * Laravel: Query\Builder::createSub()
   */
  protected createSub(query: SubSelectInput): [string, any[]] {
    if (typeof query === 'function') {
      const builder = new Builder(this.adapter, this.grammar);
      query(builder);
      query = builder;
    }

    if (typeof query === 'string') {
      return [query, []];
    }

    if (query === null || query === undefined || typeof query.toSql !== 'function') {
      throw new Error('A subquery must be a query builder instance, a callback, or a string.');
    }

    return [query.toSql(), query.getBindings()];
  }

  /**
   * Add a join clause
   */
  protected addJoin(
    type: JoinType,
    table: string | Expression,
    first: string | Expression,
    operator?: string,
    second?: any
  ): this {
    if (second === undefined && operator !== undefined) {
      second = operator;
      operator = '=';
    }

    this._joins.push({ type, table, first, operator: operator ?? '=', second });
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
   * Clone the query without some of its clause groups
   *
   * The count query a paginator runs is the same statement with the columns,
   * orders and limits taken back out; this is how that stays a derived read of
   * the query the caller built rather than a rebuilt one.
   * Laravel: Builder::cloneWithout()
   */
  cloneWithout(clauses: string[]): Builder<T> {
    const cloned = this.clone();

    for (const clause of clauses) {
      switch (clause) {
        case 'columns':
          cloned._columns = ['*'];
          break;
        case 'distinct':
          cloned._distinct = false;
          break;
        case 'from':
          cloned._table = undefined;
          break;
        case 'joins':
          cloned._joins = [];
          break;
        case 'wheres':
          cloned._wheres = [];
          break;
        case 'groups':
          cloned._groups = [];
          break;
        case 'havings':
          cloned._havings = [];
          break;
        case 'orders':
          cloned._orders = [];
          break;
        case 'limit':
          cloned._limit = undefined;
          break;
        case 'offset':
          cloned._offset = undefined;
          break;
        case 'returning':
          cloned._returning = undefined;
          break;
        case 'lock':
          cloned._lock = undefined;
          break;
        case 'unions':
          cloned._unions = [];
          break;
        case 'unionOrders':
          cloned._unionOrders = [];
          break;
        case 'unionLimit':
          cloned._unionLimit = undefined;
          break;
        case 'unionOffset':
          cloned._unionOffset = undefined;
          break;
        case 'indexHint':
          cloned._indexHint = undefined;
          break;
        default:
          throw new Error(`Unknown query clause [${clause}] for cloneWithout.`);
      }
    }

    return cloned;
  }

  /**
   * Clone the query with some binding groups emptied
   * Laravel: Builder::cloneWithoutBindings()
   */
  cloneWithoutBindings(clauses: BindingClause[]): Builder<T> {
    const cloned = this.clone();

    for (const clause of clauses) {
      cloned._bindings[clause] = [];
    }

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
    cloned._unions = [...this._unions];
    cloned._unionOrders = [...this._unionOrders];
    cloned._unionLimit = this._unionLimit;
    cloned._unionOffset = this._unionOffset;
    cloned._indexHint = this._indexHint;
    cloned._useWritePdo = this._useWritePdo;
    cloned._bindings = this.getRawBindings();
  }
}
