/**
 * SQLite Grammar
 *
 * Compiles query state for SQLite (and the `better-sqlite3` driver).
 */

import type { DateWhereType, JoinType, WhereClause } from '@/Database/Contracts/QueryBuilderInterface';
import type { Expression } from '@/Database/Query/Expression';
import { QueryGrammar, type QueryState, type UpsertEntry } from './QueryGrammar';

/**
 * The `strftime` picture of each date part SQLite extracts.
 * Laravel: SQLiteGrammar::whereDate() and friends.
 */
const SQLITE_DATE_FORMATS: Record<string, string> = {
  date: '%Y-%m-%d',
  time: '%H:%M:%S',
  day: '%d',
  month: '%m',
  year: '%Y',
};

export class SqliteGrammar extends QueryGrammar {
  /**
   * SQLite quotes identifiers with double quotes.
   */
  protected readonly wrapGlyph = '"';

  /**
   * SQLite has had `RETURNING` since 3.35 (2021).
   */
  supportsReturning(): boolean {
    return true;
  }

  /**
   * `better-sqlite3` reports `lastInsertRowid` for a plain insert, so the
   * generated key does not need a `RETURNING` clause.
   */
  usesLastInsertId(): boolean {
    return true;
  }

  /**
   * Every SQLite build that ships with the driver answers `EXPLAIN`.
   * Laravel: Concerns\ExplainsQueries::explain()
   */
  supportsExplain(): boolean {
    return true;
  }

  compileExplain(query: QueryState): string {
    return `EXPLAIN ${this.compileSelect(query)}`;
  }

  /**
   * SQLite has no `TRUNCATE TABLE`; a `DELETE` without a where clause is its
   * equivalent.
   */
  compileTruncate(query: QueryState): string {
    return `DELETE FROM ${this.wrapTable(this.requireTable(query))}`;
  }

  /**
   * SQLite stores booleans as integers.
   */
  protected parameterizeBoolean(value: boolean): string {
    return value ? '1' : '0';
  }

  /**
   * SQLite locks whole transactions, never individual rows, so a row lock
   * contributes nothing to the statement.
   * Laravel: SQLiteGrammar::compileLock()
   */
  compileLock(query: QueryState): string {
    return '';
  }

  /**
   * SQLite cannot put ordering or limits inside a compound operand, so each
   * leg of a union is lifted into a subquery of its own.
   * Laravel: SQLiteGrammar::wrapUnion()
   */
  protected wrapUnion(sql: string): string {
    return `select * from (${sql})`;
  }

  /**
   * A case-sensitive `whereLike()` runs on `glob` (SQLite's `like` only ever
   * matches case-insensitively), so the clause carries the pattern form of the
   * binding with it.
   * Laravel: SQLiteGrammar::whereLike()
   */
  protected compileLikeOperator(where: WhereClause): string {
    if (where.caseSensitive !== true) {
      return super.compileLikeOperator(where);
    }

    return where.operator === 'not like' ? 'NOT GLOB' : 'GLOB';
  }

  /**
   * Rewrite a LIKE pattern into the GLOB pattern `glob` expects when
   * `whereLike()` asks for a case-sensitive match.
   * Laravel: SQLiteGrammar::prepareWhereLikeBinding()
   */
  prepareWhereLikeBinding(value: any, caseSensitive: boolean): any {
    if (caseSensitive !== true || typeof value !== 'string') {
      return value;
    }

    return value.replace(/[*?%_]/g, (char) => ({ '*': '[*]', '?': '[?]', '%': '*', _: '?' })[char] as string);
  }

  /**
   * SQLite's null-safe equality is the plain `IS` operator.
   * Laravel: SQLiteGrammar::whereNullSafeEquals()
   */
  protected nullSafeEqualsOperator(): string {
    return 'IS';
  }

  /**
   * SQLite compares dates through `strftime`, and the bound value is cast to
   * text so the comparison never inherits an affinity surprise.
   * Laravel: SQLiteGrammar::dateBasedWhere()
   */
  protected compileDateBasedWhere(type: DateWhereType, where: WhereClause): string {
    const format = SQLITE_DATE_FORMATS[type];
    const comparison = this.normalizeComparison(where.comparison);

    return `strftime('${format}', ${this.wrap(where.column)}) ${comparison} CAST(${this.parameter(where.value)} AS TEXT)`;
  }

  /**
   * SQLite understands JSON paths through `json_extract`.
   * Laravel: SQLiteGrammar::wrapJsonSelector()
   */
  protected wrapJsonSelector(value: string): string {
    const [field, path] = this.wrapJsonFieldAndPath(value);

    return `json_extract(${field}${path})`;
  }

