/**
 * BelongsToMany Relationship
 *
 * Represents a many-to-many relationship. The intermediate rows are first
 * class too: every related model carries a `Pivot` model (or a custom one set
 * through `using()`) under its pivot accessor, and every attach/detach/sync/
 * toggle/update write goes through the parameterised pivot queries defined
 * here, never through string-built SQL.
 */

import type { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleBuilder } from '@/Database/Ensemble/EnsembleBuilder';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { Builder } from '@/Database/Query/Builder';
import type { Pivot } from './Pivot';
import { pivotBaseClasses } from './pivotClasses';
import { Relation } from './Relation';

/**
 * Whether a value is a model instance (rather than an id, attribute record,
 * or plain array). The relation modules sit inside the Ensemble class's own
 * import cycle, so the base class must not be referenced as a runtime value
 * here; the attribute accessors identify a model just as reliably.
 */
function isEnsembleModel(value: any): boolean {
  return value !== null && typeof value === 'object' && typeof value.getAttribute === 'function';
}

/**
 * The change summary `sync()` reports, keyed exactly like Laravel's
 */
export interface PivotSyncChanges {
  attached: any[];
  detached: any[];
  updated: any[];
}

/**
 * The change summary `toggle()` reports
 */
export interface PivotToggleChanges {
  attached: any[];
  detached: any[];
}

export class BelongsToMany<TRelated extends Ensemble, TParent extends Ensemble> extends Relation<TRelated, TParent> {
  /**
   * The intermediate table for the relation
   */
  protected table: string;

  /**
   * The foreign key of the parent model
   */
  protected foreignPivotKey: string;

  /**
   * The associated key of the relation
   */
  protected relatedPivotKey: string;

  /**
   * The parent key of the relationship
   */
  protected parentKey: string;

  /**
   * The related key of the relationship
   */
  protected relatedKey: string;

  /**
   * The name of the relationship
   */
  protected relationName: string;

  /**
   * The pivot table columns to retrieve
   */
  protected pivotColumns: string[] = [];

  /**
   * Any pivot table restrictions for where clauses
   */
  protected pivotWheres: Array<[string, any, any, 'and' | 'or']> = [];

  /**
   * Any pivot table restrictions for whereIn clauses
   */
  protected pivotWhereIns: Array<[string, any[], 'and' | 'or', boolean]> = [];

  /**
   * Any pivot table restrictions for whereNull clauses
   */
  protected pivotWhereNulls: Array<[string, 'and' | 'or', boolean]> = [];

  /**
   * The default values for the pivot columns
   */
  protected pivotValues: Array<{ column: string; value: any }> = [];

  /**
   * Whether we are using timestamps on the pivot table
   */
  protected usingTimestamps: boolean = false;

  /**
   * The custom pivot table model
   */
  protected usingClass?: typeof Pivot;

  /**
   * The name of the "created at" column
   */
  protected pivotCreatedAt?: string;

  /**
   * The name of the "updated at" column
   */
  protected pivotUpdatedAt?: string;

  /**
   * The name of the accessor to use for the pivot relationship
   */
  protected accessor: string = 'pivot';

  /**
   * Guard against a touch looping back into the relation that started it
   */
  protected touching: boolean = false;

  /**
   * Create a new belongs to many relationship instance
   */
  constructor(
    query: EnsembleBuilder<TRelated>,
    parent: TParent,
    table: string,
    foreignPivotKey: string,
    relatedPivotKey: string,
    parentKey: string,
    relatedKey: string,
    relationName?: string
  ) {
    super(query, parent);
    this.table = table;
    this.foreignPivotKey = foreignPivotKey;
    this.relatedPivotKey = relatedPivotKey;
    this.parentKey = parentKey;
    this.relatedKey = relatedKey;
    this.relationName = relationName || '';
    this.initializeRelation();
  }

  /**
   * Set the base constraints on the relation query
   */
  addConstraints(): void {
    this.performJoin();

    if (Relation['constraints']) {
      this.addWhereConstraints();
    }
  }

