/**
 * Resource identification
 *
 * The derivation rules a JSON:API `type`/`id` fall back to when a resource
 * implements neither `toType()` nor `toId()`: ids come from the wrapped
 * model's key, types from the resource class name (PostResource → posts) or
 * - for the bare JsonApiResource - the model's morph alias / class name.
 * Laravel: ResolvesJsonApiElements::resolveResourceType()/resolveResourceIdentifier()
 */

import { MorphMap } from '@/Database/Ensemble/Relations/MorphMap';
import { Str } from '@/Support/Str';

/**
 * Whether the value behaves like a model with tracked relations - duck-typed
 * the way the JsonResource layer already checks relationLoaded/getRelation
 */
export function isModelResource(value: any): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.relationLoaded === 'function' &&
    typeof value.getRelation === 'function'
  );
}

/**
 * Whether the value carries a model key the resource ID can fall back to
 */
export function hasResourceKey(value: any): boolean {
  return value !== null && typeof value === 'object' && typeof value.getKey === 'function';
}

/**
 * Pluralise the last word of a snake-cased name, mirroring Laravel's
 * Stringable::pluralStudly() on an already-snake value
 */
function pluralizeLastWord(value: string): string {
  const segments = value.split('_');

  segments[segments.length - 1] = Str.plural(segments[segments.length - 1]);

  return segments.join('_');
}

/**
 * The resource type a named resource class derives from: the class basename
 * stripped of its `Resource` suffix, snake-cased and pluralised
 * Laravel: (new Stringable(static::class))->classBasename()->basename('Resource')->snake()->pluralStudly()
 */
export function typeForResourceClass(className: string): string {
  const base = className.endsWith('Resource') ? className.slice(0, -'Resource'.length) : className;

  if (base === '') {
    return '';
  }

  return pluralizeLastWord(Str.snake(base));
}

/**
 * The resource type a model derives from when wrapped by the bare
 * JsonApiResource: the morph alias when mapped, the class name otherwise
 * Laravel: Relation::getMorphAlias() + class_basename()
 */
export function typeForModel(model: any): string {
  if (model === null || model === undefined || typeof model !== 'object') {
    return '';
  }

  const ctor = model.constructor;

  if (typeof ctor?.name !== 'string' || ctor.name === '') {
    return '';
  }

  let alias: string = ctor.name;

  try {
    alias = MorphMap.getAlias(ctor) || ctor.name;
  } catch {
    // Models outside the Ensemble hierarchy have no morph map entry
  }

  return pluralizeLastWord(Str.snake(alias));
}
