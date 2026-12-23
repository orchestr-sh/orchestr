/**
 * MorphTo Relationship
 *
 * Represents a polymorphic inverse relationship
 * Example: Comment belongs to Post or Video (commentable)
 *
 * The morph variant of the inverse relations: like `BelongsTo` it supports
 * `withDefault` (a missing owner hydrates as an unsaved instance of the class
 * its own type column names) and `chaperone()`/`chaperoneWithDefault` - the
 * lifecycle hooks run per row, since the owner table is chosen by each child's
 * type column rather than by the relation definition.
 */

import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleBuilder } from '@/Database/Ensemble/EnsembleBuilder';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { ChaperonesInverse } from './Concerns/ChaperonesInverse';
import { MorphMap } from './MorphMap';

export class MorphTo<TParent extends Ensemble> extends ChaperonesInverse<Ensemble, TParent> {
  /**
   * The foreign key of the parent model (e.g., 'commentable_id')
   */
  protected foreignKey: string;

  /**
   * The morph type column (e.g., 'commentable_type')
   */
  protected morphType: string;

  /**
   * The owner key on the related model
   */
  protected ownerKey: string;

  /**
   * The name of the relationship
   */
  protected relationName: string;

  /**
   * Dictionary of models grouped by type
   */
  protected dictionary: Map<string, Map<any, Ensemble>> = new Map();

  /**
   * Models loaded by type
   */
  protected models: Map<string, Ensemble[]> = new Map();

  /**
   * Create a new morph to relationship instance
   */
  constructor(
    query: EnsembleBuilder<Ensemble>,
    parent: TParent,
    foreignKey: string,
    morphType: string,
    ownerKey: string,
    relationName: string
  ) {
    super(query, parent);
    this.foreignKey = foreignKey;
    this.morphType = morphType;
    this.ownerKey = ownerKey;
    this.relationName = relationName;
    // Don't call initializeRelation() - MorphTo doesn't add constraints in constructor
  }

  /**
   * Set the base constraints on the relation query
   * MorphTo doesn't use base constraints - queries are built per type
   */
  addConstraints(): void {
    // MorphTo doesn't add constraints here
    // Constraints are added dynamically based on type
  }

  /**
   * A polymorphic inverse relation has no single table to correlate with.
   *
   * The related table is chosen by each row's own type column, so an existence
   * check or aggregate would need one sub-select per type - Eloquent does that
   * with `hasMorph`, and Orchestr does not implement it yet.
   */
  getRelationExistenceQuery(): EnsembleBuilder<Ensemble> {
    throw this.subqueryNotSupported();
  }

  /**
   * @see getRelationExistenceQuery
   */
  getAggregateKeyColumn(): string {
    throw this.subqueryNotSupported();
  }

  /**
   * @see getRelationExistenceQuery
   */
  getAggregateParentKey(): string {
    throw this.subqueryNotSupported();
  }

  /**
   * Set the constraints for an eager load of the relation
   */
  addEagerConstraints(models: TParent[]): void {
    // Build dictionary grouped by type
    this.buildDictionary(models);
  }

  /**
   * Build dictionary of models grouped by morph type
   */
  protected buildDictionary(models: TParent[]): void {
    this.dictionary.clear();

    for (const model of models) {
      const type = model.getAttribute(this.morphType);
      const id = model.getAttribute(this.foreignKey);

      if (!type || id === null || id === undefined) {
        continue;
      }

      if (!this.dictionary.has(type)) {
        this.dictionary.set(type, new Map());
      }

      const typeDict = this.dictionary.get(type)!;
      typeDict.set(id, null as any); // Placeholder, will be replaced in match
    }
  }