  /**
   * Set the join clause for the relation query
   */
  protected performJoin(query?: EnsembleBuilder<TRelated>): void {
    query = query || this.query;

    // Join the pivot table on the related key
    query.join(this.table, `${this.getQualifiedRelatedKeyName()}`, '=', `${this.getQualifiedRelatedPivotKeyName()}`);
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
   * Correlated sub-queries reach the related table through the pivot, so the
   * pivot join the relationship itself uses is part of their SQL shape.
   */
  constrainRelatedQuery(query: EnsembleBuilder<TRelated>): void {
    this.performJoin(query);
  }

  /**
   * The pivot column holding the parent's key
   */
  protected getExistenceCompareKey(): string {
    return this.getQualifiedForeignPivotKeyName();
  }

  /**
   * Aggregates group pivot rows by the parent key stored on them
   */
  getAggregateKeyColumn(): string {
    return this.getExistenceCompareKey();
  }

  /**
   * The parent attribute a pivot row's foreign key belongs to
   */
  getAggregateParentKey(): string {
    return this.parentKey;
  }

  /**
   * Set the constraints for an eager load of the relation
   *
   * The eager run carries no single-parent constraint, so the pivot join this
   * relation always needs is added here rather than left to `addConstraints`.
   */
  addEagerConstraints(models: TParent[]): void {
    this.performJoin();
    const keys = this.getKeys(models, this.parentKey);
    this.query.whereIn(this.getQualifiedForeignPivotKeyName(), keys);
  }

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
      const key = model.getAttribute(this.parentKey);

      if (key !== null && key !== undefined && dictionary[key]) {
        model.setRelation(relation, new EnsembleCollection<TRelated>(dictionary[key]));
      }
    }

