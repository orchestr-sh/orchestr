/**
 * Relations Index
 *
 * Export all relationship classes
 */

export { Relation } from './Relation';
export { HasOne } from './HasOne';
export { HasMany } from './HasMany';
export { HasOneOrManyThrough } from './HasOneOrManyThrough';
export { HasOneThrough } from './HasOneThrough';
export { HasManyThrough } from './HasManyThrough';
export { BelongsTo } from './BelongsTo';
export { BelongsToMany } from './BelongsToMany';

// Polymorphic Relations
export { MorphMap } from './MorphMap';
export { MorphOne } from './MorphOne';
export { MorphMany } from './MorphMany';
export { MorphTo } from './MorphTo';
export { MorphToMany } from './MorphToMany';
export { MorphedByMany } from './MorphedByMany';

// Note: the `Pivot` and `MorphPivot` models extend the Ensemble base and are
// exported from the package entry point (`src/index.ts`), not through this
// barrel: this module is part of Ensemble's own import graph, and a static
// edge from here to the pivot models would evaluate `class Pivot extends
// Ensemble` before the Ensemble class exists.
