/**
 * QueryBuilder Interface
 *
 * Defines the contract for query builders
 */

import type { Expression } from '@/Database/Query/Expression';

export type WhereOperator =
  | '='
  | '!='
  | '<>'
  | '>'
  | '>='
  | '<'
  | '<='
  | 'like'
  | 'not like'
  | 'ilike'
  | 'not ilike'
  | 'in'
  | 'not in'
  | 'between'
  | 'not between';

export type OrderDirection = 'asc' | 'desc';

export type JoinType = 'inner' | 'left' | 'right' | 'cross' | 'full';

/**
 * The row-lock modes the builder understands. `no key update` is the PostgreSQL
 * mode; dialects without one compile it to their nearest equivalent or to
 * nothing at all.
 */
export type LockMode = 'update' | 'share' | 'no key update';

/**
 * The kind of an index hint: `use` and `ignore` are advisory, `force` demands
 * the named index.
 */
export type IndexHintType = 'use' | 'force' | 'ignore';

export interface IndexHint {
  type: IndexHintType;
  index: string;
}

/**
 * The parts of a statement that can carry their own bindings. Groups are
 * flattened in SQL clause order so bindings always line up with the
 * placeholders their clause produced.
 */
export type BindingClause = 'select' | 'join' | 'where' | 'group' | 'having' | 'order' | 'union' | 'unionOrder';

/**
 * The date part a date-based where clause compares.
 */
export type DateWhereType = 'date' | 'time' | 'day' | 'month' | 'year';

/**
 * Options a full-text clause hands its grammar: the search `mode`, the
 * PostgreSQL `language`, MySQL's `expanded` query expansion, and PostgreSQL's
 * `vector` form that matches against a prebuilt tsvector column.
 */
export interface FullTextOptions {
  mode?: string;
  language?: string;
  expanded?: boolean;
  vector?: boolean;
  [key: string]: any;
}

/**
 * Anything with a `toArray()` list: the framework's Collection extends Array,
 * but plain array-like value objects are accepted too.
 */
export interface Arrayable<T> {
  toArray(): T[];
}

/**
 * What the vector query methods accept as a vector: an array (or Collection) of
 * numbers, or a string prompt to be embedded through the bound
 * `EmbeddingResolver` contract.
 */
export type VectorInput = string | number[] | Arrayable<number>;

export interface WhereClause {
  /**
   * The column the operator is applied to. A `whereRaw()` clause stores the
   * raw SQL as an expression here so the grammar can pass it through untouched,
   * and an `exists` clause stores the sub-select the grammar wraps. A `nested`
   * clause carries its children in `clauses` instead.
   */
  column: string | Expression;
  /**
   * The operator or clause kind. Comparison operators (`=`, `like`, ...)
   * compile plainly; clause kinds (`nested`, `date`, `json contains`,
   * `fulltext`, ...) select a grammar compiler.
   */
  operator: WhereOperator | string;
  value: any;
  boolean: 'and' | 'or';
  /**
   * Set by `whereColumn()`: the clause compares two columns, so `value` holds
   * the name of the other column and nothing is bound for it.
   */
  compare?: 'column';
  /**
   * Inverts the compiled clause: `and not "email" = ?`, `or not (a = ?)`.
   */
  not?: boolean;
  /**
   * The child clauses of a `nested` group.
   */
  clauses?: WhereClause[];
  /**
   * The columns a row-values, full-text, or value-between clause spans.
   */
  columns?: string[];
  /**
   * The [min, max] column pair of a between-columns clause.
   */
  range?: [string, string];
  /**
   * The comparison operator carried inside a date-based or JSON-length clause
   * (`whereDate('a', '>', v)` compares with `>` under the `date` kind).
   */
  comparison?: string;
  /**
   * Set by `whereLike()`: `true` asks the grammar for its case-sensitive form,
   * `false` for its case-insensitive one; an undefined flag keeps the plain
   * `like` a basic comparison compiles to.
   */
  caseSensitive?: boolean;
  /**
   * The driver options a full-text clause compiles with.
   */
  options?: FullTextOptions;
}

