/**
 * MorphMany Relationship
 *
 * Represents a polymorphic one-to-many relationship
 * Example: Post has many Comments (where Comment belongs to many types)
 */

import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleBuilder } from '@/Database/Ensemble/EnsembleBuilder';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { applyRankedGroupConstraint, type RankedGroupOrdering } from './Concerns/RankedGroup';
import { MorphMap } from './MorphMap';
import { MorphOne } from './MorphOne';
import { Relation } from './Relation';

export class MorphMany<TRelated extends Ensemble, TParent extends Ensemble> extends Relation<TRelated, TParent> {
  /**
   * The foreign key of the parent model (e.g., 'commentable_id')
   */
  protected foreignKey: string;

  /**
   * The morph type column (e.g., 'commentable_type')
   */
  protected morphType: string;

  /**
   * The local key of the parent model
   */
  protected localKey: string;

  /**
   * The morph class name or alias
   */
  protected morphClass: string;

  /**
   * Rows per parent asked for by `limit()`
   */
  protected groupLimit?: number;

  /**
   * The relation query has received its group-limit sub-select
   */
  private groupLimitApplied = false;

  /**
   * Create a new morph many relationship instance
   */
  constructor(
    query: EnsembleBuilder<TRelated>,
    parent: TParent,
    name: string,
    type: string | null,
    id: string | null,
    localKey: string
  ) {
    super(query, parent);

    this.morphType = type || `${name}_type`;
    this.foreignKey = id || `${name}_id`;
    this.localKey = localKey;
    this.morphClass = this.getMorphClass();

    this.initializeRelation();
  }

  /**
   * Set the base constraints on the relation query
   */
  addConstraints(): void {
    if (Relation['constraints']) {
      const parentKey = this.getParentKey();

      // Only add constraints if parent key exists
      if (parentKey !== null && parentKey !== undefined) {
        this.query.where(this.foreignKey, '=', parentKey).where(this.morphType, '=', this.morphClass);
      }

      this.applyGroupLimit();
    }
  }

  /**
   * Correlate a sub-select on the parent's local key, not its primary key
   */
  protected getQualifiedParentKeyName(): string {
    return this.qualifyColumn(this.localKey, this.parent.getTable());
  }

  /**
   * The related column a sub-select correlates with the parent
   */
  protected getExistenceCompareKey(): string {
    return this.qualifyColumn(this.foreignKey);
  }

  /**
   * A polymorphic sub-select is only the rows of this parent's type, so the
   * morph type column joins the correlation.
   */
  constrainRelatedQuery(query: EnsembleBuilder<TRelated>): void {
    query.where(this.qualifyColumn(this.morphType), '=', this.morphClass);
  }

  /**
   * Aggregates group related rows by their morph foreign key
   */
  getAggregateKeyColumn(): string {
    return this.getExistenceCompareKey();
  }

  /**
   * The parent attribute a morph key value belongs to
   */
  getAggregateParentKey(): string {
    return this.localKey;
  }

  /**
   * Set the constraints for an eager load of the relation
   */
  addEagerConstraints(models: TParent[]): void {
    const keys = this.getKeys(models, this.localKey);
    this.query.whereIn(this.foreignKey, keys).where(this.morphType, '=', this.morphClass);

    this.applyGroupLimit();
  }

  /**
   * Take the relation's first row per parent as a morph-one relation
   *
   * The polymorphic twin of `HasMany::one()`: the same query builder, foreign
   * key and type column, re-viewed as a has-one for the one-of-many variants.
   */
  one(): MorphOne<TRelated, TParent> {
    const morphOne = new MorphOne<TRelated, TParent>(
      this.query,
      this.parent,
      this.morphName(),
      this.morphType,
      this.foreignKey,
      this.localKey
    );

    morphOne['constraintsApplied'] = this.constraintsApplied;

    return morphOne;
  }

  /**
   * Keep at most `value` rows per parent
   *
   * A group limit like `HasMany::limit()`, partitioned by the key *and* type so
   * a shared table trims each parent kind's rows by itself.
   */
  limit(value: number): this {
    const rows = Math.trunc(value);

    if (!Number.isFinite(value) || rows < 1) {
      throw new Error(`Invalid one-of-many limit [${value}]: expected a positive whole number.`);
    }

    this.groupLimit = rows;

    return this;
  }

  /**
   * Alias of `limit()`, the name Eloquent's builder answers to as well
   */
  take(value: number): this {
    return this.limit(value);
  }