  /**
   * Contains asks whether any element of the selected JSON equals the bound
   * value; `IS` gives the comparison the NULL-safe semantics the docs promise.
   * Laravel: SQLiteGrammar::compileJsonContains()
   */
  protected compileJsonContains(column: string | Expression, value: string): string {
    const [field, path] = this.wrapJsonFieldAndPath(column);

    return `EXISTS (SELECT 1 FROM json_each(${field}${path}) WHERE ${this.wrap('json_each.value')} IS ${value})`;
  }

  /**
   * SQLite has no overlap function, so the clause cross-matches the elements of
   * the two documents through `json_each`. The compared array arrives as JSON
   * text, which is what `json_each` reads.
   */
  protected compileJsonOverlaps(column: string | Expression, value: string): string {
    const [field, path] = this.wrapJsonFieldAndPath(column);

    return (
      `EXISTS (SELECT 1 FROM json_each(${field}${path}) AS "lhs", json_each(${value}) AS "rhs" ` +
      `WHERE "lhs"."type" = "rhs"."type" AND "lhs"."value" IS "rhs"."value")`
    );
  }

  /**
   * A key is there when extracting the path yields a type.
   * Laravel: SQLiteGrammar::compileJsonContainsKey()
   */
  protected compileJsonContainsKey(column: string | Expression): string {
    const [field, path] = this.wrapJsonFieldAndPath(column);

    return `json_type(${field}${path}) IS NOT NULL`;
  }

  /**
   * Laravel: SQLiteGrammar::compileJsonLength()
   */
  protected compileJsonLength(column: string | Expression, operator: string, value: string): string {
    const [field, path] = this.wrapJsonFieldAndPath(column);

    return `json_array_length(${field}${path}) ${operator} ${value}`;
  }

  /**
   * Element-wise comparison wants the value itself, not its JSON text.
   * Laravel: SQLiteGrammar::prepareBindingForJsonContains()
   */
  prepareBindingForJsonContains(binding: any): any {
    return binding;
  }

  /**
   * The only index hint SQLite has is `INDEXED BY`, it takes one index, and
   * it cannot name the rowid. Anything else is quietly dropped rather than
   * guessed at.
   * Laravel: SQLiteGrammar::compileIndexHint()
   */
  protected compileIndexHint(hint: { type: string; index: string }): string {
    if (hint.type !== 'force') {
      return '';
    }

    const indexes = hint.index.split(',').map((index) => index.trim());

    for (const index of indexes) {
      if (!/^[a-zA-Z0-9_$]+$/.test(index)) {
        throw new Error('Index name contains invalid characters.');
      }
    }

    if (indexes.length > 1 || indexes[0].toLowerCase() === 'primary') {
      return '';
    }

    return `INDEXED BY ${indexes[0]}`;
  }

  /**
   * SQLite has no lateral joins; the base refusal is the accurate answer.
   */
  compileJoinLateral(type: JoinType, expression: string): string {
    throw new Error('This database engine does not support lateral joins.');
  }

  /**
   * Insert a row, or skip it when the unique index refuses.
   * Laravel: SQLiteGrammar::compileInsertOrIgnore()
   */
  compileInsertOrIgnore(query: QueryState, records: Record<string, any>[]): string {
    return this.compileInsert(query, records).replace('INSERT INTO', 'INSERT OR IGNORE INTO');
  }

  /**
   * Insert the rows a select produces, skipping the ones an index refuses.
   * Laravel: SQLiteGrammar::compileInsertOrIgnoreUsing()
   */
  compileInsertOrIgnoreUsing(query: QueryState, columns: string[], sql: string): string {
    return this.compileInsertUsing(query, columns, sql).replace('INSERT INTO', 'INSERT OR IGNORE INTO');
  }

  /**
   * Insert and hand back what came out, skipping conflicts: an empty row list
   * is the answer to "the index already had this".
   * Laravel: SQLiteGrammar::compileInsertOrIgnoreReturning()
   */
  compileInsertOrIgnoreReturning(
    query: QueryState,
    records: Record<string, any>[],
    returning: string[],
    uniqueBy?: string[]
  ): string {
    return this.compileConflictInsertOrIgnoreReturning(query, records, returning, uniqueBy);
  }

  /**
   * Upserts read their conflicts off a unique index and take the new values
   * from the `excluded` pseudo-row.
   * Laravel: SQLiteGrammar::compileUpsert()
   */
  compileUpsert(query: QueryState, records: Record<string, any>[], uniqueBy: string[], update: UpsertEntry[]): string {
    return this.compileConflictUpsert(query, records, uniqueBy, update);
  }
}
