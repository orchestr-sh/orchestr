/**
 * HasMany Relationship
 *
 * Represents a one-to-many relationship
 */

import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleBuilder } from '@/Database/Ensemble/EnsembleBuilder';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { applyRankedGroupConstraint, type RankedGroupOrdering } from './Concerns/RankedGroup';
import { HasOne } from './HasOne';
import { Relation } from './Relation';

export class HasMany<TRelated extends Ensemble, TParent extends Ensemble> extends Relation<TRelated, TParent> {
  /**
   * The foreign key of the parent model
   */
  protected foreignKey: string;

  /**
   * The local key of the parent model
   */
  protected localKey: string;

  /**
   * Rows per parent asked for by `limit()`
   */
  protected groupLimit?: number;

  /**
   * The relation query has received its group-limit sub-select
   */
  private groupLimitApplied = false;

  /**
   * Create a new has many relationship instance
   */
  constructor(query: EnsembleBuilder<TRelated>, parent: TParent, foreignKey: string, localKey: string) {
    super(query, parent);
    this.foreignKey = foreignKey;
    this.localKey = localKey;
    this.initializeRelation();
  }

  /**
   * Set the base constraints on the relation query
   */
  addConstraints(): void {
    if (Relation['constraints']) {
      const parentKey = this.getParentKey();

      // Only add constraint if parent key exists
      if (parentKey !== null && parentKey !== undefined) {
        this.query.where(this.foreignKey, '=', parentKey);
      }

      this.applyGroupLimit();
    }
  }

  /**
   * Correlate a sub-select on the parent's local key, not its primary key:
   * `posts.id = comments.post_id`, or whichever pair the relationship names.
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
   * Aggregates group related rows by their foreign key
   */
  getAggregateKeyColumn(): string {
    return this.getExistenceCompareKey();
  }

  /**
   * The parent attribute a foreign key value belongs to
   */
  getAggregateParentKey(): string {
    return this.localKey;
  }

  /**
   * Set the constraints for an eager load of the relation
   */
  addEagerConstraints(models: TParent[]): void {
    const keys = this.getKeys(models, this.localKey);
    this.query.whereIn(this.foreignKey, keys);

    this.applyGroupLimit();
  }

  /**
   * Take the relation's first row per parent as a has-one relation
   *
   * The many-to-one conversion Eloquent spells `$this->orders()->one()`: the
   * returned `HasOne` shares this relation's query, so constraints already
   * applied to it - and any one-of-many ranking added after the conversion -
   * belong to the same statement.
   */
  one(): HasOne<TRelated, TParent> {
    const hasOne = new HasOne<TRelated, TParent>(this.query, this.parent, this.foreignKey, this.localKey);

    // The conversion hands the query builder to the has-one view; whatever this
    // relation would have constrained at execution time is either already on the
    // shared query or would double-constrain the one now owned by the HasOne.
    hasOne['constraintsApplied'] = this.constraintsApplied;

    return hasOne;
  }

  /**
   * Keep at most `value` rows per parent
   *
   * A group limit, not a statement limit: the ranking sub-select trims every
   * parent's rows to the window, so an eager load of a thousand parents still
   * costs one query and each parent still gets its own rows. The relation's
   * current orders rank the window, with the primary key breaking ties.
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

    // The window ranks by the relation's own orders - expression orders (vector
    // distance) have no name to rank by, so those steps fall to the tie-break.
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

    // Mirror the tie-break onto the relation query so eager-loaded and direct
    // collections come back in rank order, never driver order.
    this.query.orderBy(this.qualifyColumn(this.related.getKeyName()), 'asc');

    applyRankedGroupConstraint(this.query, this.related, {
      partition: this.getGroupLimitPartition(),
      orderings,
      rows: this.groupLimit,
    });
  }

  /**
   * The columns that define a parent's group for the limit
   */
  protected getGroupLimitPartition(): string[] {
    return [this.getExistenceCompareKey()];
  }

  /**
   * Initialize the relation on a set of models
   */
  initRelation(models: TParent[], relation: string): TParent[] {
    for (const model of models) {
      model.setRelation(relation, new EnsembleCollection<TRelated>());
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
        model.setRelation(relation, new EnsembleCollection<TRelated>(dictionary[key]));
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
   * Get the foreign key for the relationship
   */
  getForeignKeyName(): string {
    return this.foreignKey;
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

    instance.setAttribute(this.foreignKey, this.getParentKey());

    await instance.save();

    return instance;
  }

  /**
   * Create an array of new instances of the related model
   */
  async createMany(records: Record<string, any>[]): Promise<TRelated[]> {
    const instances: TRelated[] = [];

    for (const record of records) {
      instances.push(await this.create(record));
    }

    return instances;
  }

  /**
   * Create a new instance and set the foreign key
   */
  async save(model: TRelated): Promise<TRelated> {
    model.setAttribute(this.foreignKey, this.getParentKey());

    await model.save();

    return model;
  }

  /**
   * Save multiple models with the foreign key set
   */
  async saveMany(models: TRelated[]): Promise<TRelated[]> {
    for (const model of models) {
      await this.save(model);
    }

    return models;
  }

  /**
   * Find a related model by its primary key
   */
  async find(id: any): Promise<TRelated | null> {
    return this.query.where(this.related.getKeyName(), '=', id).first();
  }

  /**
   * Find multiple related models by their primary keys
   */
  async findMany(ids: any[]): Promise<TRelated[]> {
    return this.query.whereIn(this.related.getKeyName(), ids).get();
  }

  /**
   * Find a related model by its primary key or throw an exception
   */
  async findOrFail(id: any): Promise<TRelated> {
    const result = await this.find(id);

    if (!result) {
      throw new Error(`Model not found with id: ${id}`);
    }

    return result;
  }

  /**
   * Get the first related model matching the attributes or create it
   */
  async firstOrCreate(attributes: Record<string, any>, values: Record<string, any> = {}): Promise<TRelated> {
    let query = this.query.clone();

    // Apply each attribute as a where clause
    for (const [key, value] of Object.entries(attributes)) {
      query = query.where(key, '=', value);
    }

    const instance = await query.first();

    if (instance) {
      return instance;
    }

    return this.create({ ...attributes, ...values });
  }

  /**
   * Update the parent model on the relationship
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
   * The parent-key constraint is applied before the update (Orchestr defers
   * constraints to query time), so a touch only ever stamps this parent's rows;
   * a parent without a key has no rows, and the write is skipped.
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
