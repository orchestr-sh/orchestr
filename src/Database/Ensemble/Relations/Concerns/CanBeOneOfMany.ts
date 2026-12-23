/**
 * CanBeOneOfMany Concern
 *
 * The one-of-many cardinality: a parent that owns many rows but wants a single
 * one of them - the latest, the oldest, the biggest - as a `HasOne`-shaped
 * relation, without loading every row to pick it in memory.
 *
 * Laravel builds the constraint by joining a grouped aggregate subselect onto the
 * relation query. Orchestr compiles the same idea with the portable shape of a
 * ranked row set: a sub-select that partitions the related rows by the column
 * linking them to their parent (and, for morphs, by their type column), ranks
 * each group by the aggregate column, and keeps the top ranks - so every parent
 * gets its own winner, ties break on the primary key, and the whole thing rides
 * inside the relation's own statement:
 *
 * ```sql
 * select * from "posts"
 * where "posts"."id" in (
 *   select "posts_one_of_many"."id" from (
 *     select "posts"."id",
 *            row_number() over (partition by "posts"."user_id"
 *                               order by "posts"."created_at" desc, "posts"."id" desc) as "one_of_many_row"
 *     from "posts"
 *   ) as "posts_one_of_many"
 *   where "posts_one_of_many"."one_of_many_row" <= 1
 * ) and "posts"."user_id" in (?, ?)
 * ```
 *
 * One statement for a thousand parents - no N+1 - and every column the ranking
 * names is qualified, so the derived table never collides with the outer query
 * sharing its table's name. SQLite, MySQL and PostgreSQL all speak this dialect.
 *
 * Mirrors `Illuminate\Database\Eloquent\Relations\Concerns\CanBeOneOfMany`.
 */

import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleBuilder } from '@/Database/Ensemble/EnsembleBuilder';
import type { DefaultModelDefinition } from './SupportsDefaultModels';
import { applyRankedGroupConstraint } from './RankedGroup';
import { SupportsDefaultModels } from './SupportsDefaultModels';

/**
 * The aggregates one-of-many relations rank by
 */
export type OneOfManyAggregate = 'min' | 'max';

/**
 * Extra constraints the winner is chosen within
 */
export type OneOfManyConstraints = (query: any) => void;

/**
 * One step of the ranking order
 */
interface OneOfManyOrdering {
  column: string;
  direction: 'asc' | 'desc';
}

export abstract class CanBeOneOfMany<TRelated extends Ensemble, TParent extends Ensemble> extends SupportsDefaultModels<
  TRelated,
  TParent
