/**
 * Ranked Group Sub-Select
 *
 * The single place that compiles the "top N rows per parent" SQL every
 * one-of-many style relation runs on. The shape is portable across the three
 * grammars Orchestr ships - SQLite, MySQL and PostgreSQL - because
 * `row_number() over (partition by ... order by ...)` predates the window-
 * function baseline of all of them, and because the constraint embeds as one
 * raw where clause: a thousand parents still cost the relation a single
 * statement, so eager loading stays free of N+1 reads.
 *
 * ```sql
 * select * from "posts"
 * where "posts"."id" in (
 *   select "posts_one_of_many"."id" from (
 *     select "posts"."id",
 *            row_number() over (partition by "posts"."user_id"
 *                              order by "posts"."created_at" desc, "posts"."id" desc) as "one_of_many_row"
 *     from "posts"
 *   ) as "posts_one_of_many"
 *   where "posts_one_of_many"."one_of_many_row" <= 1
 * )
 * ```
 *
 * Every column the ranking names is qualified, so the derived table - which
 * reads the same table the outer query is on - never leaves a reference
 * ambiguous. The inner select mirrors the soft-delete scope the outer query
 * carries and runs the related model's global scopes at compile time.
 */

import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleBuilder } from '@/Database/Ensemble/EnsembleBuilder';

/**
 * One step of the ranking order
 */
export interface RankedGroupOrdering {
  column: string;
  direction: 'asc' | 'desc';
}

/**
 * The ranking the group constraint applies
 */
export interface RankedGroupRanking {
  /**
   * The columns that define a group: the relation's qualified foreign key, and
   * for polymorphic relations the type column as well
   */
  partition: string[];

  /**
   * The ranking steps, first to last
   */
  orderings: RankedGroupOrdering[];

  /**
   * How many ranked rows per group the constraint keeps
   */
  rows: number;
}

/**
 * Column alias the rank rides under inside the derived table
 */
const RANK_COLUMN = 'one_of_many_row';

/**
 * The derived-table alias for a related table's winners
 */
export function rankedGroupAlias(table: string): string {
  return `${table}_one_of_many`;
}

/**
 * Constrain `query` to the top `rows` ranked rows of its own table's groups
 *
 * @param query - The relation-shaped query being constrained (over the related
 *                table); the sub-select is embedded as one where clause
 * @param related - The related model, used to start the ranking's own query
 * @param ranking - Group column, ranking steps and window width
 * @param constrain - Callback narrowing the candidate rows before ranking
 */
export function applyRankedGroupConstraint(
  query: EnsembleBuilder<any>,
  related: Ensemble,
  ranking: RankedGroupRanking,
  constrain?: (subQuery: EnsembleBuilder<any>) => void
): void {
  const grammar = query.getGrammar();
  const table = related.getTable();
  const keyName = related.getKeyName();
  const keyColumn = `${table}.${keyName}`;

  const partition = ranking.partition.map((column) => grammar.wrap(column)).join(', ');
  const ordering = ranking.orderings.map((step) => `${grammar.wrap(step.column)} ${step.direction}`).join(', ');

  const inner = related.newQuery();

  if (query.isWithTrashed()) {
    inner.withTrashed();
  }

  if (constrain) {
    constrain(inner);
  }

  const rank = `row_number() over (partition by ${partition}${ordering ? ` order by ${ordering}` : ''})`;

  inner
    .select(keyColumn)
    .addSelectRaw(`${rank} as ${grammar.wrap(RANK_COLUMN)}`)
    .applyScopes();

  const alias = rankedGroupAlias(table);

  query.whereRaw(
    `${grammar.wrap(keyColumn)} in (` +
      `select ${grammar.wrap(`${alias}.${keyName}`)} ` +
      `from (${inner.toSql()}) as ${grammar.wrap(alias)} ` +
      `where ${grammar.wrap(`${alias}.${RANK_COLUMN}`)} <= ${Math.trunc(ranking.rows)})`,
    inner.getBindings()
  );
}
