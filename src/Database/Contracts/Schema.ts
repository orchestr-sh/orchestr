/**
 * Schema Interface
 *
 * Defines the contract for schema/migration operations
 */

import type { BlueprintCommand, BlueprintState, IndexDefinition } from '../Migrations/Blueprint';
import type { SchemaConnection, SchemaGrammar } from '../Migrations/Grammars/SchemaGrammar';
import type { Expression } from '../Query/Expression';

export interface Schema {
  /**
   * Create a new table
   */
  create(tableName: string, callback: (table: Blueprint) => void): Promise<void>;

  /**
   * Modify an existing table
   */
  table(tableName: string, callback: (table: Blueprint) => void): Promise<void>;

  /**
   * Drop a table
   */
  drop(tableName: string): Promise<void>;

  /**
   * Drop a table if it exists
   */
  dropIfExists(tableName: string): Promise<void>;

  /**
   * Rename a table
   */
  rename(from: string, to: string): Promise<void>;

  /**
   * Determine if a table exists
   */
  hasTable(tableName: string): Promise<boolean>;

  /**
   * Determine if a column exists on a table
   */
  hasColumn(tableName: string, columnName: string): Promise<boolean>;

  /**
   * Turn foreign key enforcement off for the connection
   */
  disableForeignKeyConstraints(): Promise<void>;

  /**
   * Turn foreign key enforcement back on for the connection
   */
  enableForeignKeyConstraints(): Promise<void>;

  /**
   * Run a callback with foreign key enforcement switched off, restoring it
   * afterwards even when the callback throws.
   */
  withoutForeignKeyConstraints<T>(callback: () => Promise<T> | T): Promise<T>;

  /**
   * Create the vector extension (pgvector) if it does not exist yet.
   *
   * PostgreSQL installs the extension; drivers without an extension mechanism
   * fail with a clear error instead of running nothing.
   */
  ensureVectorExtensionExists(schema?: string): Promise<void>;
}

export interface Blueprint {
  /**
   * The table the blueprint describes
   */
  table: string;

  /**
   * Add an auto-incrementing ID column
   */
  id(column?: string): ColumnDefinition;

  /**
   * Add a big auto-incrementing ID column
   */
  bigIncrements(column: string): ColumnDefinition;

  /**
   * Add an auto-incrementing column
   */
  increments(column: string): ColumnDefinition;

  /**
   * Add a tiny auto-incrementing column
   */
  tinyIncrements(column: string): ColumnDefinition;

  /**
   * Add a small auto-incrementing column
   */
  smallIncrements(column: string): ColumnDefinition;

  /**
   * Add a medium auto-incrementing column
   */
  mediumIncrements(column: string): ColumnDefinition;

  /**
   * Add a UUID column
   */
  uuid(column: string): ColumnDefinition;

  /**
   * Add a ULID column
   */
  ulid(column: string, length?: number): ColumnDefinition;

  /**
   * Add a fixed-length string column
   */
  char(column: string, length?: number): ColumnDefinition;

  /**
   * Add a string column
   */
  string(column: string, length?: number): ColumnDefinition;

  /**
   * Add a tiny text column
   */
  tinyText(column: string): ColumnDefinition;

  /**
   * Add a text column
   */
  text(column: string): ColumnDefinition;

  /**
   * Add a medium text column
   */
  mediumText(column: string): ColumnDefinition;

  /**
   * Add a long text column
   */
  longText(column: string): ColumnDefinition;

  /**
   * Add an integer column
   */
  integer(column: string, autoIncrement?: boolean, unsigned?: boolean): ColumnDefinition;

  /**
   * Add a big integer column
   */
  bigInteger(column: string, autoIncrement?: boolean, unsigned?: boolean): ColumnDefinition;

  /**
   * Add a medium integer column
   */
  mediumInteger(column: string, autoIncrement?: boolean, unsigned?: boolean): ColumnDefinition;

  /**
   * Add a small integer column
   */
  smallInteger(column: string, autoIncrement?: boolean, unsigned?: boolean): ColumnDefinition;

  /**
   * Add a tiny integer column
   */
  tinyInteger(column: string, autoIncrement?: boolean, unsigned?: boolean): ColumnDefinition;

  /**
   * Add an unsigned integer column
   */
  unsignedInteger(column: string, autoIncrement?: boolean): ColumnDefinition;

  /**
   * Add an unsigned medium integer column
   */
  unsignedMediumInteger(column: string, autoIncrement?: boolean): ColumnDefinition;

  /**
   * Add an unsigned small integer column
   */
  unsignedSmallInteger(column: string, autoIncrement?: boolean): ColumnDefinition;

  /**
   * Add an unsigned tiny integer column
   */
  unsignedTinyInteger(column: string, autoIncrement?: boolean): ColumnDefinition;

