/**
 * HasOneThrough Relationship
 *
 * Represents a one-to-one relationship through an intermediate model:
 * Country has one (the newest) Post through Users.
 */

import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { HasOneOrManyThrough } from './HasOneOrManyThrough';

export class HasOneThrough<
  TRelated extends Ensemble,
  TThrough extends Ensemble,
  TParent extends Ensemble,
> extends HasOneOrManyThrough<TRelated, TThrough, TParent> {
  /**
   * Initialize the relation on a set of models
   */
  initRelation(models: TParent[], relation: string): TParent[] {
    for (const model of models) {
      model.setRelation(relation, null);
    }

    return models;
  }

  /**
   * Match the eagerly loaded results to their parents
   *
   * The relation promises one model, so the first row an eager load found for
   * a parent wins and the rest are dropped.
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
   * Get the results of the relationship
   */
  async getResults(): Promise<TRelated | null> {
    const parentKey = this.getParentKey();

    if (parentKey === null || parentKey === undefined) {
      return null;
    }

    this.ensureConstraints();
    this.query.addSelect(...this.shouldSelect());

    const [model] = await this.query.limit(1).get();

    return model ?? null;
  }
}
