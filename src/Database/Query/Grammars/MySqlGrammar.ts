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

import type { FullTextOptions, JoinType, WhereClause } from '@/Database/Contracts/QueryBuilderInterface';
import type { Expression } from '@/Database/Query/Expression';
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
   * MySQL answers `EXPLAIN` for selects.
   * Laravel: Concerns\ExplainsQueries::explain()
   */
  supportsExplain(): boolean {
    return true;
  }

  compileExplain(query: QueryState): string {
    return `EXPLAIN ${this.compileSelect(query)}`;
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
   * A case-sensitive MySQL `LIKE` is spelled `LIKE BINARY`.
   * Laravel: MySqlGrammar::whereLike()
   */
  protected compileLikeOperator(where: WhereClause): string {
    const negated = where.operator === 'not like' || where.operator === 'not ilike';

    if (where.caseSensitive === true) {
      return negated ? 'NOT LIKE BINARY' : 'LIKE BINARY';
    }

    if (where.caseSensitive === false) {
      return negated ? 'NOT LIKE' : 'LIKE';
    }

    return String(where.operator).toUpperCase();
  }

  /**
   * MySQL's null-safe equality is the `<=>` operator.
   * Laravel: MySqlGrammar::whereNullSafeEquals()
   */
  protected nullSafeEqualsOperator(): string {
    return '<=>';
  }

  /**
   * The `DATE()`, `TIME()`, `DAY()`, `MONTH()` and `YEAR()` extractions the
   * base grammar spells are MySQL's own, so no date override lives here.
   */

  /**
   * InnoDB row locks: `FOR UPDATE` for writers, `LOCK IN SHARE MODE` for
   * readers that want the row to stay put. MySQL has no lighter no-key update
   * lock, so that mode arrives as the ordinary one.
   * Laravel: MySqlGrammar::compileLock()
   */
  compileLock(query: QueryState): string {
    switch (query.lock) {
      case 'update':
      case 'no key update':
        return 'FOR UPDATE';
      case 'share':
        return 'LOCK IN SHARE MODE';
      default:
        return '';
    }
  }

  /**
   * `RAND()` takes a numeric seed on MySQL, which makes a random order
   * reproducible per statement.
   * Laravel: MySqlGrammar::compileRandom()
   */
  compileRandom(seed?: string | number): string {
    if (seed === undefined || seed === '' || seed === null) {
      return 'RAND()';
    }

    const numeric = typeof seed === 'number' ? seed : Number(seed);

    if (!Number.isFinite(numeric)) {
      throw new Error('The seed value must be numeric.');
    }

    return `RAND(${Math.trunc(numeric)})`;
  }

  /**
   * MySQL reads JSON paths through `json_extract`, unquoting the scalar for a
   * plain comparison.
   * Laravel: MySqlGrammar::wrapJsonSelector()
   */
  protected wrapJsonSelector(value: string): string {
    const [field, path] = this.wrapJsonFieldAndPath(value);

    return `json_unquote(json_extract(${field}${path}))`;
  }

  /**
   * Laravel: MySqlGrammar::compileJsonContains()
   */
  protected compileJsonContains(column: string | Expression, value: string): string {
    const [field, path] = this.wrapJsonFieldAndPath(column);

    return `json_contains(${field}, ${value}${path})`;
  }

  /**
   * Laravel: MySqlGrammar::compileJsonOverlaps()
   */
  protected compileJsonOverlaps(column: string | Expression, value: string): string {
    const [field, path] = this.wrapJsonFieldAndPath(column);
    const target = path !== '' ? `json_extract(${field}${path})` : field;

    return `json_overlaps(${target}, ${value})`;
  }

  /**
   * Laravel: MySqlGrammar::compileJsonContainsKey()
   */
  protected compileJsonContainsKey(column: string | Expression): string {
    const [field, path] = this.wrapJsonFieldAndPath(column);

    return `ifnull(json_contains_path(${field}, 'one'${path}), 0)`;
  }

  /**
   * Laravel: MySqlGrammar::compileJsonLength()
   */
  protected compileJsonLength(column: string | Expression, operator: string, value: string): string {
    const [field, path] = this.wrapJsonFieldAndPath(column);

    return `json_length(${field}${path}) ${operator} ${value}`;
  }

  /**
   * MySQL matches full-text indexes with `MATCH ... AGAINST`, optionally in
   * boolean mode or with query expansion.
   * Laravel: MySqlGrammar::whereFullText()
   */
  protected compileFullText(where: WhereClause): string {
    const columns = where.columns && where.columns.length > 0 ? this.columnize(where.columns) : '*';
    const options: FullTextOptions = where.options ?? {};
    const boolean = options.mode === 'boolean';
    const mode = boolean ? ' IN BOOLEAN MODE' : ' IN NATURAL LANGUAGE MODE';
    const expanded = options.expanded === true && !boolean ? ' WITH QUERY EXPANSION' : '';

    return `MATCH (${columns}) AGAINST (${this.parameter(where.value)}${mode}${expanded})`;
  }

  /**
   * MySQL 8 has lateral derived tables, and they join against `TRUE`.
   * Laravel: MySqlGrammar::compileJoinLateral()
   */
  compileJoinLateral(type: JoinType, expression: string): string {
    return `${type.toUpperCase()} JOIN LATERAL ${expression} ON TRUE`;
  }

  /**
   * MySQL hints accept several index names and every hint kind.
   * Laravel: MySqlGrammar::compileIndexHint()
   */
  protected compileIndexHint(hint: { type: string; index: string }): string {
    for (const index of hint.index.split(',')) {
      if (!/^[a-zA-Z0-9_$]+$/.test(index.trim())) {
        throw new Error('Index name contains invalid characters.');
      }
    }

    switch (hint.type) {
      case 'use':
        return `USE INDEX (${hint.index})`;
      case 'force':
        return `FORCE INDEX (${hint.index})`;
      default:
        return `IGNORE INDEX (${hint.index})`;
    }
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
   * The same `INSERT IGNORE` prefix for a select-fed insert.
   * Laravel: MySqlGrammar::compileInsertOrIgnoreUsing()
   */
  compileInsertOrIgnoreUsing(query: QueryState, columns: string[], sql: string): string {
    return this.compileInsertUsing(query, columns, sql).replace('INSERT INTO', 'INSERT IGNORE INTO');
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