> {
  /**
   * Whether the relation reads ranked rows rather than the whole group
   */
  protected isOneOfMany = false;

  /**
   * The ranking, aggregate columns first and the primary key last
   */
  protected oneOfManyOrderings: OneOfManyOrdering[] = [];

  /**
   * How many ranked rows per parent the relation accepts
   */
  protected oneOfManyRows = 1;

  /**
   * Constraints that narrow the set the winner is chosen from
   */
  protected oneOfManyConstraints?: OneOfManyConstraints;

  /**
   * The relation's own query has received its winner constraint
   */
  private oneOfManyQueryConstrained = false;

  /**
   * Indicate that the relation is a single result of a larger one-to-many
   *
   * @param column - The column the aggregate runs over, or a map of column to
   *                 aggregate for a multi-step tie-break
   * @param aggregate - `min` or `max` when a single column is named
   * @param constraints - Callback narrowing the candidate rows, the way Eloquent
   *                      takes a closure alongside `ofMany`
   */
  ofMany(
    column: string | Record<string, OneOfManyAggregate>,
    aggregate: OneOfManyAggregate = 'max',
    constraints?: OneOfManyConstraints
  ): this {
    const requested = String(aggregate).toLowerCase();

    if (requested !== 'min' && requested !== 'max') {
      throw new Error(`Invalid aggregate [${aggregate}] used within ofMany relation. Available aggregates: MIN, MAX`);
    }

    const normalized = this.assertOneOfManyAggregates(
      typeof column === 'string'
        ? ([[column, requested]] as Array<[string, OneOfManyAggregate]>)
        : (Object.entries(column) as Array<[string, OneOfManyAggregate]>)
    );

    // Ties belong to the primary key unless the caller ranked it first, the way
    // Eloquent appends the key column with the same aggregate direction.
    const keyName = this.related.getKeyName();

    if (!normalized.some(([name]) => name === keyName || name.endsWith(`.${keyName}`))) {
      normalized.push([keyName, requested]);
    }

    this.oneOfManyOrderings = normalized.map(([name, func]) => ({
      column: this.qualifyColumn(name),
      direction: func === 'max' ? 'desc' : 'asc',
    }));

    return this.constrainOneOfMany(1, constraints);
  }

  /**
   * Indicate that the relation is the latest single result of the group
   *
   * The column defaults to the related model's `updated_at`, matching Eloquent.
   */
  latestOfMany(column?: string): this {
    return this.ofMany(column ?? this.updatedAt(), 'max');
  }

  /**
   * Indicate that the relation is the oldest single result of the group
   */
  oldestOfMany(column?: string): this {
    return this.ofMany(column ?? this.updatedAt(), 'min');
  }

  /**
   * Indicate that the relation takes just the first ranked row per parent
   *
   * The aggregate-free variant: one row per parent ordered by the primary key,
   * which turns the loose has-one read of a many-row group into a deterministic
   * single result without naming an aggregate column.
   */
  one(): this {
    return this.constrainOneOfMany(1);
  }

  /**
   * Indicate that the relation takes at most `value` ranked rows per parent
   *
   * A group limit: the same partition as `one()` with a wider rank window, so
   * eager loading stays one query however many parents are in play. Rows past
   * the window are excluded by the sub-select, not discarded in memory.
   */
  limit(value: number): this {
    const rows = Math.trunc(value);

    if (!Number.isFinite(value) || rows < 1) {
      throw new Error(`Invalid one-of-many limit [${value}]: expected a positive whole number.`);
    }

    return this.constrainOneOfMany(rows);
  }

  /**
   * Return a default model when the parent has no winning row
   *
   * The usual pair: the relation becomes one-of-many (latest, unless another
   * variant was chosen) and missing winners hydrate as unsaved defaults.
   */
  withDefaultOneOfMany(attributes: DefaultModelDefinition<TRelated, TParent> = true): this {
    if (!this.isOneOfMany) {
      this.latestOfMany();
    }

    return this.withDefault(attributes);
  }

  /**
   * Determine whether the relationship is a one-of-many relationship
   */
  isOneOfManyRelation(): boolean {
    return this.isOneOfMany;
  }

  /**
   * The columns that define a parent's group of candidate rows
   *
   * The foreign key is the group; polymorphic relations add their type column
   * so one shared table can rank several parent kinds side by side.
   */
  protected getOneOfManyGroupColumns(): string[] {
    return [this.getExistenceCompareKey()];
  }

  /**
   * Narrow the candidate rows to this relation's kind
   *
   * Polymorphic relations restrict the ranking to their own morph class; plain
   * relations already partition by the foreign key alone.
   */
  protected constrainOneOfManySubQuery(query: EnsembleBuilder<TRelated>): void {
    // Nothing beyond the group columns the ranking already partitions by.
  }

  /**
   * Add the relation's own SQL shape to a sub-select or aggregate query
   *
   * Existence checks and grouped aggregates route their fresh related query
   * through here, so a one-of-many relation counts and filters *winners* only -
   * the same rows a read would hand back.
   */
  constrainRelatedQuery(query: EnsembleBuilder<TRelated>): void {
    this.applyOneOfManyConstraints(query);
  }

  /**
   * Record the ranking the read paths will compile into the winner sub-select
   */
  protected constrainOneOfMany(rows: number, constraints?: OneOfManyConstraints): this {
    this.isOneOfMany = true;
    this.oneOfManyRows = rows;

    if (constraints) {
      this.oneOfManyConstraints = constraints;
    }

    if (this.oneOfManyOrderings.length === 0) {
      this.oneOfManyOrderings = [{ column: this.qualifyColumn(this.related.getKeyName()), direction: 'asc' }];
    }

    return this;
  }

  /**
   * Validate the aggregate names of a caller-supplied column map
   */
  protected assertOneOfManyAggregates(
    entries: Array<[string, OneOfManyAggregate]>
  ): Array<[string, OneOfManyAggregate]> {
    for (const [, func] of entries) {
      const lowered = String(func).toLowerCase();

      if (lowered !== 'min' && lowered !== 'max') {
        throw new Error(`Invalid aggregate [${func}] used within ofMany relation. Available aggregates: MIN, MAX`);
      }
    }

    return entries.map(([name, func]) => [name, func.toLowerCase() as OneOfManyAggregate]);
  }

  /**
   * Embed the winner sub-select in a query over the related table
   *
   * `query` is the relation's own builder for reads - guarded so direct and
   * eager constraints cannot double-apply it - or a fresh existence/aggregate
   * builder for sub-selects. The inner ranking mirrors the soft-delete state it
   * is given, so `withTrashed()` relations rank trashed candidates too.
   */
  protected applyOneOfManyConstraints(query: EnsembleBuilder<TRelated>): void {
    if (!this.isOneOfMany) {
      return;
    }

    if (query === this.query) {
      if (this.oneOfManyQueryConstrained) {
        return;
      }

      this.oneOfManyQueryConstrained = true;

      // With a window wider than one, the read may see several ranked rows:
      // mirror the ranking onto the relation query so `first()` and `get()`
      // return them in rank order. A single winner needs no ordering - the
      // sub-select already guarantees at most one row per parent.
      if (this.oneOfManyRows > 1) {
        for (const step of this.oneOfManyOrderings) {
          query.orderBy(step.column, step.direction);
        }
      }
    }

    applyRankedGroupConstraint(
      query,
      this.related,
      {
        partition: this.getOneOfManyGroupColumns(),
        orderings: this.oneOfManyOrderings,
        rows: this.oneOfManyRows,
      },
      (subQuery) => {
        if (this.oneOfManyConstraints) {
          this.oneOfManyConstraints(subQuery);
        }

        this.constrainOneOfManySubQuery(subQuery as EnsembleBuilder<TRelated>);
      }
    );
  }
}