  /**
   * Add an unsigned big integer column
   */
  unsignedBigInteger(column: string, autoIncrement?: boolean): ColumnDefinition;

  /**
   * Add a decimal column
   */
  decimal(column: string, precision?: number, scale?: number): ColumnDefinition;

  /**
   * Add a float column
   */
  float(column: string, precision?: number, scale?: number): ColumnDefinition;

  /**
   * Add a double column
   */
  double(column: string, precision?: number, scale?: number): ColumnDefinition;

  /**
   * Add a boolean column
   */
  boolean(column: string): ColumnDefinition;

  /**
   * Add a date column
   */
  date(column: string): ColumnDefinition;

  /**
   * Add a datetime column
   */
  datetime(column: string, precision?: number): ColumnDefinition;

  /**
   * Add a datetime column with time zone
   */
  dateTimeTz(column: string, precision?: number): ColumnDefinition;

  /**
   * Add a time column
   */
  time(column: string, precision?: number): ColumnDefinition;

  /**
   * Add a time column with time zone
   */
  timeTz(column: string, precision?: number): ColumnDefinition;

  /**
   * Add a timestamp column
   */
  timestamp(column: string, precision?: number): ColumnDefinition;

  /**
   * Add a timestamp column with time zone
   */
  timestampTz(column: string, precision?: number): ColumnDefinition;

  /**
   * Add a year column
   */
  year(column: string): ColumnDefinition;

  /**
   * Add created_at and updated_at timestamp columns
   */
  timestamps(precision?: number): void;

  /**
   * Add nullable created_at and updated_at timestamp columns
   */
  nullableTimestamps(precision?: number): void;

  /**
   * Add timezone-carrying created_at and updated_at timestamp columns
   */
  timestampsTz(precision?: number): void;

  /**
   * Add nullable timezone-carrying created_at and updated_at columns
   */
  nullableTimestampsTz(precision?: number): void;

  /**
   * Add a JSON column
   */
  json(column: string): ColumnDefinition;

  /**
   * Add a JSONB column
   */
  jsonb(column: string): ColumnDefinition;

  /**
   * Add a binary column
   */
  binary(column: string): ColumnDefinition;

  /**
   * Add an enum column
   */
  enum(column: string, values: string[]): ColumnDefinition;

  /**
   * Add a set column (MySQL only; other drivers refuse it)
   */
  set(column: string, values: string[]): ColumnDefinition;

  /**
   * Add an IP address column
   */
  ipAddress(column?: string): ColumnDefinition;

  /**
   * Add a MAC address column
   */
  macAddress(column?: string): ColumnDefinition;

  /**
   * Add a geometry column
   */
  geometry(column: string, subtype?: string, srid?: number): ColumnDefinition;

  /**
   * Add a geography column
   */
  geography(column: string, subtype?: string, srid?: number): ColumnDefinition;

  /**
   * Add a generated, computed column from an expression
   */
  computed(column: string, expression: string): ColumnDefinition;

  /**
   * Add a column from a verbatim definition fragment
   */
  rawColumn(column: string, definition: string): ColumnDefinition;

  /**
   * Add a remember token column
   */
  rememberToken(): ColumnDefinition;

  /**
   * Add soft delete columns
   */
  softDeletes(column?: string, precision?: number): ColumnDefinition;

  /**
   * Add a timezone-carrying soft delete column
   */
  softDeletesTz(column?: string, precision?: number): ColumnDefinition;

  /**
   * Add a datetime soft delete column
   */
  softDeletesDatetime(column?: string, precision?: number): ColumnDefinition;

  /**
   * Add a foreign key column, ready to be pointed at a table with
   * `constrained()`
   */
  foreignId(column: string): ForeignIdColumnDefinition;

  /**
   * Add a UUID foreign key column
   */
  foreignUuid(column: string): ForeignIdColumnDefinition;

  /**
   * Add a ULID foreign key column
   */
  foreignUlid(column: string, length?: number): ForeignIdColumnDefinition;

  /**
   * Add a foreign key column for a model: `foreignIdFor(User)` creates
   * `user_id` referencing the primary key of the `users` table.
   *
   * The model may be given as a class, an instance, or a plain name.
   */
  foreignIdFor(model: ModelIdentifier, column?: string): ForeignIdColumnDefinition;

  /**
   * Add a UUID foreign key column for a model
   */
  foreignUuidFor(model: ModelIdentifier, column?: string): ForeignIdColumnDefinition;

  /**
   * Add a ULID foreign key column for a model
   */
  foreignUlidFor(model: ModelIdentifier, column?: string): ForeignIdColumnDefinition;

  /**
   * Add the `<name>_type` and `<name>_id` columns of a polymorphic relation
   */
  morphs(name: string, indexName?: string, after?: string): void;

  /**
   * Add nullable `<name>_type` and `<name>_id` polymorphic relation columns
   */
  nullableMorphs(name: string, indexName?: string, after?: string): void;

