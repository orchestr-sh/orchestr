/**
 * Pivot Model
 *
 * The intermediate row of a many-to-many relationship as a first-class model.
 * A pivot has no primary key of its own: it is identified by the pair of keys
 * into the tables it joins, so every write it makes - saves, deletes, restores -
 * is constrained by that pair instead of an id. Being a full Ensemble model it
 * also brings casts, accessors, timestamps and lifecycle events to pivot rows,
 * which is what custom pivot classes are built on.
 * Laravel: Illuminate/Database/Eloquent/Relations/Pivot.php (with Concerns/AsPivot.php)
 */

import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { Builder } from '@/Database/Query/Builder';

export class Pivot extends Ensemble {
  /**
   * Pivot rows are addressed by their two keys, never by a generated id
   */
  protected incrementing: boolean = false;

  /**
   * Pivot attributes are written by the framework as a set, so none of them
   * is mass-assignment guarded
   */
  protected guarded: string[] = [];

  /**
   * The parent model of the relationship this pivot row belongs to
   */
  public pivotParent: Ensemble | null = null;

  /**
   * The related model of the relationship this pivot row belongs to
   */
  public pivotRelated: Ensemble | null = null;

  /**
   * The name of the foreign key column on the pivot table
   */
  protected foreignKey: string = '';

  /**
   * The name of the "other key" column on the pivot table
   */
  protected relatedKey: string = '';

  /**
   * The pivot table's own timestamp column names, when the relation declared
   * them; these take precedence over the parent model's
   */
  protected pivotCreatedAtColumn?: string;

  protected pivotUpdatedAtColumn?: string;

  /**
   * Create a new pivot model instance from attributes, the way a freshly
   * attached row is created: values run through the model's fill path
   */
  static fromAttributes(
    parent: Ensemble,
    attributes: Record<string, any> = {},
    table?: string,
    exists: boolean = false
  ): Pivot {
    const instance = new this();

    instance.connection = (parent as any).connection;
    instance.pivotParent = parent;

    if (table) {
      instance.table = table;
    }

    instance.timestamps = instance.hasTimestampAttributes(attributes);
    instance.fill(attributes);
    instance.syncOriginal();
    instance.exists = exists;

    return instance;
  }

  /**
   * Create a new pivot model instance from raw values returned by a query.
   * Attributes are stored as read; casts and accessors still apply when they
   * are looked at, so a pivot row never has its stored form rewritten.
   */
  static fromRawAttributes(
    parent: Ensemble,
    attributes: Record<string, any> = {},
    table?: string,
    exists: boolean = false
  ): Pivot {
    const instance = this.fromAttributes(parent, {}, table, exists);

    instance.timestamps = instance.hasTimestampAttributes(attributes);
    instance.setRawAttributes({ ...instance.getAttributes(), ...attributes });
    instance.syncOriginal();

    return instance;
  }

  /**
   * The table the pivot row lives on. Unnamed pivot classes fall back to the
   * snake-cased singular of their class name, the way Laravel's pivots do.
   */
  getTable(): string {
    if (!this.table) {
      this.table = this.singular(this.snake(this.constructor.name));
    }

    return this.table;
  }

  /**
   * Point the pivot at its table
   */
  setTable(table: string): this {
    this.table = table;
    return this;
  }

  /**
   * Set the pivot's key column names
   */
  setPivotKeys(foreignKey: string, relatedKey: string): this {
    this.foreignKey = foreignKey;
    this.relatedKey = relatedKey;
    return this;
  }

  /**
   * The foreign key column name
   */
  getForeignKey(): string {
    return this.foreignKey;
  }

  /**
   * The "other key" column name
   */
  getRelatedKey(): string {
    return this.relatedKey;
  }

  /**
   * Alias of `getRelatedKey`, kept for Laravel parity
   */
  getOtherKey(): string {
    return this.getRelatedKey();
  }