  /**
   * Embed the group-limit ranking in the relation query, once
   */
  protected applyGroupLimit(): void {
    if (this.groupLimit === undefined || this.groupLimitApplied) {
      return;
    }

    this.groupLimitApplied = true;

    const orderings = this.query
      .getOrderings()
      .filter((order) => typeof order.column === 'string')
      .map(
        (order): RankedGroupOrdering => ({
          column: String(order.column),
          direction: order.direction === 'desc' ? 'desc' : 'asc',
        })
      );

    orderings.push({ column: this.qualifyColumn(this.related.getKeyName()), direction: 'asc' });

    applyRankedGroupConstraint(
      this.query,
      this.related,
      {
        partition: [this.getExistenceCompareKey(), this.qualifyColumn(this.morphType)],
        orderings,
        rows: this.groupLimit,
      },
      (subQuery) => {
        subQuery.where(this.qualifyColumn(this.morphType), '=', this.morphClass);
      }
    );
  }

  /**
   * The relation name morph-one defaults its columns from
   */
  protected morphName(): string {
    return this.foreignKey.replace(/_id$/, '');
  }

  /**
   * Initialize the relation on a set of models
   */
  initRelation(models: TParent[], relation: string): TParent[] {
    for (const model of models) {
      model.setRelation(relation, []);
    }

    return models;
  }

  /**
   * Match the eagerly loaded results to their parents
   */
  match(models: TParent[], results: EnsembleCollection<TRelated>, relation: string): TParent[] {
    const dictionary = this.buildDictionary(results);

    for (const model of models) {
      const key = model.getAttribute(this.localKey);

      if (key !== null && key !== undefined && dictionary[key]) {
        model.setRelation(relation, dictionary[key]);
      }
    }

    return models;
  }

  /**
   * Build model dictionary keyed by the relation's foreign key
   */
  protected buildDictionary(results: EnsembleCollection<TRelated>): Record<any, TRelated[]> {
    const dictionary: Record<any, TRelated[]> = {};

    for (const result of results) {
      const key = result.getAttribute(this.foreignKey);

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
   * Get the results of the relationship
   */
  async getResults(): Promise<TRelated[]> {
    if (!this.getParentKey()) {
      return [];
    }

    this.ensureConstraints();
    return this.query.get();
  }

  /**
   * Get the key value of the parent's local key
   */
  protected getParentKey(): any {
    return this.parent.getAttribute(this.localKey);
  }

  /**
   * Get the morph class for the parent
   */
  protected getMorphClass(): string {
    return MorphMap.getMorphedModel(this.parent);
  }

  /**
   * Get the foreign key for the relationship
   */
  getForeignKeyName(): string {
    return this.foreignKey;
  }

  /**
   * Get the morph type for the relationship
   */
  getMorphType(): string {
    return this.morphType;
  }

  /**
   * Get the local key for the relationship
   */
  getLocalKeyName(): string {
    return this.localKey;
  }

  /**
   * Make a new related instance
   */
  make(attributes: Record<string, any> = {}): TRelated {
    return this.related.newInstance(attributes);
  }

  /**
   * Create a new instance of the related model
   */
  async create(attributes: Record<string, any> = {}): Promise<TRelated> {
    const instance = this.make(attributes);

    // Set both the foreign key and morph type
    instance.setAttribute(this.foreignKey, this.getParentKey());
    instance.setAttribute(this.morphType, this.morphClass);

    await instance.save();

    return instance;
  }

  /**
   * Create multiple related instances
   */
  async createMany(records: Record<string, any>[]): Promise<TRelated[]> {
    const instances: TRelated[] = [];

    for (const record of records) {
      instances.push(await this.create(record));
    }

    return instances;
  }

  /**
   * Save a model and set the foreign key and morph type
   */
  async save(model: TRelated): Promise<TRelated> {
    model.setAttribute(this.foreignKey, this.getParentKey());
    model.setAttribute(this.morphType, this.morphClass);

    await model.save();

    return model;
  }

  /**
   * Update all related models
   */
  async update(attributes: Record<string, any>): Promise<number> {
    const parentKey = this.getParentKey();

    // No parent key means no constrained query: skip instead of writing the table.
    if (parentKey === null || parentKey === undefined) {
      return 0;
    }

    const updatedAtColumn = this.related.getUpdatedAtColumn();
    if (updatedAtColumn) {
      attributes[updatedAtColumn] = new Date();
    }

    this.ensureConstraints();

    return this.query.update(attributes);
  }

  /**
   * Touch all related rows of this relation's group
   *
   * The parent-key and morph-class constraints are applied before the update, so
   * a touch only ever stamps this parent's rows of this type.
   */
  async touch(): Promise<void> {
    const parentKey = this.getParentKey();

    if (parentKey === null || parentKey === undefined) {
      return;
    }

    this.ensureConstraints();
    await super.touch();
  }
}