  /**
   * Add a numeric-ID polymorphic pair with its index
   */
  numericMorphs(name: string, indexName?: string, after?: string): void;

  /**
   * Add a nullable numeric-ID polymorphic pair with its index
   */
  nullableNumericMorphs(name: string, indexName?: string, after?: string): void;

  /**
   * Add a UUID-ID polymorphic pair with its index
   */
  uuidMorphs(name: string, indexName?: string, after?: string): void;

  /**
   * Add a nullable UUID-ID polymorphic pair with its index
   */
  nullableUuidMorphs(name: string, indexName?: string, after?: string): void;

  /**
   * Add a ULID-ID polymorphic pair with its index
   */
  ulidMorphs(name: string, indexName?: string, after?: string): void;

  /**
   * Add a nullable ULID-ID polymorphic pair with its index
   */
  nullableUlidMorphs(name: string, indexName?: string, after?: string): void;

  /**
   * Add an index
   */
  index(columns: string | string[], indexName?: string): void;

  /**
   * Add a unique index
   */
  unique(columns: string | string[], indexName?: string): void;

  /**
   * Add a full-text index
   */
  fullText(columns: string | string[], indexName?: string): void;

  /**
   * Add a spatial index
   */
  spatialIndex(columns: string | string[], indexName?: string): void;

  /**
   * Add an index over a raw SQL expression; the name is required because
   * there are no columns to derive one from
   */
  rawIndex(expression: string | Expression, indexName: string): void;

  /**
   * Add a primary key
   */
  primary(columns: string | string[]): void;

  /**
   * Add a vector column, optionally sized with its dimension count
   */
  vector(column: string, dimensions?: number): ColumnDefinition;

  /**
   * Add a vector index on a column
   */
  vectorIndex(column: string | string[], indexName?: string): void;

  /**
   * Add a foreign key
   */
  foreign(columns: string | string[], indexName?: string): ForeignKeyDefinition;

  /**
   * Indicate that this blueprint creates the table
   */
  create(): void;

  /**
   * Create the table for the lifetime of the session only
   */
  temporary(): void;

  /**
   * Set the table's default character set (MySQL)
   */
  charset(charset: string): void;

  /**
   * Set the table's default collation (MySQL)
   */
  collation(collation: string): void;

  /**
   * Set the table's storage engine (MySQL)
   */
  engine(engine: string): void;

  /**
   * Indicate that the table should be dropped
   */
  drop(): void;

  /**
   * Indicate that the table should be dropped if it exists
   */
  dropIfExists(): void;

  /**
   * Rename the table to a given name
   */
  rename(to: string): void;

  /**
   * Add the columns of a callback after the given column
   */
  after(column: string, callback: (table: Blueprint) => void): void;

  /**
   * Drop a column
   */
  dropColumn(column: string | string[]): void;

  /**
   * Drop the created_at and updated_at columns, or one timestamp column by name
   */
  dropTimestamps(column?: string): void;

  /**
   * Drop the timezone-carrying created_at and updated_at columns
   */
  dropTimestampsTz(): void;

  /**
   * Drop the soft delete column
   */
  dropSoftDeletes(column?: string): void;

  /**
   * Drop the timezone-carrying soft delete column
   */
  dropSoftDeletesTz(column?: string): void;

  /**
   * Drop the remember_token column
   */
  dropRememberToken(): void;

  /**
   * Drop the polymorphic columns and the index covering them
   */
  dropMorphs(name: string, indexName?: string): void;

  /**
   * Drop an index by name, or by the columns it covers
   */
  dropIndex(columns: string | string[]): void;

  /**
   * Drop a unique index by name, or by the columns it covers
   */
  dropUnique(columns: string | string[]): void;

  /**
   * Drop the primary key
   */
  dropPrimary(): void;

  /**
   * Drop a full-text index by name, or by the columns it covers
   */
  dropFullText(columns: string | string[]): void;

  /**
   * Drop a spatial index by name, or by the columns it covers
   */
  dropSpatialIndex(columns: string | string[]): void;

  /**
   * Drop a foreign key by name, or by the columns it covers
   */
  dropForeign(columns: string | string[]): void;

  /**
   * Drop a constrained foreign key column and its constraint
   */
  dropConstrainedForeignId(column: string): void;

  /**
   * Drop a constrained foreign key column named after a model
   */
  dropConstrainedForeignIdFor(model: ModelIdentifier, column?: string): void;

  /**
   * Drop a vector index by name, or by the column it covers
   */
  dropVectorIndex(column: string | string[]): void;

  /**
   * Rename an index
   */
  renameIndex(from: string | string[], to: string): void;

  /**
   * Rename a column
   */
  renameColumn(from: string, to: string): void;