  /**
   * Record the related model this pivot row points at
   */
  setRelatedModel(related: Ensemble | null): this {
    this.pivotRelated = related;
    return this;
  }

  /**
   * Name the pivot's own timestamp columns, as declared through the
   * relation's `withTimestamps()`, and switch the model's clock on.
   */
  useTimestampColumns(createdAt?: string | null, updatedAt?: string | null): this {
    if (createdAt !== undefined && createdAt !== null) {
      this.pivotCreatedAtColumn = createdAt;
    }

    if (updatedAt !== undefined && updatedAt !== null) {
      this.pivotUpdatedAtColumn = updatedAt;
    }

    this.timestamps = true;

    return this;
  }

  /**
   * The pivot's "created at" column: its own declaration, else the parent
   * model's, else the standard one
   */
  getCreatedAtColumn(): string | null {
    if (this.pivotCreatedAtColumn !== undefined) {
      return this.pivotCreatedAtColumn;
    }

    if (this.pivotParent) {
      return this.pivotParent.getCreatedAtColumn();
    }

    return super.getCreatedAtColumn();
  }

  /**
   * The pivot's "updated at" column, resolved the same way
   */
  getUpdatedAtColumn(): string | null {
    if (this.pivotUpdatedAtColumn !== undefined) {
      return this.pivotUpdatedAtColumn;
    }

    if (this.pivotParent) {
      return this.pivotParent.getUpdatedAtColumn();
    }

    return super.getUpdatedAtColumn();
  }

  /**
   * Whether these attributes (or the model's current ones) carry the pivot's
   * created-at column, which is what marks a pivot table as timestamped
   */
  hasTimestampAttributes(attributes?: Record<string, any>): boolean {
    const createdAt = this.getCreatedAtColumn();

    if (createdAt === null) {
      return false;
    }

    const source = attributes ?? this.attributes;

    return Object.prototype.hasOwnProperty.call(source, createdAt);
  }

  /**
   * Save the pivot row: a composite-key write against the pivot table instead
   * of the primary-key write the base model performs. The full lifecycle
   * (saving, creating/created or updating/updated, saved) still runs, so
   * custom pivot classes can hang events and casts off `save()`.
   */
  async save(): Promise<boolean> {
    if ((await this.fireModelEvent('saving')) === false) {
      return false;
    }

    const saved = this.exists ? await this.performKeyedUpdate() : await this.performKeyedInsert();

    if (!saved) {
      return false;
    }

    await this.fireModelEvent('saved');

    return true;
  }

  /**
   * Detach the pivot row from its parents, returning the number of rows
   * removed
   */
  async detach(): Promise<number> {
    return this.deleteRow();
  }

  /**
   * Delete the pivot row
   */
  async delete(): Promise<boolean> {
    return (await this.deleteRow()) > 0;
  }

  /**
   * Remove the pivot row. A soft-deleting pivot class stamps its deleted-at
   * column instead of removing the row, and never re-stamps a row that is
   * already trashed, so a repeated detach reports zero affected rows the way
   * an Eloquent query scoped by `deleted_at IS NULL` does.
   */
  protected async deleteRow(): Promise<number> {
    if (!this.exists) {
      return 0;
    }

    if ((await this.fireModelEvent('deleting')) === false) {
      return 0;
    }

    let results: number;

    if (this.usesSoftDeletes() && !this.forceDeleting) {
      results = await this.performKeyedSoftDelete();
    } else {
      results = await this.keyQuery().delete();

      this.exists = false;
    }

    if (results > 0) {
      await this.fireModelEvent('deleted');
    }

    return results;
  }

  /**
   * Restore a soft-detached pivot row
   */
  async restore(): Promise<boolean> {
    if ((await this.fireModelEvent('restoring')) === false) {
      return false;
    }

    const column = this.getDeletedAtColumn();

    const restored = (await this.keyQuery().update({ [column]: null })) > 0;

    this.setAttribute(column, null);
    this.exists = true;
    this.syncOriginal();

    if (restored) {
      await this.fireModelEvent('restored');
    }

    return restored;
  }

