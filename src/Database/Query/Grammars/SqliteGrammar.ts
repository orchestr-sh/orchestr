/**
 * SQLite Grammar
 *
 * Compiles query state for SQLite (and the `better-sqlite3` driver).
 */

import { QueryGrammar, type QueryState, type UpsertEntry } from './QueryGrammar';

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
   * Insert a row, or skip it when the unique index refuses.
   * Laravel: SQLiteGrammar::compileInsertOrIgnore()
   */
  compileInsertOrIgnore(query: QueryState, records: Record<string, any>[]): string {
    return this.compileInsert(query, records).replace('INSERT INTO', 'INSERT OR IGNORE INTO');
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
