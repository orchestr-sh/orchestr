/**
 * PostgreSQL Grammar
 *
 * Compiles query state for PostgreSQL (the `postgres` / `postgres.js` driver).
 */

import type { Expression } from '@/Database/Query/Expression';
import { QueryGrammar, type QueryState, type UpsertEntry } from './QueryGrammar';

export class PostgresGrammar extends QueryGrammar {
  /**
   * PostgreSQL quotes identifiers with double quotes.
   */
  protected readonly wrapGlyph = '"';

  /**
   * PostgreSQL supports `RETURNING` on all data-modifying statements.
   */
  supportsReturning(): boolean {
    return true;
  }

  /**
   * pgvector gives every supported operator, so the vector query methods run
   * here once the extension is installed.
   */
  supportsVectorDistance(): boolean {
    return true;
  }

  /**
   * pgvector's cosine-distance operator: `<=>` between the column and the
   * bound vector parameter. The driver receives the vector as a text parameter,
   * which pgvector casts to `vector` when resolving the operator.
   */
  compileVectorDistanceExpression(column: string | Expression): string {
    return `(${this.wrap(column)} <=> ?)`;
  }

  /**
   * PostgreSQL gives no generated key back for a plain insert, so
   * `insertGetId()` asks for the key column with `RETURNING`.
   */
  usesLastInsertId(): boolean {
    return false;
  }

  /**
   * Compile the insert with the generated key column appended, so the caller can
   * read it straight out of the returned row instead of assuming a column name.
   */
  compileInsertGetId(query: QueryState, record: Record<string, any>, sequence?: string): string {
    const column = this.generatedKeyColumn(query, sequence);

    return `${this.compileInsert(query, [record])} RETURNING ${this.wrap(column)}`;
  }

  /**
   * PostgreSQL row locks: `FOR UPDATE` blocks other writers, `FOR SHARE` lets
   * readers and shared lockers coexist.
   * Laravel: PostgresGrammar::compileLock()
   */
  compileLock(query: QueryState): string {
    return query.lock === 'update' ? 'FOR UPDATE' : query.lock === 'share' ? 'FOR SHARE' : '';
  }

  /**
   * Insert a row, or let the conflict pass by it.
   * Laravel: PostgresGrammar::compileInsertOrIgnore()
   */
  compileInsertOrIgnore(query: QueryState, records: Record<string, any>[]): string {
    return `${this.compileInsert(query, records)} ON CONFLICT DO NOTHING`;
  }

  /**
   * The conflict-skipping insert that still reports what it wrote; naming the
   * unique columns narrows the skip to exactly those indexes.
   * Laravel: PostgresGrammar::compileInsertOrIgnoreReturning()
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
   * Upserts refresh the colliding row from the `excluded` pseudo-row, the same
   * shape SQLite uses.
   * Laravel: PostgresGrammar::compileUpsert()
   */
  compileUpsert(query: QueryState, records: Record<string, any>[], uniqueBy: string[], update: UpsertEntry[]): string {
    return this.compileConflictUpsert(query, records, uniqueBy, update);
  }
}
