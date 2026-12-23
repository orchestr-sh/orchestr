/**
 * HasOne Relationship
 *
 * Represents a one-to-one relationship, and the one result of a larger
 * one-to-many one: `latestOfMany`, `oldestOfMany` and `ofMany` rank the related
 * rows per parent inside the relation's own statement, and `withDefault` reads
 * a missing relation as an unsaved model instead of null.
 */

import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleBuilder } from '@/Database/Ensemble/EnsembleBuilder';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { CanBeOneOfMany } from './Concerns/CanBeOneOfMany';
import { Relation } from './Relation';

export class HasOne<TRelated extends Ensemble, TParent extends Ensemble> extends CanBeOneOfMany<TRelated, TParent> {
  /**
   * The foreign key of the parent model
   */
  protected foreignKey: string;

  /**
   * The local key of the parent model
   */
  protected localKey: string;

  /**
   * Create a new has one relationship instance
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

      this.applyOneOfManyConstraints(this.query);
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

    // One statement still covers every parent: the winner sub-select ranks per
    // group, so different parents get different winners out of the same query.
    this.applyOneOfManyConstraints(this.query);
  }

  /**
   * Initialize the relation on a set of models
   *
   * A parent with `withDefault` starts from its unsaved default; the match below
   * only overwrites it when the eager query actually found the parent's winner.
   */
  initRelation(models: TParent[], relation: string): TParent[] {
    for (const model of models) {
      model.setRelation(relation, this.getDefaultFor(model));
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
        model.setRelation(relation, dictionary[key][0]);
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
   *
   * A parent without a key can have no related row, and neither can one whose
   * winner query comes back empty: both fall to the default instance, which is
   * null until the relation asks for one.
   */
  async getResults(): Promise<TRelated | null> {
    const parentKey = this.getParentKey();

    if (parentKey === null || parentKey === undefined) {
      return this.getDefaultFor(this.parent);
    }

    this.ensureConstraints();

    return (await this.query.first()) ?? this.getDefaultFor(this.parent);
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
   * Make a new related instance for the given model
   *
   * A default carries the foreign key its row would need, so saving the model a
   * missing relation handed back inserts the relationship rather than an orphan.
   */
  protected newRelatedInstanceFor(parent: TParent): TRelated {
    const instance = this.related.newInstance();

    instance.setAttribute(this.foreignKey, parent.getAttribute(this.localKey));

    return instance;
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
   * Create a new instance and set the foreign key
   */
  async save(model: TRelated): Promise<TRelated> {
    model.setAttribute(this.foreignKey, this.getParentKey());

    await model.save();

    return model;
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
