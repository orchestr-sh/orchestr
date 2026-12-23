/**
 * SupportsDefaultModels Concern
 *
 * The read-side half of the Null Object pattern Eloquent puts behind
 * `withDefault`: when the relationship has no row, the relation hands back a
 * fresh *unsaved* instance of the related model instead of `null`, carrying
 * whatever defaults the definition asked for.
 *
 * Mirrors `Illuminate\Database\Eloquent\Relations\Concerns\SupportsDefaultModels`.
 * Three rules the subclasses inherit along with these methods:
 *
 * - A default is built, never written: nothing on the read path saves it, and
 *   because it is the related model's own instance it serializes like any other
 *   loaded relation - the attributes given here are what `toObject()` shows.
 * - A default is distinguishable from a persisted row by its `exists` flag, and
 *   from a plain `null` by being an instance at all: readers that opt into
 *   defaults get an object every time, readers that do not get `null`.
 * - Saving the default still works, because `newRelatedInstanceFor` seeds the
 *   link columns (the foreign key, and for morphs the type) the way `create`
 *   would, so `$user->profile->save()` writes a correctly linked row.
 */

import type { Ensemble } from '@/Database/Ensemble/Ensemble';
import { Relation } from '../Relation';

/**
 * What `withDefault` accepts: a plain map of default attributes, a callback that
 * fills the instance itself (and may return a different one), or a bare `true`
 * for an untouched blank model.
 */
export type DefaultModelDefinition<E extends Ensemble, P extends Ensemble> =
  | boolean
  | Record<string, any>
  | ((instance: E, parent: P) => E | void);

export abstract class SupportsDefaultModels<TRelated extends Ensemble, TParent extends Ensemble> extends Relation<
  TRelated,
  TParent
> {
  /**
   * The default-model definition, `undefined` while the relation reads null
   */
  protected defaultDefinition?: DefaultModelDefinition<TRelated, TParent>;

  /**
   * Return a new model instance in case the relationship does not exist
   *
   * The attributes are written through `setAttribute`, so they bypass mass
   * assignment the way Eloquent's `forceFill` does - a default is framework
   * intent, not request input.
   */
  withDefault(attributes: DefaultModelDefinition<TRelated, TParent> = true): this {
    this.defaultDefinition = attributes;

    return this;
  }

  /**
   * Determine if a default instance stands in for a missing model
   */
  hasDefault(): boolean {
    return this.defaultDefinition !== undefined && this.defaultDefinition !== false;
  }

  /**
   * Make a new related instance for the given model
   *
   * Subclasses seed whatever link columns a saved child would carry, so an
   * unsaved default is one `save()` away from becoming the real row.
   */
  protected newRelatedInstanceFor(parent: TParent): TRelated {
    return this.related.newInstance();
  }

  /**
   * Get the default instance for the relation, or null when none was asked for
   */
  protected getDefaultFor(parent: TParent): TRelated | null {
    if (!this.hasDefault()) {
      return null;
    }

    const definition = this.defaultDefinition as DefaultModelDefinition<TRelated, TParent>;
    const instance = this.newRelatedInstanceFor(parent);

    if (typeof definition === 'function') {
      return definition(instance, parent) ?? instance;
    }

    if (typeof definition === 'object') {
      for (const [key, value] of Object.entries(definition)) {
        instance.setAttribute(key, value);
      }
    }

    return instance;
  }
}
