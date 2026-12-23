/**
 * MySQL Grammar
 *
 * Compiles query state for MySQL (the `mysql` / `mysql2` driver). MariaDB gets
 * the `MariaDbGrammar` subclass.
 *
 * Vector distance stays unsupported here: MySQL has no cosine-distance operator
 * and its `DISTANCE()` function only arrived in 9.0, which this grammar cannot
 * detect per server, so every vector query method fails on the grammar's
 * capability flag rather than emitting SQL an older MySQL would reject.
 */

import { QueryGrammar, type QueryState, type UpsertEntry } from './QueryGrammar';

/**
 * Quote a MySQL string literal.
 *
 * MySQL honours backslash escapes inside single quotes as well as the doubled
 * quote form, so both have to be written out for the literal to mean the same
 * thing on the server. Shared with the schema grammar so both compilers spell
 * literals identically.
 */
export function quoteMySqlLiteral(value: string): string {
  return `'${value.split('\\').join('\\\\').split("'").join("\\'")}'`;
}

export class MySqlGrammar extends QueryGrammar {
  /**
   * MySQL quotes identifiers with backticks.
   */
  protected readonly wrapGlyph = '`';

  /**
   * MySQL has no `RETURNING` clause; the generated key comes from the driver
   * result instead.
   */
  supportsReturning(): boolean {
    return false;
  }

  /**
   * MySQL reports `insertId` on the result header of a plain insert.
   */
  usesLastInsertId(): boolean {
    return true;
  }

  /**
   * MySQL booleans are tinyint values.
   */
  protected parameterizeBoolean(value: boolean): string {
    return value ? '1' : '0';
  }

  /**
   * MySQL string literals honour backslash escapes as well as doubled quotes.
   */
  protected quoteLiteral(value: string): string {
    return quoteMySqlLiteral(value);
  }

  /**
   * End of a quoted region, skipping over backslash escapes as MySQL does.
   */
  protected endOfQuoted(sql: string, start: number, quote: string): number {
    let index = start + 1;

    while (index < sql.length) {
      const char = sql[index];

      if (char === '\\') {
        index += 2;
        continue;
      }

      if (char === quote) {
        if (sql[index + 1] === quote) {
          index += 2;
          continue;
        }

        return index + 1;
      }

      index += 1;
    }

    return sql.length;
  }

  /**
   * InnoDB row locks: `FOR UPDATE` for writers, `LOCK IN SHARE MODE` for
   * readers that want the row to stay put.
   * Laravel: MySqlGrammar::compileLock()
   */
  compileLock(query: QueryState): string {
    return query.lock === 'update' ? 'FOR UPDATE' : query.lock === 'share' ? 'LOCK IN SHARE MODE' : '';
  }

  /**
   * MySQL skips conflicting rows with `INSERT IGNORE`; the keyword sits inside
   * the statement rather than behind an `ON CONFLICT` clause.
   * Laravel: MySqlGrammar::compileInsertOrIgnore()
   */
  compileInsertOrIgnore(query: QueryState, records: Record<string, any>[]): string {
    return this.compileInsert(query, records).replace('INSERT INTO', 'INSERT IGNORE INTO');
  }

  /**
   * Upserts ride `ON DUPLICATE KEY UPDATE`, which decides the conflict from
   * any unique index - the `uniqueBy` columns are MySQL's to pick, so the
   * caller's list is not carried into the statement. The new values come from
   * `VALUES(column)`, the row the insert tried to write. An insert-or-ignore
   * that reports which rows it skipped would need `RETURNING`, which MySQL
   * does not have, so that method keeps the base refusal.
   * Laravel: MySqlGrammar::compileUpsert()
   */
  compileUpsert(query: QueryState, records: Record<string, any>[], uniqueBy: string[], update: UpsertEntry[]): string {
    if (update.length === 0) {
      return this.compileInsert(query, records);
    }

    const sets = update.map(([column, value]) =>
      value === undefined ? `${this.wrap(column)} = VALUES(${this.wrap(column)})` : `${this.wrap(column)} = ?`
    );

    return `${this.compileInsert(query, records)} ON DUPLICATE KEY UPDATE ${sets.join(', ')}`;
  }
}