export interface JoinClause {
  type: JoinType;
  /**
   * The joined table, or - for a subquery join - the `(select ...) as alias`
   * expression the builder placed there.
   */
  table: string | Expression;
  /**
   * The left side of the join condition.
   */
  first: string | Expression;
  operator?: string;
  /**
   * The right side: a column name, or - when `where` is set - a bound value.
   */
  second?: any;
  /**
   * Set by `joinWhere()`: the condition compares against a value that is bound
   * rather than wrapped as an identifier.
   */
  where?: boolean;
  /**
   * Set by the lateral joins: the grammar compiles `{type} join lateral ...`.
   */
  lateral?: boolean;
}

export interface OrderByClause {
  /**
   * The column to sort by. `orderByVectorDistance()` stores the compiled
   * distance expression here, so a grammar-emit value - never caller SQL.
   */
  column: string | Expression;
  direction: OrderDirection;
  /**
   * Set by `orderByRaw()`: the expression is emitted on its own, with no sort
   * direction bolted onto it.
   */
  raw?: boolean;
  /**
   * Set by `inOrderOf()`: the clause orders rows by a `case` over `values`
   * rather than by a column and direction.
   */
  operator?: string;
  values?: any[];
}

export interface HavingClause {
  column: string | Expression;
  operator: string;
  value?: any;
  boolean?: 'and' | 'or';
  /**
   * The values of a `havingBetween()` clause, when the kind is between.
   */
  values?: any[];
}

/**
 * One leg of a compound select: the compiled SQL of a unioned query and
 * whether it is a `union all`.
 */
export interface UnionClause {
  query: Expression;
  all: boolean;
}

/**
 * The sub-select a where clause embeds: anything that hands over compiled SQL
 * together with the bindings that go with it. The builders satisfy it, so a
 * sub-select can be another query builder of any dialect.
 */
export interface SubSelect {
  toSql(): string;
  getBindings(): any[];
}

export interface QueryBuilderInterface<T = any> {
  /**
   * Set the columns to be selected
   */
  select(...columns: string[]): this;

  /**
   * Add a raw select expression
   */
  selectRaw(sql: string, bindings?: any[]): this;

  /**
   * Select a sub-query as a named column
   */
  selectSub(sub: SubSelect, as: string): this;

  /**
   * Select a raw expression under an alias
   */
  selectExpression(expression: string | Expression, as: string): this;

  /**
   * Select a column's cosine distance to a vector under an alias
   */
  selectVectorDistance(column: string, vector: VectorInput, as?: string): this;

  /**
   * Force the query to only return distinct results
   */
  distinct(): this;

  /**
   * Set the table which the query is targeting
   */
  from(table: string): this;

  /**
   * Force the statement to run through one index
   */
  forceIndex(index: string | string[]): this;

  /**
   * Suggest an index to the planner
   */
  useIndex(index: string | string[]): this;

  /**
   * Tell the planner to leave an index alone
   */
  ignoreIndex(index: string | string[]): this;

  /**
   * Add a basic where clause, a nested group, or one pair from a map
   */
  where(
    column: string | Record<string, any> | ((query: QueryBuilderInterface<any>) => void),
    operator?: WhereOperator | any,
    value?: any,
    boolean?: 'and' | 'or'
  ): this;

  /**
   * Add an "or where" clause
   */
  orWhere(
    column: string | Record<string, any> | ((query: QueryBuilderInterface<any>) => void),
    operator?: WhereOperator | any,
    value?: any
  ): this;

  /**
   * Add a raw where clause
   */
  whereRaw(sql: string, bindings?: any[], boolean?: 'and' | 'or'): this;

  /**
   * Keep rows whose vector column is at least `minSimilarity` similar to the
   * given vector, ordered nearest-first unless `order` is false
   */
  whereVectorSimilarTo(column: string, vector: VectorInput, minSimilarity?: number, order?: boolean): this;

