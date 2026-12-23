/**
 * MorphPivot Model
 *
 * The pivot row of a polymorphic many-to-many relationship. It carries the
 * morph type column and value alongside the two keys, so a delete, restore or
 * update never touches the identically keyed rows of other morphable types
 * sharing the same pivot table.
 * Laravel: Illuminate/Database/Eloquent/Relations/MorphPivot.php
 */

import { Builder } from '@/Database/Query/Builder';
import { Pivot } from './Pivot';

export class MorphPivot extends Pivot {
  /**
   * The name of the morph type column, kept off the attributes so it is never
   * written twice
   */
  protected morphType: string = '';

  /**
   * The morph class value stored in that column
   */
  protected morphClass: string = '';

  /**
   * The name of the morph type column
   */
  getMorphType(): string {
    return this.morphType;
  }

  /**
   * Name the morph type column
   */
  setMorphType(morphType: string): this {
    this.morphType = morphType;
    return this;
  }

  /**
   * The morph class value this pivot row carries
   */
  getMorphClassValue(): string {
    return this.morphClass;
  }

  /**
   * Set the morph class value
   */
  setMorphClass(morphClass: string): this {
    this.morphClass = morphClass;
    return this;
  }

  /**
   * Every write is keyed by the two pivot keys plus the morph type, so rows
   * belonging to other parent types are never caught in the statement
   */
  protected keyQuery(): Builder {
    const query = super.keyQuery();

    const value = this.morphClass || (this.morphType ? this.storedValue(this.morphType) : undefined);

    if (!this.morphType || value === undefined) {
      return query;
    }

    return query.where(this.morphType, '=', value);
  }
}
