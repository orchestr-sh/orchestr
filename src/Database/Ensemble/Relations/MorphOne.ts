/**
 * MorphOne Relationship
 *
 * Represents a polymorphic one-to-one relationship
 * Example: Post has one Image (where Image belongs to many types)
 *
 * The morph variant of the one-of-many cardinals: ranking partitions by the
 * foreign key *and* the type column, so one shared table can hold winners for
 * several parent kinds without them competing, and the winner sub-select is
 * restricted to this parent's morph class just like the read itself is.
 */

import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleBuilder } from '@/Database/Ensemble/EnsembleBuilder';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { CanBeOneOfMany } from './Concerns/CanBeOneOfMany';
import { MorphMap } from './MorphMap';
import { Relation } from './Relation';

export class MorphOne<TRelated extends Ensemble, TParent extends Ensemble> extends CanBeOneOfMany<TRelated, TParent> {
  /**
   * The foreign key of the parent model (e.g., 'imageable_id')
   */
  protected foreignKey: string;

  /**
   * The morph type column (e.g., 'imageable_type')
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
   * Create a new morph one relationship instance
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

      this.applyOneOfManyConstraints(this.query);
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
   * morph type column joins the correlation - and, for a one-of-many relation,
   * the winner ranking narrows those rows before the correlation is added.
   */
  constrainRelatedQuery(query: EnsembleBuilder<TRelated>): void {
    query.where(this.qualifyColumn(this.morphType), '=', this.morphClass);

    super.constrainRelatedQuery(query);
  }

  /**
   * A morph group is the key and the type together: two parent kinds that share
   * a key value must not compete for one winner row.
   */
  protected getOneOfManyGroupColumns(): string[] {
    return [this.getExistenceCompareKey(), this.qualifyColumn(this.morphType)];
  }

  /**
   * The ranking only sees rows of this morph class, so a key collision with
   * another parent type cannot steal the winner slot.
   */
  protected constrainOneOfManySubQuery(query: EnsembleBuilder<TRelated>): void {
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

    this.applyOneOfManyConstraints(this.query);
  }

  /**
   * Initialize the relation on a set of models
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
   * Make a new related instance for the given model
   *
   * A default carries both link columns, so saving it inserts a row this
   * relation would actually find.
   */
  protected newRelatedInstanceFor(parent: TParent): TRelated {
    const instance = this.related.newInstance();

    instance.setAttribute(this.foreignKey, parent.getAttribute(this.localKey));
    instance.setAttribute(this.morphType, this.morphClass);

    return instance;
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
   * Save a model and set the foreign key and morph type
   */
  async save(model: TRelated): Promise<TRelated> {
    model.setAttribute(this.foreignKey, this.getParentKey());
    model.setAttribute(this.morphType, this.morphClass);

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
