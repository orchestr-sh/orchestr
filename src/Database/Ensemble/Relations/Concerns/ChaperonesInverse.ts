/**
 * ChaperonesInverse Concern
 *
 * The lifecycle half of what Eloquent calls a chaperone: an inverse relation
 * (`BelongsTo`, and the morph inverse `MorphTo`) marked with `chaperone()` keeps
 * the two rows it connects looked-after as the declaring model moves through its
 * lifecycle, the way Laravel's `$touches` keeps an owner's clock honest:
 *
 * - on **save**, the owner row is *touched*: the configured touch columns - by
 *   default the owner's `updated_at` - are stamped with the current time;
 * - on **delete**, the child is *cleaned*: the reference from the declaring row
 *   to its owner is nulled (`dissociate` semantics), so a soft-deleted row stops
 *   pinning an owner it no longer reads, and a departing model is flushed from
 *   memory and from the table it survives in alike.
 *
 * Both writes are plain query-builder updates against the tables, not model
 * saves: no lifecycle event fires for them, so a chaperone touch can never
 * re-enter the chaperone of another model and loop. A relation that also opts
 * into `withDefault` (`chaperoneWithDefault`) additionally hands readers an
 * unsaved default model where the owner is missing - the link columns it carries
 * come from the same keys this chaperone runs on.
 *
 * The definition registers once per class and relation name the first time the
 * relation is resolved (directly, through `load`, or through an eager load), and
 * every later save/delete of that class runs through the registry.
 */

import type { Ensemble } from '@/Database/Ensemble/Ensemble';
import { MorphMap } from '../MorphMap';
import { SupportsDefaultModels, type DefaultModelDefinition } from './SupportsDefaultModels';

/**
 * What a chaperone needs to know about one inverse link, captured from a live
 * relation instance so re-registering the same relation replaces its config
 */
export interface ChaperoneLink {
  /**
   * The relation method name, used to refresh a loaded relation in memory
   */
  relationName: string;

  /**
   * The declaring (child) model class the hooks run for
   */
  childClass: Function;

  /**
   * The declaring model's table and key: what `clean()` addresses
   */
  childTable: string;
  childKeyName: string;

  /**
   * The child's column that holds the owner key, and the owner column it matches
   */
  foreignKey: string;
  ownerKey: string;

  /**
   * The owner's table - resolved per row through the type column when null
   */
  ownerTable: string | null;

  /**
   * The child's morph type column, for a polymorphic inverse
   */
  morphType: string | null;

  /**
   * The columns `touch()` stamps, defaulting to the owner's updated-at column
   */
  columns: string[] | null;

  /**
   * A prototype of the owner model, when the class is static (belongs-to)
   */
  owner: Ensemble | null;
}

/**
 * Class-level store of registered chaperones
 *
 * Mirrors the shape of `ObserverRegistry`: static per-model configuration that
 * the model lifecycle consults, keyed so redefining a relation re-registers it
 * rather than stacking duplicate hooks.
 */
export class ChaperoneRegistry {
  protected static links = new Map<Function, Map<string, ChaperoneLink>>();

  /**
   * Record (or replace) one chaperoned inverse relation for a model class
   */
  static register(link: ChaperoneLink): void {
    let byRelation = this.links.get(link.childClass);

    if (!byRelation) {
      byRelation = new Map();
      this.links.set(link.childClass, byRelation);
    }

    byRelation.set(link.relationName, link);
  }

  /**
   * The chaperone links declared by a model class, in definition order
   */
  static forModel(modelClass: Function): ChaperoneLink[] {
    const byRelation = this.links.get(modelClass);

    return byRelation ? [...byRelation.values()] : [];
  }

  /**
   * Drop registered chaperones: one class, one relation, or everything
   */
  static clear(modelClass?: Function, relationName?: string): void {
    if (!modelClass) {
      this.links.clear();
      return;
    }

    if (relationName === undefined) {
      this.links.delete(modelClass);
      return;
    }

    this.links.get(modelClass)?.delete(relationName);
  }

  /**
   * Run a model's chaperones for one lifecycle phase
   *
   * `save` stamps the owners this model points at; `delete` cleans the model's
   * own reference away before its row goes soft or hard.
   */
  static async run(model: Ensemble, phase: 'save' | 'delete'): Promise<void> {
    for (const link of this.forModel(model.constructor)) {
      if (phase === 'save') {
        await touchThroughLink(model, link);
      } else {
        await cleanThroughLink(model, link);
      }
    }
  }
}

/**
 * The owner a link points at for this child row, plus the table it lives in
 *
 * A morph inverse names its owner per row through the type column, so the
 * resolution happens at write time; an unregistered type simply has no owner.
 */
function resolveOwner(child: Ensemble, link: ChaperoneLink): { owner: Ensemble; table: string } | null {
  if (link.owner && link.ownerTable) {
    return { owner: link.owner, table: link.ownerTable };
  }

  const type = link.morphType ? child.getAttribute(link.morphType) : null;

  if (!type) {
    return null;
  }

  const OwnerClass = MorphMap.getClass(String(type));

  if (!OwnerClass) {
    return null;
  }

  const owner = new OwnerClass();

  return { owner, table: owner.getTable() };
}

/**
 * Touch the owner row this child points at, and any copy loaded in memory
 *
 * The write goes to the query builder directly - like Laravel's relation
 * `touch()` - so the owner's own lifecycle never runs and a chain of chaperones
 * cannot loop through model events.
 */
