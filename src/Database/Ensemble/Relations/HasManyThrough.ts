/**
 * HasManyThrough Relationship
 *
 * Represents a one-to-many relationship through an intermediate model:
 * Country has many Posts through Users.
 */

import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { HasOneOrManyThrough } from './HasOneOrManyThrough';

export class HasManyThrough<
  TRelated extends Ensemble,
  TThrough extends Ensemble,
  TParent extends Ensemble,
> extends HasOneOrManyThrough<TRelated, TThrough, TParent> {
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
   * Get the results of the relationship
   */
  async getResults(): Promise<TRelated[]> {
    const parentKey = this.getParentKey();

    if (parentKey === null || parentKey === undefined) {
      return [];
    }

    return this.get();
  }
}
