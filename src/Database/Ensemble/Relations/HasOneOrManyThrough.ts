/**
 * HasOneOrManyThrough Relationship (base)
 *
 * The shared query shape behind `hasOneThrough` and `hasManyThrough`: the
 * related rows are reached through an intermediate model, so every statement
 * the relation runs joins the through table onto the related table
 * (`posts INNER JOIN users ON users.id = posts.user_id`) and then filters or
 * correlates on the through table's own foreign key
 * (`users.country_id = <parent key>`).
 *
 * The join makes the relation's select ambiguous, so the related table is
 * selected explicitly and the through foreign key rides along under an alias
 * - `laravel_through_key`, the name Eloquent uses - which is what eager-loaded
 * rows are matched back to their parents by.
 *
 * Mirrors `Illuminate\Database\Eloquent\Relations\HasOneOrManyThrough`.
 */

import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleBuilder } from '@/Database/Ensemble/EnsembleBuilder';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { Relation } from './Relation';

/**
 * Attribute alias under which the through table's first key travels on every
 * related row, so matching never depends on the related model owning it
 */
const THROUGH_KEY_ALIAS = 'laravel_through_key';

export abstract class HasOneOrManyThrough<
  TRelated extends Ensemble,
  TThrough extends Ensemble,
  TParent extends Ensemble,
