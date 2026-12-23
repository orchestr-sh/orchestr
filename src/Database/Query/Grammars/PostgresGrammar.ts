/**
 * PostgreSQL Grammar
 *
 * Compiles query state for PostgreSQL (the `postgres` / `postgres.js` driver).
 */

import type { DateWhereType, FullTextOptions, JoinType, WhereClause } from '@/Database/Contracts/QueryBuilderInterface';
import type { Expression } from '@/Database/Query/Expression';
import { QueryGrammar, type QueryState, type UpsertEntry } from './QueryGrammar';

/**
 * The text-search configurations PostgreSQL ships with. An unknown language
 * falls back to `english` rather than breaking the statement.
 * Laravel: PostgresGrammar::validFullTextLanguages()
 */
const FULL_TEXT_LANGUAGES = [
  'arabic',
  'armenian',
  'basque',
  'catalan',
  'danish',
  'dutch',
  'english',
  'finnish',
  'french',
  'german',
  'greek',
  'hungarian',
  'indonesian',
  'irish',
  'italian',
  'japanese',
  'lithuanian',
  'nepali',
  'norwegian',
  'portuguese',
  'romanian',
  'russian',
  'serbian',
  'simple',
  'spanish',
  'swedish',
  'tamil',
  'turkish',
  'yiddish',
];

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
   * PostgreSQL answers `EXPLAIN` for selects.
   * Laravel: Concerns\ExplainsQueries::explain()
   */
  supportsExplain(): boolean {
    return true;
  }

  compileExplain(query: QueryState): string {
    return `EXPLAIN ${this.compileSelect(query)}`;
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
   * The null-safe comparison the base grammar spells is PostgreSQL's own
   * `IS NOT DISTINCT FROM`, so no override lives here.
   */

  /**
   * PostgreSQL row locks: `FOR UPDATE` blocks other writers, `FOR SHARE` lets
   * readers and shared lockers coexist, and `FOR NO KEY UPDATE` is the mode
   * only this dialect has.
   * Laravel: PostgresGrammar::compileLock()
   */
  compileLock(query: QueryState): string {
    switch (query.lock) {
      case 'update':
        return 'FOR UPDATE';
      case 'share':
        return 'FOR SHARE';
      case 'no key update':
        return 'FOR NO KEY UPDATE';
      default:
        return '';
    }
  }

  /**
   * PostgreSQL is the one dialect with a real no-key-update lock.
   * Laravel: PostgresGrammar::getNoKeyUpdateLock()
   */
  getNoKeyUpdateLock(): 'no key update' {
    return 'no key update';
  }

  /**
   * A case-insensitive `whereLike()` is PostgreSQL's `ILIKE`; its
   * case-sensitive form is the plain `LIKE`, which only needs a text cast when
   * the column is not already text.
   * Laravel: PostgresGrammar::whereLike()
   */
  protected compileLikeOperator(where: WhereClause): string {
    const negated = where.operator === 'not like' || where.operator === 'not ilike';

    if (where.caseSensitive === false) {
      return negated ? 'NOT ILIKE' : 'ILIKE';
    }

    if (where.caseSensitive === true) {
      return negated ? 'NOT LIKE' : 'LIKE';
    }

    return String(where.operator).toUpperCase();
  }

  /**
   * PostgreSQL likes match text, so the column gets an explicit cast first.
   * Laravel: PostgresGrammar::whereBasic()
   */
  protected wrapLikeColumn(column: string | Expression): string {
    return `${this.wrap(column)}::text`;
  }

  /**
   * PostgreSQL reads a date part by casting (`::date`) or extracting
   * (`extract(...)`); a JSON selector needs parentheses around the cast.
   * Laravel: PostgresGrammar::whereDate()/dateBasedWhere()
   */
  protected compileDateBasedWhere(type: DateWhereType, where: WhereClause): string {
    const column = this.wrap(where.column);
    const comparison = this.normalizeComparison(where.comparison);
    const value = this.parameter(where.value);

    if (type === 'date' || type === 'time') {
      const target = column.includes('->') ? `(${column})` : column;

      return `${target}::${type} ${comparison} ${value}`;
    }

    return `extract(${type} FROM ${column}) ${comparison} ${value}`;
  }

  /**
   * PostgreSQL reads JSON paths with the arrow operators, text-extracting the
   * final segment.
   * Laravel: PostgresGrammar::wrapJsonSelector()
   */
  protected wrapJsonSelector(value: string): string {
    const path = value.split('->');
    const field = this.wrapSegments(path.shift() as string);
    const attributes = this.wrapJsonPathAttributes(path);
    const attribute = attributes.pop() as string;

    return attributes.length > 0 ? `${field}->${attributes.join('->')}->>${attribute}` : `${field}->>${attribute}`;
  }

  /**
   * Quote each JSON path attribute; integers stay bare so they index arrays.
   * Laravel: PostgresGrammar::wrapJsonPathAttributes()
   */
  protected wrapJsonPathAttributes(path: string[], quote = "'"): string[] {
    return path
      .flatMap((attribute) => this.parseJsonPathArrayKeys(attribute))
      .map((attribute) => {
        if (/^-?\d+$/.test(attribute)) {
          return attribute;
        }

        let segment = attribute.split("'").join("''");

        if (quote !== "'") {
          segment = segment.split(quote).join(quote + quote);
        }

        return `${quote}${segment}${quote}`;
      });
  }

  /**
   * Split a trailing run of array subscripts off a path attribute.
   * Laravel: PostgresGrammar::parseJsonPathArrayKeys()
   */
  protected parseJsonPathArrayKeys(attribute: string): string[] {
    const match = attribute.match(/(\[[^\]]+\])+$/);

    if (!match) {
      return [attribute];
    }

    const key = attribute.slice(0, attribute.length - match[0].length);
    const subscripts: string[] = [];
    const pattern = /\[([^\]]+)\]/g;
    let subscript: RegExpExecArray | null;

    while ((subscript = pattern.exec(match[0])) !== null) {
      subscripts.push(subscript[1]);
    }

    return [key, ...subscripts].filter((segment) => segment !== '');
  }

  /**
   * Contains asks the `jsonb` containment operator. The selector is read in its
   * `->` form so the containment sees the document, not a text extraction.
   * Laravel: PostgresGrammar::compileJsonContains()
   */
  protected compileJsonContains(column: string | Expression, value: string): string {
    return `(${this.jsonbTarget(column)})::jsonb @> ${value}`;
  }

  /**
   * Overlaps asks whether the two arrays share an element. The has-key operator
   * `?|` cannot be emitted here - the placeholder rewriter would read its `?`
   * as a parameter - so the elements are matched through a lateral pair of
   * `jsonb_array_elements` instead.
   */
  protected compileJsonOverlaps(column: string | Expression, value: string): string {
    const target = this.jsonbTarget(column);

    return (
      `EXISTS (SELECT 1 FROM jsonb_array_elements((${target})::jsonb) AS "lhs", ` +
      `jsonb_array_elements((${value})::jsonb) AS "rhs" WHERE "lhs" = "rhs")`
    );
  }

  /**
   * A key is present when the object has it; a numeric path asks whether the
   * array is long enough to reach that index. `jsonb_exists` stands in for the
   * `??` operator for the same placeholder-rewriting reason as above.
   * Laravel: PostgresGrammar::compileJsonContainsKey()
   */
  protected compileJsonContainsKey(column: string | Expression): string {
    if (this.isExpression(column)) {
      return `jsonb_exists((${this.rawSql(column)})::jsonb, '')`;
    }

    const segments = column.split('->');
    const lastSegment = segments.pop() as string;
    let index: number | undefined;
    const bareIndex = /^-?\d+$/.test(lastSegment) ? Number(lastSegment) : undefined;

    if (bareIndex !== undefined) {
      index = bareIndex;
    } else {
      const match = lastSegment.match(/\[(-?\d+)\]$/);

      if (match) {
        segments.push(lastSegment.slice(0, lastSegment.length - match[0].length));
        index = Number(match[1]);
      }
    }

    const target = this.wrap(segments.join('->')).split('->>').join('->');

    if (index !== undefined) {
      const required = index < 0 ? Math.abs(index) : index + 1;

      return (
        `CASE WHEN jsonb_typeof((${target})::jsonb) = 'array' ` +
        `THEN jsonb_array_length((${target})::jsonb) >= ${required} ELSE false END`
      );
    }

    const key = lastSegment.split("'").join("''");

    return `coalesce(jsonb_exists((${target})::jsonb, '${key}'), false)`;
  }

  /**
   * Laravel: PostgresGrammar::compileJsonLength()
   */
  protected compileJsonLength(column: string | Expression, operator: string, value: string): string {
    return `jsonb_array_length((${this.jsonbTarget(column)})::jsonb) ${operator} ${value}`;
  }

  /**
   * PostgreSQL matches text with `to_tsvector(...) @@ to_tsquery(...)`, in one
   * of the four query-building functions, against one of the built-in language
   * configurations. A `vector` option matches a stored tsvector column, and
   * several columns are searched as one concatenated document.
   * Laravel: PostgresGrammar::whereFullText()
   */
  protected compileFullText(where: WhereClause): string {
    const options: FullTextOptions = where.options ?? {};
    let language = String(options.language ?? 'english');

    if (!FULL_TEXT_LANGUAGES.includes(language)) {
      language = 'english';
    }

    const columns = (where.columns ?? [])
      .map((column) =>
        options.vector === true ? this.wrap(column) : `to_tsvector('${language}', ${this.wrap(column)})`
      )
      .join(' || ');

    let mode = 'plainto_tsquery';

    if (options.mode === 'phrase') {
      mode = 'phraseto_tsquery';
    } else if (options.mode === 'websearch') {
      mode = 'websearch_to_tsquery';
    } else if (options.mode === 'raw') {
      mode = 'to_tsquery';
    }

    return `(${columns}) @@ ${mode}('${language}', ${this.parameter(where.value)})`;
  }

  /**
   * PostgreSQL joins laterally against `TRUE`.
   * Laravel: PostgresGrammar::compileJoinLateral()
   */
  compileJoinLateral(type: JoinType, expression: string): string {
    return `${type.toUpperCase()} JOIN LATERAL ${expression} ON TRUE`;
  }

  /**
   * Insert a row, or let the conflict pass by it.
   * Laravel: PostgresGrammar::compileInsertOrIgnore()
   */
  compileInsertOrIgnore(query: QueryState, records: Record<string, any>[]): string {
    return `${this.compileInsert(query, records)} ON CONFLICT DO NOTHING`;
  }

  /**
   * The conflict-skipping select insert: the rows the index refuses simply do
   * not conflict their way into the table.
   * Laravel: PostgresGrammar::compileInsertOrIgnoreUsing()
   */
  compileInsertOrIgnoreUsing(query: QueryState, columns: string[], sql: string): string {
    return `${this.compileInsertUsing(query, columns, sql)} ON CONFLICT DO NOTHING`;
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

  /**
   * The `->>`-form selector, rewritten to the `->` form that keeps the JSON
   * document - not its text extraction - for `jsonb` operations.
   */
  private jsonbTarget(column: string | Expression): string {
    return this.wrap(column).split('->>').join('->');
  }
}
