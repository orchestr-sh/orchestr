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
  | 'in'
  | 'not in'
  | 'between'
  | 'not between';

export type OrderDirection = 'asc' | 'desc';

export type JoinType = 'inner' | 'left' | 'right' | 'cross';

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
   * and an `exists` clause stores the sub-select the grammar wraps.
   */
  column: string | Expression;
  operator: WhereOperator | string;
  value: any;
  boolean: 'and' | 'or';
  /**
   * Set by `whereColumn()`: the clause compares two columns, so `value` holds
   * the name of the other column and nothing is bound for it.
   */
  compare?: 'column';
}

export interface JoinClause {
  type: JoinType;
  table: string;
  first: string;
  operator?: string;
  second?: string;
}

export interface OrderByClause {
  /**
   * The column to sort by. `orderByVectorDistance()` stores the compiled
   * distance expression here, so a grammar-emit value - never caller SQL.
   */
  column: string | Expression;
  direction: OrderDirection;
}

export interface HavingClause {
  column: string;
  operator: string;
  value: any;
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
   * Add a basic where clause
   */
  where(column: string, operator?: WhereOperator | any, value?: any): this;

  /**
   * Add an "or where" clause
   */
  orWhere(column: string, operator?: WhereOperator | any, value?: any): this;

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
  whereBetween(column: string, values: [any, any]): this;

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
   * Add a where clause that compares two columns
   */
  whereColumn(first: string, operator?: any, second?: any, boolean?: 'and' | 'or'): this;

  /**
   * Add an "or where" clause that compares two columns
   */
  orWhereColumn(first: string, operator?: any, second?: any): this;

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
   * Add an order by clause
   */
  orderBy(column: string, direction?: OrderDirection): this;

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
   * Add a group by clause
   */
  groupBy(...columns: string[]): this;

  /**
   * Add a having clause
   */
  having(column: string, operator?: string, value?: any): this;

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
   * Truncate the table
   */
  truncate(): Promise<void>;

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
