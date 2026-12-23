/**
 * MorphToMany Relationship
 *
 * Represents a polymorphic many-to-many relationship from the parent side
 * Example: Post has many Tags (where Tag can belong to many types via taggables table)
 *
 * The morph type rides along on every pivot write and narrows every pivot
 * read, so one shared pivot table can hold relations for many parent types
 * without them colliding.
 */

import type { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleBuilder } from '@/Database/Ensemble/EnsembleBuilder';
import type { MorphPivot } from './MorphPivot';
import type { Pivot } from './Pivot';
import { BelongsToMany } from './BelongsToMany';
import { MorphMap } from './MorphMap';
import { pivotBaseClasses } from './pivotClasses';

export class MorphToMany<TRelated extends Ensemble, TParent extends Ensemble> extends BelongsToMany<TRelated, TParent> {
  /**
   * The morph type column (e.g., 'taggable_type')
   */
  protected morphType: string;

  /**
   * The morph class name or alias
   */
  protected morphClass: string;

  /**
   * Whether this is the inverse of the relation
   */
  protected inverse: boolean;

  /**
   * Create a new morph to many relationship instance
   */
  constructor(
    query: EnsembleBuilder<TRelated>,
    parent: TParent,
    name: string,
    table: string,
    foreignPivotKey: string,
    relatedPivotKey: string,
    morphType: string,
    parentKey: string,
    relatedKey: string,
    relationName?: string,
    inverse: boolean = false
  ) {
    super(query, parent, table, foreignPivotKey, relatedPivotKey, parentKey, relatedKey, relationName);

    this.morphType = morphType;
    this.morphClass = this.getMorphClass();
    this.inverse = inverse;
  }

  /**
   * Set the join clause for the relation query
   * Adds the morph type constraint
   */
  protected performJoin(query?: EnsembleBuilder<TRelated>): void {
    query = query || this.query;

    // Join the pivot table with morph type constraint
    query
      .join(this.table, `${this.getQualifiedRelatedKeyName()}`, '=', `${this.getQualifiedRelatedPivotKeyName()}`)
      .where(`${this.table}.${this.morphType}`, '=', this.morphClass);
  }

  /**
   * Set the where clause for the relation query
   */
  protected addWhereConstraints(): void {
    const parentKeyValue = this.parent.getAttribute(this.parentKey);

    // Only add constraint if parent key value exists
    if (parentKeyValue !== null && parentKeyValue !== undefined) {
      this.query.where(this.getQualifiedForeignPivotKeyName(), '=', parentKeyValue);
    }
  }

  /**
   * The pivot rows of a polymorphic relation are morph pivots, which carry
   * the type column through every keyed write
   */
  protected async defaultPivotClass(): Promise<typeof Pivot> {
    const classes = await pivotBaseClasses();

    return classes.MorphPivot;
  }

  /**
   * Every new pivot row records which parent type it belongs to
   */
  protected baseAttachRecord(id: any, timed: boolean): Record<string, any> {
    return {
      ...super.baseAttachRecord(id, timed),
      [this.morphType]: this.morphClass,
    };
  }

  /**
   * A pivot row is only identified by its key pair together with its type
   */
  protected pivotUniquenessKey(record: Record<string, any>): string {
    return `${super.pivotUniquenessKey(record)}::${String(record[this.morphType])}`;
  }

  /**
   * Create a new pivot model instance, carrying the morph metadata
   */
  async newPivot(attributes: Record<string, any> = {}, exists: boolean = false): Promise<Pivot> {
    const pivot = await super.newPivot(attributes, exists);

    // Only the morph pivot (or a subclass of one) knows its type column; a
    // custom `using()` class that skips the morph base keeps working plain.
    if (typeof (pivot as unknown as Partial<MorphPivot>).setMorphType === 'function') {
      (pivot as unknown as MorphPivot).setMorphType(this.morphType).setMorphClass(this.morphClass);
    }

    return pivot;
  }

  /**
   * Get the pivot columns for the relation, morph type included so reads can
   * see which parent type each row belongs to
   */
  protected aliasedPivotColumns(): string[] {
    const columns = [...new Set([this.foreignPivotKey, this.relatedPivotKey, this.morphType, ...this.pivotColumns])];

    return columns.map((column) => `${this.qualifyPivotColumn(column)} as pivot_${column}`);
  }

  /**
   * Pivot writes and reads are narrowed to this parent's morph type, so
   * identically keyed rows of other types sharing the table stay untouched
   */
  newPivotQuery() {
    const query = super.newPivotQuery();

    if (this.morphClass) {
      query.where(this.morphType, '=', this.morphClass);
    }

    return query;
  }

  /**
   * Constrain the relation to rows of the given morph type(s)
   */
  wherePivotType(types: string | Ensemble | Array<string | Ensemble>, boolean: 'and' | 'or' = 'and'): this {
    const list = Array.isArray(types) ? types : [types];

    return this.wherePivotIn(
      this.morphType,
      list.map((type) => (typeof type === 'string' ? type : MorphMap.getMorphedModel(type))),
      boolean
    );
  }

  /**
   * Get the morph class for the parent during initialization
   */
  protected getMorphClass(): string {
    if (this.inverse) {
      // For inverse relations, we don't set the morph class on parent
      // It will be set per attach/sync operation
      return '';
    }

    return MorphMap.getMorphedModel(this.parent);
  }

  /**
   * Get the morph type name
   */
  getMorphType(): string {
    return this.morphType;
  }

  /**
   * Get the morph class value
   */
  getMorphClassValue(): string {
    return this.morphClass;
  }

  /**
   * Set the morph class (used for inverse relations)
   */
  setMorphClass(morphClass: string): this {
    this.morphClass = morphClass;
    return this;
  }
}