  /**
   * Initialize the relation on a set of models
   *
   * A default for a morph inverse is resolved from each model's own type column
   * at read time, so parents that cannot name an owner class simply get null.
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
  match(models: TParent[], results: EnsembleCollection<Ensemble>, relation: string): TParent[] {
    // Match each model with its related parent
    for (const model of models) {
      const type = model.getAttribute(this.morphType);
      const id = model.getAttribute(this.foreignKey);

      if (!type || id === null || id === undefined) {
        model.setRelation(relation, this.getDefaultFor(model));
        continue;
      }

      const typeDict = this.dictionary.get(type);

      if (typeDict && typeDict.has(id)) {
        const related = typeDict.get(id);
        model.setRelation(relation, related ?? this.getDefaultFor(model));
      } else {
        model.setRelation(relation, this.getDefaultFor(model));
      }
    }

    return models;
  }

  /**
   * Get the eager loading results
   *
   * Nested paths registered on the relation ride along onto each type's own
   * query, the way Laravel merges the relation query's eager loads into the
   * per-type reads: a `commentable.images` load reaches every owner class
   * that has the relation.
   */
  async getEager(): Promise<Ensemble[]> {
    const allResults: Ensemble[] = [];
    const nested = this.query.getEagerLoads();

    for (const [type, ids] of this.dictionary.entries()) {
      const modelClass = MorphMap.getClass(type);

      if (!modelClass) {
        console.warn(`MorphTo: Unknown morph type "${type}". Did you forget to register it in MorphMap?`);
        continue;
      }

      const instance = new modelClass();
      const ownerQuery = instance.newQuery();

      if (Object.keys(nested).length > 0) {
        ownerQuery.with(nested);
      }

      const models = await ownerQuery.whereIn(this.ownerKey, Array.from(ids.keys())).get();

      // Store in dictionary for matching
      for (const model of models) {
        const key = model.getAttribute(this.ownerKey);
        const typeDict = this.dictionary.get(type);
        if (typeDict && typeDict.has(key)) {
          typeDict.set(key, model);
        }
      }

      allResults.push(...models);
    }

    return allResults;
  }

  /**
   * Get the results of the relationship
   *
   * The row is addressed through the class stored in the type column; a child
   * that names no owner - or whose owner row is gone - falls to the default
   * instance when the relation has one.
   */
  async getResults(): Promise<Ensemble | null> {
    const type = this.parent.getAttribute(this.morphType);
    const id = this.parent.getAttribute(this.foreignKey);

    if (!type || id === null || id === undefined) {
      return this.getDefaultFor(this.parent);
    }

    const modelClass = MorphMap.getClass(type);

    if (!modelClass) {
      console.warn(`MorphTo: Unknown morph type "${type}". Did you forget to register it in MorphMap?`);
      return null;
    }

    const instance = new modelClass();
    const owner = await instance.newQuery().where(this.ownerKey, '=', id).first();

    return owner ?? this.getDefaultFor(this.parent);
  }

  /**
   * Make a new related instance for the given model
   *
   * A morph default takes its class from the model's type column; callers check
   * that the type resolves before asking for one.
   */
  protected newRelatedInstanceFor(parent: TParent): Ensemble {
    const type = parent.getAttribute(this.morphType);
    const ModelClass = type ? MorphMap.getClass(String(type)) : undefined;

    if (!ModelClass) {
      throw new Error(`Cannot build a default for [${this.relationName}]: the morph type names no model.`);
    }

    return new ModelClass();
  }

  /**
   * Get the default value for this relation
   *
   * Morph inverses only default when the row names a class that actually exists
   * in the morph map; anything else reads as null rather than inventing a model.
   */
  protected getDefaultFor(parent: TParent): Ensemble | null {
    const type = parent.getAttribute(this.morphType);

    if (!this.hasDefault() || !type || !MorphMap.getClass(String(type))) {
      return null;
    }

    return super.getDefaultFor(parent);
  }

  /**
   * Associate the model instance to the parent model
   */
  associate(model: Ensemble | null): this {
    if (model === null) {
      return this.dissociate();
    }

    this.parent.setAttribute(this.foreignKey, model.getAttribute(this.ownerKey));
    this.parent.setAttribute(this.morphType, MorphMap.getMorphedModel(model));
    this.parent.setRelation(this.relationName, model);

    return this;
  }

  /**
   * Dissociate the model from the parent
   */
  dissociate(): this {
    this.parent.setAttribute(this.foreignKey, null);
    this.parent.setAttribute(this.morphType, null);
    this.parent.setRelation(this.relationName, null);

    return this;
  }

  /**
   * The child column the chaperone compares with the owner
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
   * The owner table is picked per row from the type column
   */
  protected getChaperoneOwnerTable(): null {
    return null;
  }

  /**
   * The child column holding the owner's class
   */
  protected getChaperoneMorphType(): string {
    return this.morphType;
  }

  /**
   * The relation name the chaperone refreshes on its declaring model
   */
  protected chaperoneRelationName(): string {
    return this.relationName;
  }

  /**
   * Get the foreign key value
   */
  protected getForeignKeyValue(): any {
    return this.parent.getAttribute(this.foreignKey);
  }

  /**
   * Get the morph type value
   */
  protected getMorphTypeValue(): string | null {
    return this.parent.getAttribute(this.morphType);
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
   * Get the owner key for the relationship
   */
  getOwnerKeyName(): string {
    return this.ownerKey;
  }
}
