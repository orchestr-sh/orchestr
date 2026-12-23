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

// Relation Concerns
//
// The base classes Eloquent keeps in `Relations/Concerns`: one-of-many and
// default models for the has-one side, the chaperone registry shared by the
// inverse relations, and the ranked sub-select every group limit compiles.
export { CanBeOneOfMany } from './Concerns/CanBeOneOfMany';
export type { OneOfManyAggregate, OneOfManyConstraints } from './Concerns/CanBeOneOfMany';
export { SupportsDefaultModels } from './Concerns/SupportsDefaultModels';
export type { DefaultModelDefinition } from './Concerns/SupportsDefaultModels';
export { ChaperoneRegistry, ChaperonesInverse } from './Concerns/ChaperonesInverse';
export type { ChaperoneLink } from './Concerns/ChaperonesInverse';
export { applyRankedGroupConstraint, rankedGroupAlias } from './Concerns/RankedGroup';
export type { RankedGroupRanking, RankedGroupOrdering } from './Concerns/RankedGroup';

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