  /**
   * Redefine existing columns instead of adding them
   */
  change(column: ColumnDefinition | ColumnDefinition[]): void;

  /**
   * The columns this blueprint adds, in declaration order
   */
  getColumns(): ColumnDefinition[];

  /**
   * The columns to add; changed definitions live in the commands
   */
  getAddedColumns(): ColumnDefinition[];

  /**
   * The commands this blueprint carries, in execution order
   */
  getCommands(): BlueprintCommand[];

  /**
   * The configured table prefix the blueprint was created with
   */
  getPrefix(): string;

  /**
   * A deterministic snapshot of the blueprint
   */
  getState(): BlueprintState;

  /**
   * The statements this blueprint compiles to, in execution order
   */
  toSql(grammar: SchemaGrammar): string[];

  /**
   * Execute the blueprint against a connection
   */
  build(grammar: SchemaGrammar, connection: SchemaConnection): Promise<void>;
}

export interface ColumnDefinition {
  /**
   * Allow NULL values
   */
  nullable(): this;

  /**
   * Set a default value
   */
  default(value: any): this;

  /**
   * Mark as unsigned (for numeric types)
   */
  unsigned(): this;

  /**
   * Make the column count rows on its own (for integer types)
   */
  autoIncrement(value?: boolean): this;

  /**
   * Add a unique constraint
   */
  unique(indexName?: string): this;

  /**
   * Add an index
   */
  index(indexName?: string): this;

  /**
   * Add a full-text index over this column
   */
  fullText(indexName?: string): this;

  /**
   * Add a spatial index over this column
   */
  spatialIndex(indexName?: string): this;

  /**
   * Set as primary key
   */
  primary(): this;

  /**
   * Add a comment
   */
  comment(comment: string): this;

  /**
   * Store the column with this character set (MySQL)
   */
  charset(charset: string): this;

  /**
   * Compare and sort the column with this collation
   */
  collation(collation: string): this;

  /**
   * Derive the column from an expression on read
   */
  virtualAs(expression: string): this;

  /**
   * Derive the column from an expression and persist the result
   */
  storedAs(expression: string): this;

  /**
   * Back the column with an identity sequence (PostgreSQL)
   */
  generatedAs(options?: string | boolean, always?: boolean): this;

  /**
   * Require an identity sequence to produce every value (PostgreSQL)
   */
  always(value?: boolean): this;

  /**
   * Hide the column from `SELECT *` (MySQL)
   */
  invisible(value?: boolean): this;

  /**
   * Place column after another column
   */
  after(column: string): this;

  /**
   * Place column first
   */
  first(): this;

  /**
   * Redefine the column this definition describes instead of creating it
   */
  change(): this;
}

export interface ForeignKeyDefinition {
  /**
   * Specify the referenced column(s)
   */
  references(columns: string | string[]): this;

  /**
   * Specify the referenced table
   */
  on(table: string): this;

  /**
   * Set the ON DELETE action
   */
  onDelete(action: 'cascade' | 'set null' | 'restrict' | 'no action'): this;

  /**
   * Set the ON UPDATE action
   */
  onUpdate(action: 'cascade' | 'set null' | 'restrict' | 'no action'): this;
}

/**
 * The fluent foreign key column returned by `foreignId()` and
 * `foreignIdFor()`: an unsigned big integer that can attach its own constraint
 * and name its referential actions.
 */
export interface ForeignIdColumnDefinition extends ColumnDefinition {
  /**
   * Attach the foreign key constraint, deriving the table from the column name
   * when it is not given
   */
  constrained(referencedTable?: string, referencedColumn?: string): this;

  /**
   * Set the ON DELETE action
   */
  onDelete(action: 'cascade' | 'set null' | 'restrict' | 'no action'): this;

  /**
   * Set the ON UPDATE action
   */
  onUpdate(action: 'cascade' | 'set null' | 'restrict' | 'no action'): this;

  /**
   * Delete dependent rows with their parent
   */
  cascadeOnDelete(): this;

  /**
   * Update dependent rows with their parent
   */
  cascadeOnUpdate(): this;

  /**
   * Null out dependent rows when the parent is deleted
   */
  nullOnDelete(): this;

  /**
   * Null out dependent rows when the parent is updated
   */
  nullOnUpdate(): this;

  /**
   * Block deleting a row that is still referenced
   */
  restrictOnDelete(): this;

  /**
   * Block updating a row that is still referenced
   */
  restrictOnUpdate(): this;

  /**
   * Leave deletes to the database default
   */
  noActionOnDelete(): this;

  /**
   * Leave updates to the database default
   */
  noActionOnUpdate(): this;
}

export type { BlueprintCommand, BlueprintState, IndexDefinition };

/**
 * Anything `foreignIdFor()` can name a model with: the class, an instance of
 * it, or the model's name.
 */
export type ModelIdentifier = Function | { constructor: Function } | string;