  /**
   * Drop the models this pivot was created from, so the row can travel
   * between relations without dragging them along
   */
  unsetRelations(): this {
    this.pivotParent = null;
    this.pivotRelated = null;
    this.setRelations({});

    return this;
  }

  /**
   * Insert the pivot row through the pivot table, with no generated key to
   * read back
   */
  protected async performKeyedInsert(): Promise<boolean> {
    if ((await this.fireModelEvent('creating')) === false) {
      return false;
    }

    this.updateTimestamps();

    const attributes = this.getAttributesForInsert();

    await this.getConnection().table(this.getTable()).insert(attributes);

    this.exists = true;
    this.wasRecentlyCreated = true;
    this.changes = { ...attributes };
    this.syncOriginal();

    await this.fireModelEvent('created');

    return true;
  }

  /**
   * Write the pivot row's dirty attributes, keyed by its pair of keys
   */
  protected async performKeyedUpdate(): Promise<boolean> {
    let dirty = this.getDirty();

    if (Object.keys(dirty).length === 0) {
      return true;
    }

    if ((await this.fireModelEvent('updating')) === false) {
      return false;
    }

    this.updateTimestamps();
    dirty = this.getDirty();

    if (Object.keys(dirty).length === 0) {
      return true;
    }

    await this.keyQuery().update(dirty);

    this.changes = dirty;
    this.syncOriginal();

    await this.fireModelEvent('updated');

    return true;
  }

  /**
   * Stamp the deleted-at column on the pivot row the way the base model's
   * soft delete does, keyed by the pivot's own pair of keys
   */
  protected async performKeyedSoftDelete(): Promise<number> {
    await this.fireModelEvent('softDeleting');

    const deletedAt = new Date();
    const columns: Record<string, any> = { [this.getDeletedAtColumn()]: deletedAt };

    const updatedAt = this.getUpdatedAtColumn();
    if (updatedAt) {
      columns[updatedAt] = deletedAt;
    }

    const results = await this.keyQuery().whereNull(this.getDeletedAtColumn()).update(columns);

    if (results > 0) {
      for (const [column, value] of Object.entries(columns)) {
        this.setAttribute(column, value);
      }

      this.syncOriginal();

      await this.fireModelEvent('softDeleted');
    }

    return results;
  }

  /**
   * Timestamps are written through the pivot's own column names, which the
   * base implementation (reading the model's statics) knows nothing about
   */
  protected updateTimestamps(): void {
    if (!this.updatesTimestamps()) {
      return;
    }

    const time = new Date();

    const updatedAt = this.getUpdatedAtColumn();
    if (updatedAt && !this.isDirty(updatedAt)) {
      this.setAttribute(updatedAt, time);
    }

    const createdAt = this.getCreatedAtColumn();
    if (!this.exists && createdAt && !this.isDirty(createdAt)) {
      this.setAttribute(createdAt, time);
    }
  }

  /**
   * A query constrained to exactly this pivot row
   */
  protected keyQuery(): Builder {
    const query = this.getConnection().table(this.getTable());

    return query
      .where(this.foreignKey, '=', this.storedValue(this.foreignKey))
      .where(this.relatedKey, '=', this.storedValue(this.relatedKey));
  }

  /**
   * The value this row was read with, falling back to the live attribute
   */
  protected storedValue(column: string): any {
    return column in this.original ? this.original[column] : this.attributes[column];
  }

  /**
   * Laravel's Str::singular, at the granularity pivot class names need
   */
  protected singular(value: string): string {
    if (/(?:[^aeiou])ies$/.test(value)) {
      return value.replace(/ies$/, 'y');
    }

    if (/(?:[^aeiou])s$/.test(value)) {
      return value.replace(/s$/, '');
    }

    return value;
  }
}