  /**
   * Keep rows whose vector column is closer to the given vector than
   * `maxDistance`
   */
  whereVectorDistanceLessThan(column: string, vector: VectorInput, maxDistance: number, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" vector distance clause
   */
  orWhereVectorDistanceLessThan(column: string, vector: VectorInput, maxDistance: number): this;

  /**
   * Add a nested where group
   */
  whereNested(callback: (query: QueryBuilderInterface<any>) => void, boolean?: 'and' | 'or'): this;

  /**
   * Add a negated where clause or a negated nested group
   */
  whereNot(
    column: string | ((query: QueryBuilderInterface<any>) => void),
    operator?: any,
    value?: any,
    boolean?: 'and' | 'or'
  ): this;

  /**
   * Add an "or where" negated clause or group
   */
  orWhereNot(column: string | ((query: QueryBuilderInterface<any>) => void), operator?: any, value?: any): this;

  /**
   * Require every one of the columns to match the comparison
   */
  whereAll(columns: string[], operator?: any, value?: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" match-all group
   */
  orWhereAll(columns: string[], operator?: any, value?: any): this;

  /**
   * Require at least one of the columns to match the comparison
   */
  whereAny(columns: string[], operator?: any, value?: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" match-any group
   */
  orWhereAny(columns: string[], operator?: any, value?: any): this;

  /**
   * Require none of the columns to match the comparison
   */
  whereNone(columns: string[], operator?: any, value?: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" match-none group
   */
  orWhereNone(columns: string[], operator?: any, value?: any): this;

  /**
   * Add a where in clause
   */
  whereIn(column: string, values: any[], boolean?: 'and' | 'or'): this;

  /**
   * Add a where not in clause
   */
  whereNotIn(column: string, values: any[], boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where in" clause
   */
  orWhereIn(column: string, values: any[]): this;

  /**
   * Add an "or where not in" clause
   */
  orWhereNotIn(column: string, values: any[]): this;

  /**
   * Add a where null clause
   */
  whereNull(column: string): this;

  /**
   * Add a where not null clause
   */
  whereNotNull(column: string): this;

  /**
   * Add a where between clause
   */
  whereBetween(column: string, values: [any, any], boolean?: 'and' | 'or', not?: boolean): this;

  /**
   * Add an "or where between" clause
   */
  orWhereBetween(column: string, values: [any, any]): this;

  /**
   * Add a where not between clause
   */
  whereNotBetween(column: string, values: [any, any], boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where not between" clause
   */
  orWhereNotBetween(column: string, values: [any, any]): this;

  /**
   * Require a column to fall between two other columns
   */
  whereBetweenColumns(column: string, range: [string, string], boolean?: 'and' | 'or', not?: boolean): this;

  /**
   * Add an "or where" clause comparing a column with two other columns
   */
  orWhereBetweenColumns(column: string, range: [string, string]): this;

  /**
   * Require a column to fall outside two other columns
   */
  whereNotBetweenColumns(column: string, range: [string, string], boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" clause keeping a column outside two other columns
   */
  orWhereNotBetweenColumns(column: string, range: [string, string]): this;

  /**
   * Require a value to fall between two columns
   */
  whereValueBetween(value: any, columns: [string, string], boolean?: 'and' | 'or', not?: boolean): this;

  /**
   * Add an "or where" clause putting a value between two columns
   */
  orWhereValueBetween(value: any, columns: [string, string]): this;

  /**
   * Require a value to fall outside two columns
   */
  whereValueNotBetween(value: any, columns: [string, string], boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" clause putting a value outside two columns
   */
  orWhereValueNotBetween(value: any, columns: [string, string]): this;

  /**
   * Add a like clause, case-sensitive or not
   */
  whereLike(column: string, value: any, caseSensitive?: boolean, boolean?: 'and' | 'or', not?: boolean): this;

  /**
   * Add an "or where" like clause
   */
  orWhereLike(column: string, value: any, caseSensitive?: boolean): this;

  /**
   * Add a not-like clause, case-sensitive or not
   */
  whereNotLike(column: string, value: any, caseSensitive?: boolean, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" not-like clause
   */
  orWhereNotLike(column: string, value: any, caseSensitive?: boolean): this;

  /**
   * Compare a column with a value without NULL ever failing the match
   */
  whereNullSafeEquals(column: string, value: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" null-safe equality clause
   */
  orWhereNullSafeEquals(column: string, value: any): this;

  /**
   * Add an integer list clause with the values inlined (never bound)
   */
  whereIntegerInRaw(column: string, values: any[], boolean?: 'and' | 'or', not?: boolean): this;

  /**
   * Add an "or where" integer-in-raw clause
   */
  orWhereIntegerInRaw(column: string, values: any[]): this;

  /**
   * Add a not-in clause over inlined integers
   */
  whereIntegerNotInRaw(column: string, values: any[], boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" integer-not-in-raw clause
   */
  orWhereIntegerNotInRaw(column: string, values: any[]): this;

  /**
   * Compare a row of columns against a row of values
   */
  whereRowValues(columns: string[], operator: string, values: any[], boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" row-values clause
   */
  orWhereRowValues(columns: string[], operator: string, values: any[]): this;

  /**
   * Compare a column's date part with a value
   */
  whereDate(column: string, operator?: any, value?: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" date clause
   */
  orWhereDate(column: string, operator?: any, value?: any): this;

  /**
   * Compare a column's time part with a value
   */
  whereTime(column: string, operator?: any, value?: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" time clause
   */
  orWhereTime(column: string, operator?: any, value?: any): this;

  /**
   * Compare a column's day-of-month with a value
   */
  whereDay(column: string, operator?: any, value?: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" day clause
   */
  orWhereDay(column: string, operator?: any, value?: any): this;

  /**
   * Compare a column's month with a value
   */
  whereMonth(column: string, operator?: any, value?: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" month clause
   */
  orWhereMonth(column: string, operator?: any, value?: any): this;

  /**
   * Compare a column's year with a value
   */
  whereYear(column: string, operator?: any, value?: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" year clause
   */
  orWhereYear(column: string, operator?: any, value?: any): this;

  /**
   * Require a JSON column to contain a value
   */
  whereJsonContains(column: string, value: any, boolean?: 'and' | 'or', not?: boolean): this;

  /**
   * Add an "or where" JSON-contains clause
   */
  orWhereJsonContains(column: string, value: any): this;

  /**
   * Require a JSON column not to contain a value
   */
  whereJsonDoesntContain(column: string, value: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" JSON-does-not-contain clause
   */
  orWhereJsonDoesntContain(column: string, value: any): this;

  /**
   * Require a JSON array column to share an element with the given array
   */
  whereJsonOverlaps(column: string, value: any[], boolean?: 'and' | 'or', not?: boolean): this;

  /**
   * Add an "or where" JSON-overlaps clause
   */
  orWhereJsonOverlaps(column: string, value: any[]): this;

  /**
   * Require a JSON array column to share no element with the given array
   */
  whereJsonDoesntOverlap(column: string, value: any[], boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" JSON-does-not-overlap clause
   */
  orWhereJsonDoesntOverlap(column: string, value: any[]): this;

  /**
   * Require a JSON column to carry a key (or array index)
   */
  whereJsonContainsKey(column: string, boolean?: 'and' | 'or', not?: boolean): this;

  /**
   * Add an "or where" JSON-contains-key clause
   */
  orWhereJsonContainsKey(column: string): this;

  /**
   * Require a JSON column to lack a key (or array index)
   */
  whereJsonDoesntContainKey(column: string, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" JSON-does-not-contain-key clause
   */
  orWhereJsonDoesntContainKey(column: string): this;

  /**
   * Compare the length of a JSON array with a number
   */
  whereJsonLength(column: string, operator: any, value?: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" JSON-length clause
   */
  orWhereJsonLength(column: string, operator: any, value?: any): this;

  /**
   * Match rows through the driver's full-text search
   */
  whereFullText(columns: string | string[], value: any, options?: FullTextOptions, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" full-text clause
   */
  orWhereFullText(columns: string | string[], value: any, options?: FullTextOptions): this;

  /**
   * Add a where clause that compares two columns
   */
  whereColumn(first: string | Record<string, string>, operator?: any, second?: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" clause that compares two columns
   */
  orWhereColumn(first: string | Record<string, string>, operator?: any, second?: any): this;

  /**
   * Add a where clause that keeps only rows with a matching sub-select result
   */
  whereExists(sub: SubSelect, boolean?: 'and' | 'or', not?: boolean): this;

  /**
   * Add a where clause that keeps only rows without a matching sub-select
   */
  whereNotExists(sub: SubSelect, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" clause for a sub-select existence check
   */
  orWhereExists(sub: SubSelect, not?: boolean): this;

  /**
   * Add a where clause comparing a scalar sub-select with a value
   */
  whereSub(sub: SubSelect, operator: string, value: any, boolean?: 'and' | 'or'): this;

  /**
   * Add a join clause
   */
  join(table: string, first: string, operator?: string, second?: string): this;

  /**
   * Add a left join clause
   */
  leftJoin(table: string, first: string, operator?: string, second?: string): this;

  /**
   * Add a right join clause
   */
  rightJoin(table: string, first: string, operator?: string, second?: string): this;

  /**
   * Add a cross join, with an optional condition
   */
  crossJoin(table: string, first?: string, operator?: string, second?: string): this;

  /**
   * Join a sub-select under an alias
   */
  joinSub(sub: SubSelect, as: string, first: string, operator?: string, second?: string, type?: JoinType): this;

  /**
   * Left-join a sub-select under an alias
   */
  leftJoinSub(sub: SubSelect, as: string, first: string, operator?: string, second?: string): this;

  /**
   * Right-join a sub-select under an alias
   */
  rightJoinSub(sub: SubSelect, as: string, first: string, operator?: string, second?: string): this;

  /**
   * Cross-join a sub-select under an alias
   */
  crossJoinSub(sub: SubSelect, as: string): this;

  /**
   * Add a join whose condition compares against a bound value
   */
  joinWhere(table: string, first: string, operator: string, second: any, type?: JoinType): this;

  /**
   * Join a sub-select laterally, so it can reference earlier tables
   */
  joinLateral(sub: SubSelect, as: string, type?: 'inner' | 'left'): this;

  /**
   * Left-join a sub-select laterally
   */
  leftJoinLateral(sub: SubSelect, as: string): this;

  /**
   * Add an order by clause
   */
  orderBy(column: string, direction?: OrderDirection): this;

  /**
   * Add a descending order by clause
   */
  orderByDesc(column: string): this;

  /**
   * Add a raw order by expression
   */
  orderByRaw(sql: string, bindings?: any[]): this;

  /**
   * Order rows by their vector column's distance to the given vector
   */
  orderByVectorDistance(column: string, vector: VectorInput): this;

  /**
   * Order by latest (descending created_at)
   */
  latest(column?: string): this;

  /**
   * Order by oldest (ascending created_at)
   */
  oldest(column?: string): this;

  /**
   * Order rows at random, optionally from a seed the driver understands
   */
  inRandomOrder(seed?: string | number): this;

  /**
   * Order rows by where they fall in the given list of values
   */
  inOrderOf(column: string, values: any[]): this;

  /**
   * Add a group by clause
   */
  groupBy(...columns: string[]): this;

  /**
   * Add a raw group by expression
   */
  groupByRaw(sql: string, bindings?: any[]): this;

  /**
   * Add a having clause
   */
  having(column: string | Expression, operator?: string, value?: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or having" clause
   */
  orHaving(column: string | Expression, operator?: string, value?: any): this;

  /**
   * Add a raw having clause
   */
  havingRaw(sql: string, bindings?: any[], boolean?: 'and' | 'or'): this;

  /**
   * Add an "or having" raw clause
   */
  orHavingRaw(sql: string, bindings?: any[]): this;

  /**
   * Require an aggregate to fall between two values
   */
  havingBetween(column: string, values: [any, any], boolean?: 'and' | 'or', not?: boolean): this;

  /**
   * Add an "or having" between clause
   */
  orHavingBetween(column: string, values: [any, any]): this;

  /**
   * Require an aggregate to fall outside two values
   */
  havingNotBetween(column: string, values: [any, any], boolean?: 'and' | 'or'): this;

  /**
   * Add an "or having" not-between clause
   */
  orHavingNotBetween(column: string, values: [any, any]): this;

  /**
   * Require an aggregate to be null
   */
  havingNull(column: string, boolean?: 'and' | 'or'): this;

  /**
   * Require an aggregate not to be null
   */
  havingNotNull(column: string, boolean?: 'and' | 'or'): this;

  /**
   * Combine the query with another select
   */
  union(query: SubSelect | ((query: QueryBuilderInterface<any>) => void), all?: boolean): this;

  /**
   * Combine the query with another select, keeping duplicate rows
   */
  unionAll(query: SubSelect | ((query: QueryBuilderInterface<any>) => void)): this;

  /**
   * Set the limit
   */
  limit(value: number): this;

  /**
   * Alias for limit
   */
  take(value: number): this;

  /**
   * Set the offset
   */
  offset(value: number): this;

  /**
   * Alias for offset
   */
  skip(value: number): this;

  /**
   * Get all records
   */
  get(): Promise<T[]>;

  /**
   * Get the first record
   */
  first(): Promise<T | null>;

  /**
   * Find a record by ID
   */
  find(id: any): Promise<T | null>;

  /**
   * Get a single column's value
   */
  value(column: string): Promise<any>;

  /**
   * Get an array of column values
   */
  pluck(column: string): Promise<any[]>;

  /**
   * Determine if any rows exist
   */
  exists(): Promise<boolean>;

  /**
   * Get the count of records
   */
  count(column?: string): Promise<number>;

  /**
   * Get the maximum value of a column
   */
  max(column: string): Promise<number | null>;

  /**
   * Get the minimum value of a column
   */
  min(column: string): Promise<number | null>;

  /**
   * Get the average value of a column
   */
  avg(column: string): Promise<number | null>;

  /**
   * Get the sum of a column's values
   */
  sum(column: string): Promise<number>;

  /**
   * Insert a new record
   */
  insert(values: Record<string, any> | Record<string, any>[]): Promise<boolean> & {
    returning(columns?: string | string[], key?: string): Promise<any | any[]>;
  };

  /**
   * Specify returning columns for insert/update operations
   */
  returning(columns?: string | string[]): this;

  /**
   * Insert and return selected columns (object for single, array for bulk)
   *
   * `key` names the generated key column used to read the row back on drivers
   * without `RETURNING` support; dialects with `RETURNING` ignore it.
   */
  insertReturning(
    values: Record<string, any> | Record<string, any>[],
    columns?: string | string[],
    key?: string
  ): Promise<any | any[]>;

  /**
   * Insert a new record and get the ID
   */
  insertGetId(values: Record<string, any>, sequence?: string): Promise<any>;

  /**
   * Insert the rows a select produces
   */
  insertUsing(columns: string[], query: SubSelect): Promise<number>;

  /**
   * Insert the rows a select produces, skipping the ones an index refuses
   */
  insertOrIgnoreUsing(columns: string[], query: SubSelect): Promise<number>;

  /**
   * Insert new records, or update the ones a unique index already holds
   */
  upsert(
    values: Record<string, any> | Record<string, any>[],
    uniqueBy: string | string[],
    update?: string[] | Record<string, any>
  ): Promise<number>;

  /**
   * Insert new records, skipping the rows a unique index refuses
   */
  insertOrIgnore(values: Record<string, any> | Record<string, any>[]): Promise<number>;

  /**
   * Update records
   */
  update(values: Record<string, any>): Promise<number>;

  /**
   * Delete records
   */
  delete(): Promise<number>;

  /**
   * Increment a column's value on every matching row
   */
  increment(column: string, amount?: number, extra?: Record<string, any>): Promise<number>;

  /**
   * Decrement a column's value on every matching row
   */
  decrement(column: string, amount?: number, extra?: Record<string, any>): Promise<number>;

  /**
   * Add the given amounts to the given columns of every matching row
   */
  incrementEach(columns: Record<string, number | string>, extra?: Record<string, any>): Promise<number>;

  /**
   * Subtract the given amounts from the given columns of every matching row
   */
  decrementEach(columns: Record<string, number | string>, extra?: Record<string, any>): Promise<number>;

  /**
   * Truncate the table
   */
  truncate(): Promise<void>;

  /**
   * Lock the rows the statement reads
   */
  lock(value?: LockMode | boolean): this;

  /**
   * Lock the selected rows for an update statement
   */
  lockForUpdate(): this;

  /**
   * Lock the selected rows for a no-key-update statement
   */
  lockForNoKeyUpdate(): this;

  /**
   * Share-lock the selected rows
   */
  sharedLock(): this;

  /**
   * Run this statement against the write connection
   */
  useWritePdo(): this;

  /**
   * Get the SQL query string
   */
  toSql(): string;

  /**
   * Get the query with its bindings interpolated in, for debugging only.
   * The interpolated statement is never executed.
   */
  toRawSql(): string;

  /**
   * Get the bindings for the query
   */
  getBindings(): any[];
}