async function touchThroughLink(child: Ensemble, link: ChaperoneLink): Promise<void> {
  const ownerKeyValue = child.getAttribute(link.foreignKey);

  if (ownerKeyValue === null || ownerKeyValue === undefined) {
    return;
  }

  const resolved = resolveOwner(child, link);

  if (!resolved) {
    return;
  }

  // `withoutTouching()` keeps the owner's clock exactly where it was. The
  // question goes to the owner class - the row the stamp would land on - and
  // only the ignore list is consulted: a chaperone configured with custom
  // columns still stamps them for an owner that has no `updated_at`, the way
  // it always has.
  const ownerClass = (resolved.owner as object).constructor as any;

  if (ownerClass && typeof ownerClass.touchesIgnoredFor === 'function' && ownerClass.touchesIgnoredFor(ownerClass)) {
    return;
  }

  const names =
    link.columns && link.columns.length > 0
      ? link.columns
      : [resolved.owner.getUpdatedAtColumn()].filter((column): column is string => typeof column === 'string');

  if (names.length === 0) {
    return;
  }

  const time = new Date();
  const values: Record<string, any> = {};

  for (const name of names) {
    values[name] = time;
  }

  await child.getConnection().table(resolved.table).where(link.ownerKey, '=', ownerKeyValue).update(values);

  // A loaded owner copy is no longer stale once its row is stamped; syncing it
  // through `setComputedAttribute` keeps the instance readable without making it
  // dirty, so nothing later writes the same stamp back. The check is duck-typed
  // rather than `instanceof` to keep this module out of Ensemble's import graph.
  const loaded = child.getRelation(link.relationName);
  const isModel = loaded !== null && typeof loaded === 'object' && typeof loaded.getKey === 'function';

  if (isModel && loaded.getKey() === ownerKeyValue) {
    for (const name of names) {
      loaded.setComputedAttribute(name, time);
    }
  }
}

/**
 * Null the child's reference to its owner as the child goes away
 *
 * Persisted first so a soft-deleted row no longer points at its owner, then
 * mirrored in memory with dissociate semantics: attribute cleared, loaded
 * relation reset.
 */
async function cleanThroughLink(child: Ensemble, link: ChaperoneLink): Promise<void> {
  const ownerKeyValue = child.getAttribute(link.foreignKey);

  if (ownerKeyValue === null || ownerKeyValue === undefined) {
    child.unsetRelation(link.relationName);

    return;
  }

  const values: Record<string, any> = { [link.foreignKey]: null };

  if (link.morphType) {
    values[link.morphType] = null;
  }

  await child.getConnection().table(link.childTable).where(link.childKeyName, '=', child.getKey()).update(values);

  child.setAttribute(link.foreignKey, null);

  if (link.morphType) {
    child.setAttribute(link.morphType, null);
  }

  child.setRelation(link.relationName, null);
}

/**
 * Base class for inverse relations that can be marked `chaperone()`
 *
 * The relation itself contributes the keys the hooks run on; everything else is
 * shared.
 *
 * Mirrors how Eloquent puts `chaperone()` on the inverse relation definitions.
 */
export abstract class ChaperonesInverse<
  TRelated extends Ensemble,
  TParent extends Ensemble,
> extends SupportsDefaultModels<TRelated, TParent> {
  /**
   * Mark this inverse relation as chaperoning the owner
   *
   * @param columns - touch columns for the owner row; defaults to the owner's
   *                  `updated_at` column, and skips the touch when the owner
   *                  model has no timestamps at all
   */
  chaperone(columns?: string | string[]): this {
    this.registerChaperone(columns);

    return this;
  }

  /**
   * Chaperone the owner *and* hydrate a default model when it is missing
   *
   * The combination the docs call "chaperone with default": the lifecycle hooks
   * of `chaperone()` with `withDefault()` behind the read, so an orphaned child
   * still resolves to an unsaved owner-shaped instance carrying the configured
   * defaults.
   */
  chaperoneWithDefault(attributes: DefaultModelDefinition<TRelated, TParent> = true): this {
    this.withDefault(attributes);
    this.registerChaperone(undefined);

    return this;
  }

  /**
   * Whether this relation was defined with `chaperone()`
   */
  isChaperoning(): boolean {
    return ChaperoneRegistry.forModel(this.parent.constructor).some(
      (link) => link.relationName === this.chaperoneRelationName()
    );
  }

  /**
   * Hand the definition to the registry, keyed by class and relation name
   */
  protected registerChaperone(columns?: string | string[]): void {
    ChaperoneRegistry.register({
      relationName: this.chaperoneRelationName(),
      childClass: this.parent.constructor,
      childTable: this.parent.getTable(),
      childKeyName: this.parent.getKeyName(),
      foreignKey: this.getChaperoneForeignKey(),
      ownerKey: this.getChaperoneOwnerKey(),
      ownerTable: this.getChaperoneOwnerTable(),
      morphType: this.getChaperoneMorphType(),
      columns: columns === undefined ? null : typeof columns === 'string' ? [columns] : columns,
      owner: this.getChaperoneOwnerTable() ? this.related : null,
    });
  }

  /**
   * The child column holding the owner key
   */
  protected abstract getChaperoneForeignKey(): string;

  /**
   * The owner column the child's foreign key matches
   */
  protected abstract getChaperoneOwnerKey(): string;

  /**
   * The owner's table, or null when its type is chosen per row
   */
  protected abstract getChaperoneOwnerTable(): string | null;

  /**
   * The child's morph type column, or null for a static owner
   */
  protected abstract getChaperoneMorphType(): string | null;

  /**
   * The relation name the hooks refresh on `touch` and reset on `clean`
   */
  protected abstract chaperoneRelationName(): string;
}