> extends Relation<TRelated, TParent> {
  /**
   * The intermediate model instance the relation walks through
   */
  protected throughParent: TThrough;

  /**
   * The foreign key on the through table pointing at the parent
   */
  protected firstKey: string;

  /**
   * The foreign key on the related table pointing at the through table
   */
  protected secondKey: string;

  /**
   * The parent's key that the first key references
   */
  protected localKey: string;

  /**
   * The through table's key that the second key references
   */
  protected secondLocalKey: string;

  /**
   * Whether trashed through parents stay in the query (they are excluded by
   * default when the through model soft deletes)
   */
  protected throughParentsTrashed = false;

  /**
   * Create a new has-one-or-many-through relationship instance
   */
  constructor(
    query: EnsembleBuilder<TRelated>,
    parent: TParent,
    throughParent: TThrough,
    firstKey: string,
    secondKey: string,
    localKey: string,
    secondLocalKey: string
  ) {
    super(query, parent);
    this.throughParent = throughParent;
    this.firstKey = firstKey;
    this.secondKey = secondKey;
    this.localKey = localKey;
    this.secondLocalKey = secondLocalKey;
    this.initializeRelation();
  }

  /**
   * Set the base constraints on the relation query
   *
   * The join is part of the relation's shape rather than of pointing at one
   * parent, so it runs even when the parent constraint is switched off; every
   * other query entry point reaches it through `constrainRelatedQuery`.
   */
  addConstraints(): void {
    this.performJoin();

    if (Relation['constraints']) {
      const parentKey = this.getParentKey();

      // Only add constraint if parent key exists
      if (parentKey !== null && parentKey !== undefined) {
        this.query.where(this.getQualifiedFirstKeyName(), '=', parentKey);
      }
    }
  }

  /**
   * Set the constraints for an eager load of the relation
   *
   * The where-in on the through key replaces the single-parent constraint
   * rather than joining it (base `getEager` runs the query with the parent
   * constraint switched off), so it answers every parent in one statement.
   */
  addEagerConstraints(models: TParent[]): void {
    this.performJoin();
    const keys = this.getKeys(models, this.localKey);
    this.query.whereIn(this.getQualifiedFirstKeyName(), keys);
  }

  /**
   * Join the through table onto the related table
   *
   * A soft-deleting through model keeps its trashed rows out of every shape
   * of the query, the way its own global scope keeps them out of its
   * selections.
   */
  protected performJoin(query: EnsembleBuilder<TRelated> = this.query): void {
    query.join(
      this.throughParent.getTable(),
      this.getQualifiedSecondLocalKeyName(),
      '=',
      this.getQualifiedSecondKeyName()
    );

    if (!this.throughParentsTrashed && this.throughParent.usesSoftDeletes()) {
      query.whereNull(this.throughParent.getQualifiedDeletedAtColumn());
    }
  }

  /**
   * The join (and the through model's soft-delete filter) is the SQL shape a
   * correlated sub-select or a grouped aggregate needs on top of the related
   * table, so both query kinds run it here.
   */
  constrainRelatedQuery(query: EnsembleBuilder<TRelated>): void {
    this.performJoin(query);
  }

  /**
   * Correlate a sub-select on the parent's local key: `countries.id`, paired
   * with the through table's `country_id` by the existence compare key.
   */
  protected getQualifiedParentKeyName(): string {
    return this.getQualifiedLocalKeyName();
  }

  /**
   * The through column a sub-select correlates with the parent
   */
  protected getExistenceCompareKey(): string {
    return this.getQualifiedFirstKeyName();
  }

  /**
   * Aggregates group related rows by the through table's copy of the parent key
   */
  getAggregateKeyColumn(): string {
    return this.getQualifiedFirstKeyName();
  }

  /**
   * The parent attribute a through-table key value belongs to
   */
  getAggregateParentKey(): string {
    return this.localKey;
  }

  /**
   * A correlated existence check joins through the parent's own table name, so
   * a relation passing through a model that shares it needs a table alias to
   * stay unambiguous - which Ensemble builders do not generate yet.
   */
  protected assertCorrelatable(): void {
    super.assertCorrelatable();

    if (this.throughParent.getTable() === this.parent.getTable()) {
      throw new Error(
        `Through relationship between [${this.parent.getTable()}] and [${this.throughParent.getTable()}] shares its ` +
          'parent table, which a correlated existence sub-select cannot resolve without a table alias.'
      );
    }
  }

  /**
   * Execute the query as a "select" statement, qualified against the join
   */
  async get(): Promise<TRelated[]> {
    this.ensureConstraints();

    return this.query.addSelect(...this.shouldSelect()).get();
  }

  /**
   * Get the select columns for the relation query
   *
   * A bare `*` on a join hands back the through table's columns too, and the
   * models hydrate the wrong `id` from them; the related table is named, and
   * the through key rides along under its alias for the matching step.
   */
  protected shouldSelect(columns: string[] = ['*']): string[] {
    if (columns.length === 1 && columns[0] === '*') {
      columns = [`${this.related.getTable()}.*`];
    }

    return [...columns, `${this.getQualifiedFirstKeyName()} as ${THROUGH_KEY_ALIAS}`];
  }

  /**
   * Build model dictionary keyed by the through key the query selected
   */
  protected buildDictionary(results: EnsembleCollection<TRelated>): Record<any, TRelated[]> {
    const dictionary: Record<any, TRelated[]> = {};

    for (const result of results) {
      const key = result.getAttribute(THROUGH_KEY_ALIAS);

      if (key !== null && key !== undefined) {
        if (!dictionary[key]) {
          dictionary[key] = [];
        }
        dictionary[key].push(result);
      }
    }

    return dictionary;
  }

  /**
   * Touch all of the related models for the relationship
   *
   * The grammar compiles no joined `UPDATE`, so touching runs as two plain
   * statements: the related keys come off this relation's own select, and the
   * write targets them by primary key - the same shape Eloquent's through
   * relations touch in.
   */
  async touch(): Promise<void> {
    const column = this.related.getUpdatedAtColumn();

    if (!column) {
      return;
    }

    const ids = (await this.get())
      .map((model) => model.getAttribute(this.related.getKeyName()))
      .filter((id) => id !== null && id !== undefined);

    if (ids.length === 0) {
      return;
    }

    const query = this.related.newInstance() as Ensemble;

    await query
      .newQuery()
      .whereIn(this.related.getKeyName(), ids)
      .update({ [column]: new Date() });
  }

  /**
   * The key value eager-loaded rows are matched back to by
   */
  protected getParentKey(): any {
    return this.parent.getAttribute(this.localKey);
  }

  /**
   * Include trashed through parents in the query
   *
   * The through model's own `withTrashed` belongs to its selections, not to
   * this join, so the relation names the exception for itself.
   */
  withTrashedParents(): this {
    this.throughParentsTrashed = true;
    return this;
  }

  /**
   * The foreign key on the through table pointing at the parent
   */
  getFirstKeyName(): string {
    return this.firstKey;
  }

  /**
   * The through table's parent key, named where it lives
   */
  getQualifiedFirstKeyName(): string {
    return this.qualifyColumn(this.firstKey, this.throughParent.getTable());
  }

  /**
   * The foreign key on the related table pointing at the through table
   */
  getForeignKeyName(): string {
    return this.secondKey;
  }

  /**
   * The related table's through key, named where it lives
   */
  getQualifiedSecondKeyName(): string {
    return this.qualifyColumn(this.secondKey);
  }

  /**
   * The parent's key the relation runs on
   */
  getLocalKeyName(): string {
    return this.localKey;
  }

  /**
   * The parent table's local key, named where it lives
   */
  getQualifiedLocalKeyName(): string {
    return this.qualifyColumn(this.localKey, this.parent.getTable());
  }

  /**
   * The through table's key the second key references
   */
  getSecondLocalKeyName(): string {
    return this.secondLocalKey;
  }

  /**
   * The through table's own key, named where it lives
   */
  getQualifiedSecondLocalKeyName(): string {
    return this.qualifyColumn(this.secondLocalKey, this.throughParent.getTable());
  }

  /**
   * The intermediate model instance the relation walks through
   */
  getThroughParent(): TThrough {
    return this.throughParent;
  }
}
