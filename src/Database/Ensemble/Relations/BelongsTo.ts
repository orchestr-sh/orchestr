/**
 * BelongsTo Relationship
 *
 * Represents an inverse one-to-one or many relationship
 *
 * The inverse relations are where Eloquent's default models live: `withDefault`
 * reads a missing owner as an unsaved model instead of null, and `chaperone()`
 * (with its `chaperoneWithDefault` pair) registers the lifecycle hooks that keep
 * the child's link to its owner current when the child is saved or deleted.
 */

import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleBuilder } from '@/Database/Ensemble/EnsembleBuilder';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { ChaperonesInverse } from './Concerns/ChaperonesInverse';
import { Relation } from './Relation';

export class BelongsTo<TRelated extends Ensemble, TParent extends Ensemble> extends ChaperonesInverse<
  TRelated,
  TParent
> {
  /**
   * The foreign key of the parent model
   */
  protected foreignKey: string;

  /**
   * The associated key on the parent model
   */
  protected ownerKey: string;

  /**
   * The name of the relationship
   */
  protected relationName: string;

  /**
   * Create a new belongs to relationship instance
   */
  constructor(
    query: EnsembleBuilder<TRelated>,
    parent: TParent,
    foreignKey: string,
    ownerKey: string,
    relationName: string
  ) {
    super(query, parent);
    this.foreignKey = foreignKey;
    this.ownerKey = ownerKey;
    this.relationName = relationName;
    this.initializeRelation();
  }

  /**
   * Set the base constraints on the relation query
   */
  addConstraints(): void {
    if (Relation['constraints']) {
      const foreignKeyValue = this.getForeignKeyValue();

      // Only add constraint if foreign key value exists
      if (foreignKeyValue !== null && foreignKeyValue !== undefined) {
        this.query.where(this.ownerKey, '=', foreignKeyValue);
      }
    }
  }

  /**
   * Correlate a sub-select through the foreign key the parent carries
   *
   * The inverse relationship points the other way: the related table holds the
   * row that is looked up, so its owner key is compared with the parent's
   * foreign key (`users.id = posts.user_id`).
   */
  getRelationExistenceQuery(query: EnsembleBuilder<TRelated>): EnsembleBuilder<TRelated> {
    this.assertCorrelatable();

    return query.whereColumn(this.getQualifiedOwnerKeyName(), '=', this.getQualifiedParentForeignKey());
  }

  /**
   * Aggregates group owner rows by their owner key
   */
  getAggregateKeyColumn(): string {
    return this.getQualifiedOwnerKeyName();
  }

  /**
   * The parent attribute that points at the owner row
   */
  getAggregateParentKey(): string {
    return this.foreignKey;
  }

  /**
   * The related table's key the relationship is defined on
   */
  getQualifiedOwnerKeyName(): string {
    return this.qualifyColumn(this.ownerKey);
  }

  /**
   * The parent table's foreign key column
   */
  getQualifiedParentForeignKey(): string {
    return this.qualifyColumn(this.foreignKey, this.parent.getTable());
  }

  /**
   * Set the constraints for an eager load of the relation
   */
  addEagerConstraints(models: TParent[]): void {
    const keys = this.getEagerModelKeys(models);
    this.query.whereIn(this.ownerKey, keys);
  }

  /**
   * Gather the keys from an array of related models
   */
  protected getEagerModelKeys(models: TParent[]): any[] {
    const keys: any[] = [];

    for (const model of models) {
      const value = model.getAttribute(this.foreignKey);

      if (value !== null && value !== undefined) {
        keys.push(value);
      }
    }

    return [...new Set(keys)];
  }

  /**
   * Initialize the relation on a set of models
   *
   * As with the direct read, a default goes on every model up front and the
   * match below only replaces it where an owner row was found.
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
      const key = model.getAttribute(this.foreignKey);

      if (key !== null && key !== undefined && dictionary[key]) {
        model.setRelation(relation, dictionary[key]);
      }
    }

    return models;
  }

  /**
   * Build model dictionary keyed by the relation's owner key
   */
  protected buildDictionary(results: EnsembleCollection<TRelated>): Record<any, TRelated> {
    const dictionary: Record<any, TRelated> = {};

    for (const result of results) {
      const key = result.getAttribute(this.ownerKey);

      if (key !== null && key !== undefined) {
        dictionary[key] = result;
      }
    }

    return dictionary;
  }

  /**
   * Get the results of the relationship
   *
   * A child without a foreign key has no owner to find, and an owner key that
   * points at a deleted row finds nothing either: with `withDefault` both cases
   * hand back an unsaved default, distinguishable from a persisted owner by its
   * `exists` flag; without one, they stay the `null` they have always been.
   */
  async getResults(): Promise<TRelated | null> {
    const foreignKeyValue = this.getForeignKeyValue();

    if (foreignKeyValue === null || foreignKeyValue === undefined) {
      return this.getDefaultFor(this.parent);
    }

    this.ensureConstraints();

    return (await this.query.first()) ?? this.getDefaultFor(this.parent);
  }

  /**
   * Get the value of the model's foreign key
   */
  protected getForeignKeyValue(): any {
    return this.parent.getAttribute(this.foreignKey);
  }

  /**
   * Get the foreign key for the relationship
   */
  getForeignKeyName(): string {
    return this.foreignKey;
  }

  /**
   * Get the owner key for the relationship
   */
  getOwnerKeyName(): string {
    return this.ownerKey;
  }

  /**
   * Get the name of the relationship
   */
  getRelationName(): string {
    return this.relationName;
  }

  /**
   * The child column the chaperone compares against the owner
   */
  protected getChaperoneForeignKey(): string {
    return this.foreignKey;
  }

  /**
   * The owner column the child's foreign key names
   */
  protected getChaperoneOwnerKey(): string {
    return this.ownerKey;
  }

  /**
   * A belongs-to owns one table, chosen when the relation was defined
   */
  protected getChaperoneOwnerTable(): string {
    return this.related.getTable();
  }

  /**
   * A static owner needs no morph type column
   */
  protected getChaperoneMorphType(): null {
    return null;
  }

  /**
   * The relation name the chaperone refreshes on its declaring model
   */
  protected chaperoneRelationName(): string {
    return this.relationName;
  }

  /**
   * Associate the model instance to the given parent
   */
  associate(model: TRelated | null): TParent {
    const ownerKey = model ? model.getAttribute(this.ownerKey) : null;

    this.parent.setAttribute(this.foreignKey, ownerKey);

    if (model) {
      this.parent.setRelation(this.relationName, model);
    } else {
      this.parent.unsetRelation(this.relationName);
    }

    return this.parent;
  }

  /**
   * Dissociate previously associated model from the given parent
   */
  dissociate(): TParent {
    this.parent.setAttribute(this.foreignKey, null);
    this.parent.setRelation(this.relationName, null);

    return this.parent;
  }

  /**
   * Touch all of the related models for the relationship
   *
   * The touch runs on the constrained relation query: the owner key the child
   * carries is applied first (Laravel applies it at construction time, Orchestr
   * does it lazily), so only this child's owner row is stamped. A child with no
   * foreign key owns no row to touch, and the update is skipped entirely.
   */
  async touch(): Promise<void> {
    const foreignKeyValue = this.getForeignKeyValue();

    if (foreignKeyValue === null || foreignKeyValue === undefined) {
      return;
    }

    this.ensureConstraints();
    await super.touch();
  }

  /**
   * Execute the query as a "select" statement
   * Override base to return single model instead of array
   */
  // @ts-expect-error - BelongsTo returns single model, not array
  async get(): Promise<TRelated | null> {
    return this.getResults();
  }

  /**
   * Get the relationship for eager loading
   *
   * The single-owner `get()` override above reads one parent's row; an eager
   * load of many parents must still return every owner row, or the matcher
   * has nothing to spread across them.
   */
  async getEager(): Promise<TRelated[]> {
    return BelongsTo.noConstraints(() => this.query.get());
  }

  /**
   * Update the parent model on the relationship
   *
   * A child without a foreign key owns no row to write: the constraint is only
   * applied when the key exists, so the update is skipped rather than running
   * against every row of the owner table.
   */
  async update(attributes: Record<string, any>): Promise<number> {
    const foreignKeyValue = this.getForeignKeyValue();

    if (foreignKeyValue === null || foreignKeyValue === undefined) {
      return 0;
    }

    this.ensureConstraints();

    return this.query.update(attributes);
  }

  /**
   * Get the default foreign key name for the relationship
   */
  protected getDefaultForeignKeyName(): string {
    return this.snake(this.relationName) + '_' + this.related.getKeyName();
  }

  /**
   * Convert a string to snake case
   */
  protected snake(value: string): string {
    return value
      .replace(/([A-Z])/g, '_$1')
      .toLowerCase()
      .replace(/^_/, '');
  }
}