    return models;
  }

  /**
   * Build model dictionary keyed by the relation's foreign key
   *
   * `get()` migrates the aliased pivot columns onto a pivot model as it
   * hydrates, so the dictionary reads them from there; raw attributes are the
   * fallback for rows that never went through it.
   */
  protected buildDictionary(results: EnsembleCollection<TRelated>): Record<any, TRelated[]> {
    const dictionary: Record<any, TRelated[]> = {};

    for (const result of results) {
      const pivotAttributes = this.pivotAttributes(result);
      const key = pivotAttributes[this.foreignPivotKey];

      if (key !== null && key !== undefined) {
        if (!dictionary[key]) {
          dictionary[key] = [];
        }
        dictionary[key].push(result);
      }
    }

    return dictionary;
  }

  /**
   * The raw pivot attribute values carried by a related model
   */
  protected pivotAttributes(model: TRelated): Record<string, any> {
    const pivot = model.getRelation(this.accessor);

    // A hydrated pivot is a model of its own; anything else is the bare
    // attribute bag left behind by a query that skipped hydration.
    if (pivot && typeof pivot.getAttributes === 'function') {
      return pivot.getAttributes();
    }

    return pivot ?? this.migratePivotAttributes(model);
  }

  /**
   * Get the results of the relationship
   */
  async getResults(): Promise<TRelated[]> {
    const parentKey = this.parent.getAttribute(this.parentKey);

    if (!parentKey) {
      return [];
    }

    return this.get();
  }

  /**
   * Execute the query and get the models
   */
  async get(): Promise<TRelated[]> {
    this.ensureConstraints();

    const builder = this.query.addSelect(...this.shouldSelect());

    const models = await builder.get();

    await this.hydratePivotRelation(models);

    return models;
  }

  /**
   * Get the select columns for the relation query
   */
  protected shouldSelect(columns: string[] = ['*']): string[] {
    if (columns.length === 1 && columns[0] === '*') {
      columns = [`${this.related.getTable()}.*`];
    }

    return [...columns, ...this.aliasedPivotColumns()];
  }

  /**
   * Get the pivot columns for the relation
   *
   * "pivot_" is prefixed onto each alias so the attributes can be migrated
   * onto the pivot model later.
   */
  protected aliasedPivotColumns(): string[] {
    const columns = [...new Set([this.foreignPivotKey, this.relatedPivotKey, ...this.pivotColumns])];

    return columns.map((column) => `${this.qualifyPivotColumn(column)} as pivot_${column}`);
  }

  /**
   * Hydrate the pivot relationship on the models
   */
  protected async hydratePivotRelation(models: TRelated[]): Promise<void> {
    for (const model of models) {
      model.setRelation(this.accessor, await this.newExistingPivot(this.migratePivotAttributes(model)));
    }
  }

  /**
   * Migrate the pivot attributes from the model to a pivot attribute bag
   */
  protected migratePivotAttributes(model: TRelated): Record<string, any> {
    const values: Record<string, any> = {};

    // Extract all pivot_* attributes
    const attributes = (model as any).attributes || {};
    for (const [key, value] of Object.entries(attributes)) {
      if (key.startsWith('pivot_')) {
        const pivotKey = key.substring(6); // Remove 'pivot_' prefix
        values[pivotKey] = value;
        delete (model as any).attributes[key];
      }
    }

    return values;
  }

  /**
   * Qualify the given column name by the pivot table
   */
  qualifyPivotColumn(column: string): string {
    return column.includes('.') ? column : `${this.table}.${column}`;
  }

  /**
   * Get the fully qualified foreign key for the relation
   */
  getQualifiedForeignPivotKeyName(): string {
    return this.qualifyPivotColumn(this.foreignPivotKey);
  }

  /**
   * Get the fully qualified "related key" for the relation
   */
  getQualifiedRelatedPivotKeyName(): string {
    return this.qualifyPivotColumn(this.relatedPivotKey);
  }

  /**
   * Get the fully qualified parent key name
   */
  protected getQualifiedParentKeyName(): string {
    return `${this.parent.getTable()}.${this.parentKey}`;
  }

  /**
   * Get the fully qualified related key name
   */
  protected getQualifiedRelatedKeyName(): string {
    return `${this.related.getTable()}.${this.relatedKey}`;
  }

  /**
   * Specify the pivot table columns to retrieve
   */
  withPivot(...columns: Array<string | string[]>): this {
    this.pivotColumns = [...this.pivotColumns, ...columns.flat()];

    return this;
  }

  /**
   * Indicate that the pivot table has timestamps
   */
  withTimestamps(createdAt?: string, updatedAt?: string): this {
    this.usingTimestamps = true;

    this.pivotCreatedAt = createdAt || 'created_at';
    this.pivotUpdatedAt = updatedAt || 'updated_at';

    return this.withPivot(this.pivotCreatedAt, this.pivotUpdatedAt);
  }

  /**
   * Set a default value for the pivot table on new records
   *
   * Like `wherePivot`, except new pivot rows also receive the value, which is
   * how one relation keeps a column (a company id, say) filled without every
   * attach call repeating it.
   */
  withPivotValue(column: string | Record<string, any>, value?: any): this {
    if (column !== null && typeof column === 'object') {
      for (const [name, entry] of Object.entries(column)) {
        this.withPivotValue(name, entry);
      }

      return this;
    }

    if (value === null || value === undefined) {
      throw new Error('The provided value may not be null.');
    }

    this.pivotValues.push({ column, value });

    return this.wherePivot(column, '=', value);
  }

  /**
   * Determine whether the given column is defined as a pivot column
   */
  hasPivotColumn(column: string): boolean {
    return this.pivotColumns.includes(column);
  }

  /**
   * Set a where clause for the pivot table
   */
  wherePivot(column: string, operator?: any, value?: any, boolean: 'and' | 'or' = 'and'): this {
    if (value === undefined) {
      value = operator;
      operator = '=';
    }

    this.pivotWheres.push([column, operator, value, boolean]);

    const qualified = this.qualifyPivotColumn(column);

    if (boolean === 'or') {
      this.query.orWhere(qualified, operator, value);
    } else {
      this.query.where(qualified, operator, value);
    }

    return this;
  }

  /**
   * Set an "or where" clause for the pivot table
   */
  orWherePivot(column: string, operator?: any, value?: any): this {
    if (value === undefined) {
      value = operator;
      operator = '=';
    }

    return this.wherePivot(column, operator, value, 'or');
  }

  /**
   * Set a "where in" clause for the pivot table
   */
  wherePivotIn(column: string, values: any[], boolean: 'and' | 'or' = 'and', not: boolean = false): this {
    this.pivotWhereIns.push([column, values, boolean, not]);

    const qualified = this.qualifyPivotColumn(column);

    if (not) {
      this.query.whereNotIn(qualified, values, boolean);
    } else {
      this.query.whereIn(qualified, values, boolean);
    }

    return this;
  }

  /**
   * Set an "or where in" clause for the pivot table
   */
  orWherePivotIn(column: string, values: any[]): this {
    return this.wherePivotIn(column, values, 'or');
  }

  /**
   * Set a "where not in" clause for the pivot table
   */
  wherePivotNotIn(column: string, values: any[], boolean: 'and' | 'or' = 'and'): this {
    return this.wherePivotIn(column, values, boolean, true);
  }

  /**
   * Set an "or where not in" clause for the pivot table
   */
  orWherePivotNotIn(column: string, values: any[]): this {
    return this.wherePivotNotIn(column, values, 'or');
  }

  /**
   * Set a "where null" clause for the pivot table
   */
  wherePivotNull(column: string, boolean: 'and' | 'or' = 'and', not: boolean = false): this {
    this.pivotWhereNulls.push([column, boolean, not]);

    const qualified = this.qualifyPivotColumn(column);

    if (boolean === 'or') {
      this.query.whereRaw(`${qualified} is ${not ? 'not ' : ''}null`, [], 'or');
    } else if (not) {
      this.query.whereNotNull(qualified);
    } else {
      this.query.whereNull(qualified);
    }

    return this;
  }

  /**
   * Set a "where not null" clause for the pivot table
   */
  wherePivotNotNull(column: string, boolean: 'and' | 'or' = 'and'): this {
    return this.wherePivotNull(column, boolean, true);
  }

  /**
   * Set an "or where null" clause for the pivot table
   */
  orWherePivotNull(column: string, not: boolean = false): this {
    return this.wherePivotNull(column, 'or', not);
  }

  /**
   * Set an "or where not null" clause for the pivot table
   */
  orWherePivotNotNull(column: string): this {
    return this.orWherePivotNull(column, true);
  }

  /**
   * Add an "order by" clause for a pivot table column
   */
  orderByPivot(column: string, direction: 'asc' | 'desc' = 'asc'): this {
    this.query.orderBy(this.qualifyPivotColumn(column), direction);

    return this;
  }

  /**
   * Add a descending "order by" clause for a pivot table column
   */
  orderByPivotDesc(column: string): this {
    return this.orderByPivot(column, 'desc');
  }

  /**
   * Attach models to the parent
   *
   * Returns the number of pivot rows written. Identical (parent, related)
   * pairs within one call collapse into a single insert so a repeated id
   * never trips the pivot's unique constraint on its own.
   */
  async attach(ids: any | any[], attributes: Record<string, any> = {}, touch: boolean = true): Promise<number> {
    const parentKeyValue = this.parent.getAttribute(this.parentKey);

    if (parentKeyValue === null || parentKeyValue === undefined) {
      throw new Error('Parent key must be set before attaching');
    }

    const records = await this.formatAttachRecords(this.parseIds(ids), attributes);

    if (records.length === 0) {
      return 0;
    }

    if (this.usingClass) {
      await this.attachUsingCustomClass(records);
    } else {
      await this.newPivotStatement().insert(records);
    }

    if (touch) {
      await this.touchIfTouching();
    }

    return records.length;
  }

  /**
   * Attach each record through the pivot model so its casts, timestamps and
   * lifecycle events run
   */
  protected async attachUsingCustomClass(records: Record<string, any>[]): Promise<void> {
    for (const record of records) {
      const pivot = await this.newPivot(record, false);

      await pivot.save();
    }
  }

  /**
   * Detach models from the parent
   *
   * With a custom pivot class the rows are deleted through the model, which
   * is what lets a soft-deleting pivot stamp its deleted-at column instead
   * of losing the row.
   */
  async detach(ids: any = null, touch: boolean = true): Promise<number> {
    let results: number;

    if (this.usingClass) {
      results = await this.detachUsingCustomClass(ids);
    } else {
      const query = this.newPivotQuery();

      // Without ids every association of the parent is broken; with them only
      // the listed related keys are removed.
      if (ids !== null && ids !== undefined) {
        const parsed = this.idList(this.parseIds(ids));

        if (parsed.length === 0) {
          return 0;
        }

        query.whereIn(this.relatedPivotKey, parsed);
      }

      results = await query.delete();
    }

    if (touch) {
      await this.touchIfTouching();
    }

    return results;
  }

  /**
   * Detach through the pivot models currently attached for the given ids
   */
  protected async detachUsingCustomClass(ids: any = null): Promise<number> {
    const pivots = await this.getCurrentlyAttachedPivotsForIds(ids);

    let results = 0;

    for (const pivot of pivots) {
      results += await pivot.detach();
    }

    return results;
  }

  /**
   * Restore soft-detached pivot rows, where the pivot class is configured to
   * soft delete
   */
  async restoreExistingPivot(ids: any | any[], touch: boolean = true): Promise<number> {
    if (!this.usingClass) {
      throw new Error('Pivot restores require the relation to specify a pivot model with `using()`.');
    }

    let results = 0;

    for (const id of this.idList(this.parseIds(ids))) {
      const pivot = await this.newPivot(
        {
          [this.foreignPivotKey]: this.parent.getAttribute(this.parentKey),
          [this.relatedPivotKey]: id,
        },
        true
      );

      if (await pivot.restore()) {
        results += 1;
      }
    }

    if (touch) {
      await this.touchIfTouching();
    }

    return results;
  }

  /**
   * Sync the intermediate tables with a list of IDs
   *
   * Existing rows keep their stored pivot values unless the record supplies
   * new ones, and the change summary names each id that was attached,
   * detached or updated - the array shape Laravel returns.
   */
  async sync(
    ids: any | any[] | Record<any, Record<string, any>>,
    detaching: boolean = true
  ): Promise<PivotSyncChanges> {
    const changes: PivotSyncChanges = {
      attached: [],
      detached: [],
      updated: [],
    };

    const records = this.formatRecordsList(this.parseIds(ids));
    const recordKeys = Object.keys(records);

    if (recordKeys.length === 0 && !detaching) {
      return changes;
    }

    const current = await this.newPivotQuery().pluck(this.relatedPivotKey);

    if (detaching) {
      const detach = current.filter((id: any) => !recordKeys.includes(this.keyString(id)));

      if (detach.length > 0) {
        await this.detach(detach, false);
        changes.detached = this.castKeys(detach);
      }
    }

    const attachChanges = await this.attachNew(records, new Set(current.map((id: any) => this.keyString(id))), false);
    changes.attached = attachChanges.attached;
    changes.updated = attachChanges.updated;

    if (changes.attached.length > 0 || changes.updated.length > 0 || changes.detached.length > 0) {
      await this.touchIfTouching();
    }

    return changes;
  }

  /**
   * Sync without detaching
   */
  async syncWithoutDetaching(ids: any | any[] | Record<any, Record<string, any>>): Promise<PivotSyncChanges> {
    return this.sync(ids, false);
  }

  /**
   * Sync the intermediate tables with a list of IDs and shared pivot values
   */
  async syncWithPivotValues(
    ids: any | any[] | Record<any, Record<string, any>>,
    values: Record<string, any>,
    detaching: boolean = true
  ): Promise<PivotSyncChanges> {
    const records = this.formatRecordsList(this.parseIds(ids));

    for (const key of Object.keys(records)) {
      records[key] = { ...records[key], ...values };
    }

    return this.sync(records, detaching);
  }

  /**
   * Attach all of the records that aren't in the given current records, and
   * update the pivot rows of those that are
   */
  protected async attachNew(
    records: Record<string, Record<string, any>>,
    current: Set<string>,
    touch: boolean = true
  ): Promise<{ attached: any[]; updated: any[] }> {
    const changes = { attached: [] as any[], updated: [] as any[] };

    for (const [key, attributes] of Object.entries(records)) {
      const id = this.castKey(key);

      // A key that isn't attached yet gets its own pivot row with its own
      // attributes; one that is keeps any pivot value the record does not
      // mention and only takes what the record says.
      if (!current.has(key)) {
        await this.attach(id, attributes, touch);
        changes.attached.push(id);
      } else if (Object.keys(attributes).length > 0 && (await this.updateExistingPivot(id, attributes, touch)) > 0) {
        changes.updated.push(id);
      }
    }

    return changes;
  }

  /**
   * Toggle models from the parent
   *
   * Currently attached records are detached, missing ones attached with their
   * pivot values intact.
   */
  async toggle(
    ids: any | any[] | Record<any, Record<string, any>>,
    touch: boolean = true
  ): Promise<PivotToggleChanges> {
    const changes: PivotToggleChanges = {
      attached: [],
      detached: [],
    };

    const records = this.formatRecordsList(this.parseIds(ids));
    const current = await this.newPivotQuery().pluck(this.relatedPivotKey);

    const detach = current.filter((id: any) => Object.prototype.hasOwnProperty.call(records, this.keyString(id)));

    if (detach.length > 0) {
      await this.detach(detach, false);
      changes.detached = this.castKeys(detach);
    }

    const detachedKeys = new Set(detach.map((id: any) => this.keyString(id)));
    const attach: Record<string, Record<string, any>> = {};

    for (const [key, attributes] of Object.entries(records)) {
      if (!detachedKeys.has(key)) {
        attach[key] = attributes;
      }
    }

    if (Object.keys(attach).length > 0) {
      await this.attach(attach, {}, false);
      changes.attached = Object.keys(attach).map((key) => this.castKey(key));
    }

    if (touch && (changes.attached.length > 0 || changes.detached.length > 0)) {
      await this.touchIfTouching();
    }

    return changes;
  }

  /**
   * Update an existing pivot record on the table
   *
   * Returns the number of rows affected, so `sync` can report exactly the
   * ids that actually changed. With a custom pivot class the row is loaded
   * and saved instead, which routes the write through its casts, events and
   * timestamps.
   */
  async updateExistingPivot(id: any, attributes: Record<string, any>, touch: boolean = true): Promise<number> {
    if (this.usingClass) {
      return this.updateExistingPivotUsingCustomClass(id, attributes, touch);
    }

    if (this.hasPivotColumn(this.updatedAt())) {
      attributes = this.addTimestampsToAttachment({ ...attributes }, true);
    }

    const updated = await this.newPivotStatementForId(id).update(await this.castAttributes(attributes));

    if (touch) {
      await this.touchIfTouching();
    }

    return updated;
  }

  /**
   * Update the pivot row through its model, writing only when the given
   * attributes actually differ from what is stored
   */
  protected async updateExistingPivotUsingCustomClass(
    id: any,
    attributes: Record<string, any>,
    touch: boolean
  ): Promise<number> {
    const [pivot] = await this.getCurrentlyAttachedPivotsForIds([id]);

    const updated = pivot ? pivot.fill(attributes).isDirty() : false;

    if (updated) {
      await pivot!.save();
    }

    if (touch) {
      await this.touchIfTouching();
    }

    return updated ? 1 : 0;
  }

  /**
   * Get the pivot models that are currently attached
   */
  protected async getCurrentlyAttachedPivots(): Promise<Pivot[]> {
    return this.getCurrentlyAttachedPivotsForIds();
  }

  /**
   * Get the pivot models currently attached, optionally narrowed to ids
   */
  protected async getCurrentlyAttachedPivotsForIds(ids: any = null): Promise<Pivot[]> {
    let query = this.newPivotQuery();

    if (ids !== null && ids !== undefined) {
      query = query.whereIn(this.relatedPivotKey, this.idList(this.parseIds(ids)));
    }

    const rows = await query.get();

    const pivots: Pivot[] = [];

    for (const row of rows) {
      pivots.push(await this.newPivot(row as Record<string, any>, true));
    }

    return pivots;
  }

  /**
   * Create a new pivot model instance
   */
  async newPivot(attributes: Record<string, any> = {}, exists: boolean = false): Promise<Pivot> {
    const pivotClass = await this.getPivotClass();

    const pivot = pivotClass.fromRawAttributes(
      this.parent,
      { ...this.pivotValueDefaults(), ...attributes },
      this.table,
      exists
    );

    pivot.setPivotKeys(this.foreignPivotKey, this.relatedPivotKey).setRelatedModel(this.related);

    if (this.usingTimestamps) {
      pivot.useTimestampColumns(this.createdAt(), this.updatedAt());
    }

    return pivot;
  }

  /**
   * Create a new pivot model instance that already exists in the table
   */
  async newExistingPivot(attributes: Record<string, any> = {}): Promise<Pivot> {
    return this.newPivot(attributes, true);
  }

  /**
   * Get a new plain query builder for the pivot table
   */
  newPivotStatement(): Builder {
    return this.parent.getConnection().table(this.table);
  }

  /**
   * Get a new pivot statement for a given related ID
   */
  newPivotStatementForId(id: any): Builder {
    return this.newPivotQuery().whereIn(this.relatedPivotKey, this.idList(this.parseIds(id)));
  }

  /**
   * Create a new query builder for the pivot table
   *
   * Every pivot restriction the relation carries is applied unqualified: the
   * statement runs against the pivot table alone, so no column can be
   * ambiguous here.
   */
  newPivotQuery(): Builder {
    let query = this.newPivotStatement();

    for (const [column, operator, value, boolean] of this.pivotWheres) {
      query = boolean === 'or' ? query.orWhere(column, operator, value) : query.where(column, operator, value);
    }

    for (const [column, values, boolean, not] of this.pivotWhereIns) {
      query = not ? query.whereNotIn(column, values, boolean) : query.whereIn(column, values, boolean);
    }

    for (const [column, boolean, not] of this.pivotWhereNulls) {
      if (boolean === 'and') {
        query = not ? query.whereNotNull(column) : query.whereNull(column);
      } else {
        query = query.whereRaw(`${column} is ${not ? 'not ' : ''}null`, [], 'or');
      }
    }

    return query.where(this.foreignPivotKey, '=', this.parent.getAttribute(this.parentKey));
  }

  /**
   * Get all of the related model ids for this relation
   */
  async allRelatedIds(): Promise<any[]> {
    return this.newPivotQuery().pluck(this.relatedPivotKey);
  }

  /**
   * Touch all related models currently attached to the parent
   */
  async touch(): Promise<void> {
    const column = this.related.getUpdatedAtColumn();

    if (!column) {
      return;
    }

    const ids = await this.allRelatedIds();

    if (ids.length === 0) {
      return;
    }

    await this.related
      .newQuery()
      .whereIn(this.related.getKeyName(), ids)
      .update({ [column]: new Date() });
  }

  /**
   * Touch the parent and the related models when either side of the
   * relationship declares the other in its `touches` list
   * Laravel: BelongsToMany::touchIfTouching()
   */
  async touchIfTouching(): Promise<void> {
    if (this.touching) {
      return;
    }

    this.touching = true;

    try {
      if (this.touchingParent()) {
        await this.parent.touch();
      }

      if (this.parentTouchesRelation()) {
        await this.touch();
      }
    } finally {
      this.touching = false;
    }
  }

  /**
   * Whether the related model touches this relation's inverse, which is what
   * makes the parent's timestamp move
   */
  protected touchingParent(): boolean {
    return this.modelTouches(this.related, this.guessInverseRelation());
  }

  /**
   * Whether the parent model touches this relation by name
   */
  protected parentTouchesRelation(): boolean {
    return this.modelTouches(this.parent, this.relationName);
  }

  /**
   * The relation names a model declared in its `touches` list, if it has one
   */
  protected modelTouches(model: Ensemble, relation: string): boolean {
    const touches = (model as any).touches ?? (model.constructor as any).touches ?? [];

    return relation !== '' && Array.isArray(touches) && touches.includes(relation);
  }

  /**
   * The conventional name of this relation's inverse: the parent's class,
   * pluralised and camel-cased, as the related model would declare it
   */
  protected guessInverseRelation(): string {
    const base = this.snakeName((this.parent.constructor as any).name ?? '');

    return this.camelCase(this.pluralName(base));
  }

  protected snakeName(value: string): string {
    return value
      .replace(/([A-Z])/g, '_$1')
      .toLowerCase()
      .replace(/^_/, '');
  }

  protected pluralName(value: string): string {
    return /(s|x|z|ch|sh)$/.test(value) ? `${value}es` : value.endsWith('y') ? `${value.slice(0, -1)}ies` : `${value}s`;
  }

  protected camelCase(value: string): string {
    return value
      .split('_')
      .filter((part) => part !== '')
      .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
      .join('');
  }

  /**
   * The name of the pivot's "created at" column
   */
  createdAt(): string {
    return this.pivotCreatedAt ?? this.parent.getCreatedAtColumn() ?? 'created_at';
  }

  /**
   * The name of the pivot's "updated at" column
   */
  updatedAt(): string {
    return this.pivotUpdatedAt ?? this.parent.getUpdatedAtColumn() ?? 'updated_at';
  }

  /**
   * Format the records for attaching: one row per id, keyed entries carrying
   * their own attributes
   */
  protected async formatAttachRecords(
    ids: any[] | Record<string, any>,
    attributes: Record<string, any>
  ): Promise<Record<string, any>[]> {
    const entries: Array<[any, Record<string, any> | null]> = Array.isArray(ids)
      ? ids.map((item: any) => {
          if (item !== null && typeof item === 'object') {
            const { id, ...recordAttributes } = item;

            return [id, recordAttributes] as [any, Record<string, any>];
          }

          return [item, null] as [any, Record<string, any> | null];
        })
      : Object.entries(ids ?? {}).map(
          ([id, value]) => [this.castKey(id), (value ?? {}) as Record<string, any>] as [any, Record<string, any>]
        );

    const hasTimestamps = this.hasPivotColumn(this.createdAt()) || this.hasPivotColumn(this.updatedAt());

    const records: Record<string, any>[] = [];
    const seen = new Set<string>();

    for (const [id, extra] of entries) {
      const record = {
        ...this.baseAttachRecord(id, hasTimestamps),
        ...(await this.castAttributes({ ...(extra ?? {}), ...attributes })),
      };

      // A duplicate (parent, related) pair would collide with the pivot's
      // unique constraint; the first one wins, the way keyed sync records do.
      const uniqueness = this.pivotUniquenessKey(record);

      if (seen.has(uniqueness)) {
        continue;
      }

      seen.add(uniqueness);
      records.push(record);
    }

    return records;
  }

  /**
   * Create a new pivot attachment record
   */
  protected baseAttachRecord(id: any, timed: boolean): Record<string, any> {
    const record: Record<string, any> = {
      [this.relatedPivotKey]: id,
      [this.foreignPivotKey]: this.parent.getAttribute(this.parentKey),
    };

    if (timed) {
      return this.addTimestampsToAttachment(record);
    }

    for (const value of this.pivotValues) {
      record[value.column] = value.value;
    }

    return record;
  }

  /**
   * Set the creation and update timestamps on an attach record
   */
  protected addTimestampsToAttachment(record: Record<string, any>, exists: boolean = false): Record<string, any> {
    const fresh = new Date();

    if (!exists && this.hasPivotColumn(this.createdAt())) {
      record[this.createdAt()] = fresh;
    }

    if (this.hasPivotColumn(this.updatedAt())) {
      record[this.updatedAt()] = fresh;
    }

    return record;
  }

  /**
   * The columns that identify one pivot row, for duplicate detection
   */
  protected pivotUniquenessKey(record: Record<string, any>): string {
    return `${String(record[this.foreignPivotKey])}::${String(record[this.relatedPivotKey])}`;
  }

  /**
   * The pivot column values new records receive by default
   */
  protected pivotValueDefaults(): Record<string, any> {
    const defaults: Record<string, any> = {};

    for (const entry of this.pivotValues) {
      defaults[entry.column] = entry.value;
    }

    return defaults;
  }

  /**
   * Format the sync / toggle record list so that it is keyed by ID
   */
  protected formatRecordsList(parsed: any[] | Record<string, any>): Record<string, Record<string, any>> {
    const records: Record<string, Record<string, any>> = {};

    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item !== null && typeof item === 'object') {
          const { id, ...attributes } = item as any;

          records[this.keyString(id)] = attributes;
        } else {
          records[this.keyString(item)] = {};
        }
      }

      return records;
    }

    for (const [key, value] of Object.entries(parsed ?? {})) {
      records[this.keyString(key)] = value && typeof value === 'object' ? (value as Record<string, any>) : {};
    }

    return records;
  }

  /**
   * Get all of the IDs from the given mixed value
   *
   * A keyed object survives as a keyed object so each id travels with the
   * pivot attributes given for it.
   */
  protected parseIds(value: any): any[] | Record<string, any> {
    if (isEnsembleModel(value)) {
      return [value.getAttribute(this.relatedKey)];
    }

    if (value instanceof EnsembleCollection) {
      return value.map((model: Ensemble) => model.getAttribute(this.relatedKey));
    }

    if (Array.isArray(value)) {
      return value.map((item: any) => (isEnsembleModel(item) ? item.getAttribute(this.relatedKey) : item));
    }

    if (value !== null && typeof value === 'object') {
      const records: Record<string, any> = {};

      for (const [key, item] of Object.entries(value)) {
        records[key] = item && typeof item === 'object' ? item : {};
      }

      return records;
    }

    return [value];
  }

  /**
   * The plain id list of a parsed value
   */
  protected idList(parsed: any[] | Record<string, any>): any[] {
    return Array.isArray(parsed) ? parsed : Object.keys(parsed).map((key) => this.castKey(key));
  }

  /**
   * The key in its comparison form: numeric ids and numeric strings agree
   */
  protected keyString(key: any): string {
    return String(key);
  }

  /**
   * Cast the given keys to integers if they are numeric and string otherwise
   */
  protected castKeys(keys: any[]): any[] {
    return keys.map((key) => this.castKey(key));
  }

  /**
   * Cast the given key to the related model's primary key type
   */
  protected castKey(key: any): any {
    return this.getTypeSwapValue(this.related.getKeyType(), key);
  }

  /**
   * Cast the given pivot attributes through the pivot model when one is used
   */
  protected async castAttributes(attributes: Record<string, any>): Promise<Record<string, any>> {
    return this.usingClass ? (await this.newPivot()).fill(attributes).getAttributes() : attributes;
  }

  /**
   * Convert a given value to a given type value
   */
  protected getTypeSwapValue(type: string, value: any): any {
    switch (String(type).toLowerCase()) {
      case 'int':
      case 'integer': {
        const numeric = Number(value);
        return Number.isNaN(numeric) ? value : numeric;
      }
      case 'real':
      case 'float':
      case 'double': {
        const numeric = Number(value);
        return Number.isNaN(numeric) ? value : numeric;
      }
      case 'string':
        return String(value);
      default:
        return value;
    }
  }

  /**
   * Specify the custom pivot model to use for the relationship
   */
  using(pivotClass: typeof Pivot): this {
    this.usingClass = pivotClass;

    return this;
  }

  /**
   * Get the class being used for pivot models
   */
  async getPivotClass(): Promise<typeof Pivot> {
    return this.usingClass ?? (await this.defaultPivotClass());
  }

  /**
   * The pivot model the relation falls back to when none was declared
   */
  protected async defaultPivotClass(): Promise<typeof Pivot> {
    const classes = await pivotBaseClasses();

    return classes.Pivot;
  }

  /**
   * Get the name of the pivot accessor
   */
  getPivotAccessor(): string {
    return this.accessor;
  }

  /**
   * Set the name of the pivot accessor
   */
  as(accessor: string): this {
    this.accessor = accessor;
    return this;
  }

  /**
   * Get the pivot columns for this relationship
   */
  getPivotColumns(): string[] {
    return [...this.pivotColumns];
  }

  /**
   * Get the pivot table name
   */
  getTable(): string {
    return this.table;
  }

  /**
   * Get the foreign pivot key name
   */
  getForeignPivotKeyName(): string {
    return this.foreignPivotKey;
  }

  /**
   * Get the related pivot key name
   */
  getRelatedPivotKeyName(): string {
    return this.relatedPivotKey;
  }

  /**
   * Get the parent key name
   */
  getParentKeyName(): string {
    return this.parentKey;
  }

  /**
   * Get the related key name
   */
  getRelatedKeyName(): string {
    return this.relatedKey;
  }

  /**
   * Get the relationship name
   */
  getRelationName(): string {
    return this.relationName;
  }
}
