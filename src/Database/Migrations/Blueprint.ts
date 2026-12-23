/**
 * Blueprint
 *
 * Defines a table schema in a migration
 */

import type { ModelIdentifier } from '@/Database/Contracts/Schema';
import type { Expression } from '@/Database/Query/Expression';
import { Blueprint as IBlueprint } from '@/Database/Contracts/Schema';
import { raw } from '@/Database/Query/Expression';
import type { SchemaConnection, SchemaGrammar } from './Grammars/SchemaGrammar';
import { ColumnDefinition } from './ColumnDefinition';
import { ForeignIdColumnDefinition } from './ForeignIdColumnDefinition';
import { ForeignKeyDefinition } from './ForeignKeyDefinition';
import { pluralize, snakeCase } from './Naming';

export interface IndexDefinition {
  columns: (string | Expression)[];
  name?: string;
  type: 'index' | 'unique' | 'primary' | 'vector' | 'fulltext' | 'spatial';
}

/**
 * A schema operation on an existing table: dropping something, renaming
 * something, or redefining a column.
 *
 * `name` is the constraint/index name when the caller gave one and `columns`
 * the columns it covers when they did not; the grammar turns the column list
 * into the name `index()`/`unique()`/`foreign()` would have generated, so the
 * naming rules live in one place.
 */
export interface BlueprintCommand {
  type:
    | 'createTable'
    | 'dropTable'
    | 'dropIfExistsTable'
    | 'renameTable'
    | 'dropColumn'
    | 'dropIndex'
    | 'dropUnique'
    | 'dropPrimary'
    | 'dropForeign'
    | 'dropFullText'
    | 'dropSpatialIndex'
    | 'dropVectorIndex'
    | 'renameColumn'
    | 'renameIndex'
    | 'change';
  /** Explicit name of the index, constraint or key the command targets. */
  name?: string;
  /** Columns the command drops or renames, or covers by name. */
  columns?: string[];
  /** Column or index being renamed from. */
  from?: string;
  /** Column, index or table being renamed to. */
  to?: string;
  /** Column definitions to reapply to existing columns. */
  definitions?: ColumnDefinition[];
}

/**
 * The previous name of the command type, kept so code that typed against it
 * still compiles.
 */
export type DropCommand = BlueprintCommand;

/**
 * A deterministic snapshot of everything the blueprint will compile: the
 * columns in declaration order, the keys, the commands, and the table-level
 * flags. Two equal blueprints have equal states, and the grammar produces the
 * same statements from the same state.
 */
export interface BlueprintState {
  table: string;
  prefix: string;
  creating: boolean;
  temporary: boolean;
  columns: ColumnDefinition[];
  indexes: IndexDefinition[];
  foreignKeys: ForeignKeyDefinition[];
  commands: BlueprintCommand[];
}

export class Blueprint implements IBlueprint {
  public columns: ColumnDefinition[] = [];
  public indexes: IndexDefinition[] = [];
  public foreignKeys: ForeignKeyDefinition[] = [];
  public commands: BlueprintCommand[] = [];
  public isCreate: boolean = false;

  /**
   * Whether the created table lives only for the session (`CREATE TEMPORARY
   * TABLE`).
   */
  public isTemporary: boolean = false;

  /**
   * Table-level character set, collation and storage engine. MySQL is the
   * dialect that speaks all three; the other grammars ignore them, like
   * Laravel's do.
   */
  public tableCharset?: string;
  public tableCollation?: string;
  public tableEngine?: string;

  /**
   * While set, every registered column is placed after this one, and the value
   * moves to the column just added so a block lands in declaration order.
   */
  protected pendingAfter?: string;

  constructor(
    public table: string,
    public prefix: string = ''
  ) {}

  /**
   * Register a column definition so its modifiers can add indexes and changes
   * to the table it belongs to.
   */
  registerColumn(column: ColumnDefinition): ColumnDefinition {
    column.setBlueprint(this);

    if (this.pendingAfter) {
      column.after(this.pendingAfter);
      this.pendingAfter = column.name;
    }

    this.columns.push(column);

    return column;
  }

  /**
   * Register an index on the table. Used by the column modifiers, where the
   * columns are already known.
   */
  addIndex(columns: (string | Expression)[], type: IndexDefinition['type'], indexName?: string): void {
    this.indexes.push({ columns, name: indexName, type });
  }

  /**
   * Add an auto-incrementing ID column
   */
  id(column: string = 'id'): ColumnDefinition {
    return this.bigIncrements(column);
  }

  /**
   * Add a big auto-incrementing ID column
   */
  bigIncrements(column: string): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'bigIncrements'));
    col.isAutoIncrement = true;
    col.isUnsigned = true;
    col.isPrimary = true;

    return col;
  }

  /**
   * Add an auto-incrementing column
   */
  increments(column: string): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'increments'));
    col.isAutoIncrement = true;
    col.isUnsigned = true;
    col.isPrimary = true;

    return col;
  }

  /**
   * Add a tiny auto-incrementing column (1-byte, 0 to 255).
   */
  tinyIncrements(column: string): ColumnDefinition {
    return this.unsignedTinyInteger(column, true);
  }

  /**
   * Add a small auto-incrementing column (2-byte, 0 to 65,535).
   */
  smallIncrements(column: string): ColumnDefinition {
    return this.unsignedSmallInteger(column, true);
  }

  /**
   * Add a medium auto-incrementing column (3-byte, 0 to 16,777,215).
   */
  mediumIncrements(column: string): ColumnDefinition {
    return this.unsignedMediumInteger(column, true);
  }

  /**
   * Add a UUID column
   */
  uuid(column: string): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'uuid'));
    col.length = 36;

    return col;
  }

  /**
   * Add a ULID column: a 26 character sortable identifier.
   */
  ulid(column: string, length: number = 26): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'ulid'));
    col.length = length;

    return col;
  }

  /**
   * Add a fixed-length string column
   */
  char(column: string, length: number = 255): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'char'));
    col.length = length;

    return col;
  }

  /**
   * Add a string column
   */
  string(column: string, length: number = 255): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'string'));
    col.length = length;

    return col;
  }

  /**
   * Add a tiny text column (up to 255 characters on MySQL)
   */
  tinyText(column: string): ColumnDefinition {
    return this.registerColumn(new ColumnDefinition(column, 'tinyText'));
  }

  /**
   * Add a text column
   */
  text(column: string): ColumnDefinition {
    return this.registerColumn(new ColumnDefinition(column, 'text'));
  }

  /**
   * Add a medium text column
   */
  mediumText(column: string): ColumnDefinition {
    return this.registerColumn(new ColumnDefinition(column, 'mediumText'));
  }

  /**
   * Add a long text column
   */
  longText(column: string): ColumnDefinition {
    return this.registerColumn(new ColumnDefinition(column, 'longText'));
  }

  /**
   * Add an integer column
   */
  integer(column: string, autoIncrement: boolean = false, unsigned: boolean = false): ColumnDefinition {
    return this.addIntegerColumn(column, 'integer', autoIncrement, unsigned);
  }

  /**
   * Add a big integer column
   */
  bigInteger(column: string, autoIncrement: boolean = false, unsigned: boolean = false): ColumnDefinition {
    return this.addIntegerColumn(column, 'bigInteger', autoIncrement, unsigned);
  }

  /**
   * Add a medium integer column (3-byte on MySQL)
   */
  mediumInteger(column: string, autoIncrement: boolean = false, unsigned: boolean = false): ColumnDefinition {
    return this.addIntegerColumn(column, 'mediumInteger', autoIncrement, unsigned);
  }

  /**
   * Add a small integer column
   */
  smallInteger(column: string, autoIncrement: boolean = false, unsigned: boolean = false): ColumnDefinition {
    return this.addIntegerColumn(column, 'smallInteger', autoIncrement, unsigned);
  }

  /**
   * Add a tiny integer column
   */
  tinyInteger(column: string, autoIncrement: boolean = false, unsigned: boolean = false): ColumnDefinition {
    return this.addIntegerColumn(column, 'tinyInteger', autoIncrement, unsigned);
  }

  /**
   * Add an unsigned integer column (4-byte, 0 to 4,294,967,295).
   */
  unsignedInteger(column: string, autoIncrement: boolean = false): ColumnDefinition {
    return this.integer(column, autoIncrement, true);
  }

  /**
   * Add an unsigned medium integer column (3-byte on MySQL).
   */
  unsignedMediumInteger(column: string, autoIncrement: boolean = false): ColumnDefinition {
    return this.mediumInteger(column, autoIncrement, true);
  }

  /**
   * Add an unsigned small integer column (2-byte, 0 to 65,535).
   */
  unsignedSmallInteger(column: string, autoIncrement: boolean = false): ColumnDefinition {
    return this.smallInteger(column, autoIncrement, true);
  }

  /**
   * Add an unsigned tiny integer column (1-byte, 0 to 255).
   */
  unsignedTinyInteger(column: string, autoIncrement: boolean = false): ColumnDefinition {
    return this.tinyInteger(column, autoIncrement, true);
  }

  /**
   * Add an unsigned big integer column
   */
  unsignedBigInteger(column: string, autoIncrement: boolean = false): ColumnDefinition {
    return this.bigInteger(column, autoIncrement, true);
  }

  /**
   * Add a decimal column
   */
  decimal(column: string, precision: number = 8, scale: number = 2): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'decimal'));
    col.precision = precision;
    col.scale = scale;

    return col;
  }

  /**
   * Add a float column
   */
  float(column: string, precision?: number, scale?: number): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'float'));
    col.precision = precision;
    col.scale = scale;

    return col;
  }

  /**
   * Add a double column
   */
  double(column: string, precision?: number, scale?: number): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'double'));
    col.precision = precision;
    col.scale = scale;

    return col;
  }

  /**
   * Add a boolean column
   */
  boolean(column: string): ColumnDefinition {
    return this.registerColumn(new ColumnDefinition(column, 'boolean'));
  }

  /**
   * Add a date column
   */
  date(column: string): ColumnDefinition {
    return this.registerColumn(new ColumnDefinition(column, 'date'));
  }

  /**
   * Add a datetime column
   */
  datetime(column: string, precision?: number): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'datetime'));
    col.precision = precision;

    return col;
  }

  /**
   * Add a datetime column that carries the time zone.
   */
  dateTimeTz(column: string, precision?: number): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'dateTimeTz'));
    col.precision = precision;

    return col;
  }

  /**
   * Add a time column
   */
  time(column: string, precision?: number): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'time'));
    col.precision = precision;

    return col;
  }

  /**
   * Add a time column that carries the time zone.
   */
  timeTz(column: string, precision?: number): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'timeTz'));
    col.precision = precision;

    return col;
  }

  /**
   * Add a timestamp column
   */
  timestamp(column: string, precision?: number): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'timestamp'));
    col.precision = precision;

    return col;
  }

  /**
   * Add a timestamp column that carries the time zone.
   */
  timestampTz(column: string, precision?: number): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'timestampTz'));
    col.precision = precision;

    return col;
  }

  /**
   * Add a year column (native YEAR on MySQL, an integer elsewhere).
   */
  year(column: string): ColumnDefinition {
    return this.registerColumn(new ColumnDefinition(column, 'year'));
  }

  /**
   * Add created_at and updated_at timestamp columns
   */
  timestamps(precision?: number): void {
    this.timestamp('created_at', precision).nullable();
    this.timestamp('updated_at', precision).nullable();
  }

  /**
   * Add created_at and updated_at columns, nullable. Alias of `timestamps()`.
   */
  nullableTimestamps(precision?: number): void {
    this.timestamps(precision);
  }

  /**
   * Add timezone-carrying created_at and updated_at timestamp columns
   */
  timestampsTz(precision?: number): void {
    this.timestampTz('created_at', precision).nullable();
    this.timestampTz('updated_at', precision).nullable();
  }

  /**
   * Add timezone-carrying created_at and updated_at columns, nullable. Alias
   * of `timestampsTz()`.
   */
  nullableTimestampsTz(precision?: number): void {
    this.timestampsTz(precision);
  }

  /**
   * Add a JSON column
   */
  json(column: string): ColumnDefinition {
    return this.registerColumn(new ColumnDefinition(column, 'json'));
  }

  /**
   * Add a JSONB column
   */
  jsonb(column: string): ColumnDefinition {
    return this.registerColumn(new ColumnDefinition(column, 'jsonb'));
  }

  /**
   * Add a binary column
   */
  binary(column: string): ColumnDefinition {
    return this.registerColumn(new ColumnDefinition(column, 'binary'));
  }

  /**
   * Add an enum column
   */
  enum(column: string, values: string[]): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'enum'));
    col.enumValues = values;

    return col;
  }

  /**
   * Add a set column: a value drawn from zero or more of the allowed list.
   * Only MySQL has the type; the other grammars refuse it.
   */
  set(column: string, values: string[]): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'set'));
    col.enumValues = values;

    return col;
  }

  /**
   * Add an IP address column. PostgreSQL uses `inet`, MySQL and SQLite a
   * 45-character string wide enough for a mapped IPv6 address.
   */
  ipAddress(column: string = 'ip_address'): ColumnDefinition {
    return this.registerColumn(new ColumnDefinition(column, 'ipAddress'));
  }

  /**
   * Add a MAC address column. PostgreSQL uses `macaddr`, MySQL and SQLite a
   * 17-character string.
   */
  macAddress(column: string = 'mac_address'): ColumnDefinition {
    return this.registerColumn(new ColumnDefinition(column, 'macAddress'));
  }

  /**
   * Add a geometry column. A subtype (`point`, `polygon`, ...) and an SRID
   * narrow it where the dialect understands them.
   */
  geometry(column: string, subtype?: string, srid: number = 0): ColumnDefinition {
    return this.addSpatialColumn(column, 'geometry', subtype, srid);
  }

  /**
   * Add a geography column, which defaults to WGS 84 (SRID 4326).
   */
  geography(column: string, subtype?: string, srid: number = 4326): ColumnDefinition {
    return this.addSpatialColumn(column, 'geography', subtype, srid);
  }

  /**
   * Add a generated, computed column from an expression. None of the supported
   * grammars spells `computed` directly; they point the caller at
   * `virtualAs()` / `storedAs()`.
   */
  computed(column: string, expression: string): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'computed'));
    col.expression = expression;

    return col;
  }

  /**
   * Add a column from a verbatim definition fragment: `<name> <definition>`.
   */
  rawColumn(column: string, definition: string): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'raw'));
    col.definition = definition;

    return col;
  }

  /**
   * Add a remember token column
   */
  rememberToken(): ColumnDefinition {
    return this.string('remember_token', 100).nullable();
  }

  /**
   * Add soft delete columns
   */
  softDeletes(column: string = 'deleted_at', precision?: number): ColumnDefinition {
    return this.timestamp(column, precision).nullable();
  }

  /**
   * Add a timezone-carrying soft delete column
   */
  softDeletesTz(column: string = 'deleted_at', precision?: number): ColumnDefinition {
    return this.timestampTz(column, precision).nullable();
  }

  /**
   * Add a soft delete column as a datetime instead of a timestamp
   */
  softDeletesDatetime(column: string = 'deleted_at', precision?: number): ColumnDefinition {
    return this.datetime(column, precision).nullable();
  }

  /**
   * Add a foreign key column: an unsigned big integer named after the table it
   * points at, ready to be attached with `constrained()`.
   */
  foreignId(column: string): ForeignIdColumnDefinition {
    const col = new ForeignIdColumnDefinition(column);
    this.registerColumn(col);

    return col;
  }

  /**
   * Add a UUID foreign key column, ready for `constrained()`.
   */
  foreignUuid(column: string): ForeignIdColumnDefinition {
    const col = new ForeignIdColumnDefinition(column, 'uuid', { unsigned: false });
    this.registerColumn(col);

    return col;
  }

  /**
   * Add a ULID foreign key column: a 26 character fixed-width string.
   */
  foreignUlid(column: string, length: number = 26): ForeignIdColumnDefinition {
    const col = new ForeignIdColumnDefinition(column, 'char', { unsigned: false, length });
    this.registerColumn(col);

    return col;
  }

  /**
   * Add a foreign key column for a model: `foreignIdFor(User)` creates
   * `user_id` referencing the primary key of the `users` table. A model whose
   * key type is `uuid` or `ulid` gets the matching column type, like Laravel.
   */
  foreignIdFor(model: ModelIdentifier, column?: string): ForeignIdColumnDefinition {
    const reference = this.resolveModelReference(model, column);
    const col = this.foreignKeyColumnFor(reference.keyType, reference.columnName);

    return col.constrained(reference.referencedTable, reference.referencedColumn);
  }

  /**
   * Add a UUID foreign key column for a model.
   */
  foreignUuidFor(model: ModelIdentifier, column?: string): ForeignIdColumnDefinition {
    const reference = this.resolveModelReference(model, column);

    return this.foreignUuid(reference.columnName).constrained(reference.referencedTable, reference.referencedColumn);
  }

  /**
   * Add a ULID foreign key column for a model.
   */
  foreignUlidFor(model: ModelIdentifier, column?: string): ForeignIdColumnDefinition {
    const reference = this.resolveModelReference(model, column);

    return this.foreignUlid(reference.columnName).constrained(reference.referencedTable, reference.referencedColumn);
  }

  /**
   * Add the `<name>_type` and `<name>_id` columns of a polymorphic relation,
   * plus the index covering the pair. The numeric form is Laravel's default.
   */
  morphs(name: string, indexName?: string, after?: string): void {
    this.numericMorphs(name, indexName, after);
  }

  /**
   * Add nullable `<name>_type` and `<name>_id` polymorphic relation columns.
   */
  nullableMorphs(name: string, indexName?: string, after?: string): void {
    this.nullableNumericMorphs(name, indexName, after);
  }

  /**
   * Add a numeric-ID polymorphic pair with its index.
   */
  numericMorphs(name: string, indexName?: string, after?: string): void {
    this.addMorphs(name, indexName, after, (column) => this.unsignedBigInteger(column));
  }

  /**
   * Add a nullable numeric-ID polymorphic pair with its index.
   */
  nullableNumericMorphs(name: string, indexName?: string, after?: string): void {
    this.addMorphs(name, indexName, after, (column) => this.unsignedBigInteger(column), true);
  }

  /**
   * Add a UUID-ID polymorphic pair with its index.
   */
  uuidMorphs(name: string, indexName?: string, after?: string): void {
    this.addMorphs(name, indexName, after, (column) => this.uuid(column));
  }

  /**
   * Add a nullable UUID-ID polymorphic pair with its index.
   */
  nullableUuidMorphs(name: string, indexName?: string, after?: string): void {
    this.addMorphs(name, indexName, after, (column) => this.uuid(column), true);
  }

  /**
   * Add a ULID-ID polymorphic pair with its index.
   */
  ulidMorphs(name: string, indexName?: string, after?: string): void {
    this.addMorphs(name, indexName, after, (column) => this.ulid(column));
  }

  /**
   * Add a nullable ULID-ID polymorphic pair with its index.
   */
  nullableUlidMorphs(name: string, indexName?: string, after?: string): void {
    this.addMorphs(name, indexName, after, (column) => this.ulid(column), true);
  }

  /**
   * Add an index
   */
  index(columns: string | string[], indexName?: string): void {
    this.addIndex(this.toArray(columns), 'index', indexName);
  }

  /**
   * Add a unique index
   */
  unique(columns: string | string[], indexName?: string): void {
    this.addIndex(this.toArray(columns), 'unique', indexName);
  }

  /**
   * Add a full-text index. MySQL and PostgreSQL have a statement for it;
   * SQLite fails with the unsupported error.
   */
  fullText(columns: string | string[], indexName?: string): void {
    this.addIndex(this.toArray(columns), 'fulltext', indexName);
  }

  /**
   * Add a spatial index. MySQL and PostgreSQL (with the right access method)
   * have one; SQLite does not.
   */
  spatialIndex(columns: string | string[], indexName?: string): void {
    this.addIndex(this.toArray(columns), 'spatial', indexName);
  }

  /**
   * Add a primary key
   */
  primary(columns: string | string[]): void {
    this.addIndex(this.toArray(columns), 'primary');
  }

  /**
   * Add an index over a raw SQL expression. The name is required, because
   * there are no columns to derive it from.
   * Laravel: Blueprint::rawIndex()
   */
  rawIndex(expression: string | Expression, indexName: string): void {
    if (!indexName) {
      throw new Error('Cannot create a raw index without naming it: there are no columns to derive a name from.');
    }

    this.addIndex([typeof expression === 'string' ? raw(expression) : expression], 'index', indexName);
  }

  /**
   * Add a vector column
   *
   * pgvector and MariaDB need the dimension count to size the column; leaving it
   * out declares the unbounded vector form where the dialect allows one.
   */
  vector(column: string, dimensions?: number): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, 'vector'));

    if (dimensions !== undefined) {
      col.dimensions = dimensions;
    }

    return col;
  }

  /**
   * Add a vector index
   *
   * The grammar decides the access method: pgvector compiles an HNSW index with
   * its cosine operator class, MariaDB its own `DISTANCE=cosine` variant.
   */
  vectorIndex(column: string | string[], name?: string): void {
    this.addIndex(this.toArray(column), 'vector', name);
  }

  /**
   * Add a foreign key
   */
  foreign(columns: string | string[], indexName?: string): ForeignKeyDefinition {
    const fk = new ForeignKeyDefinition(columns, indexName);
    this.foreignKeys.push(fk);
    return fk;
  }

  /**
   * Indicate that the table needs to be created. Inside a `Schema::create()`
   * callback this is already the case; declaring it in a `Schema::table()`
   * callback turns that blueprint into a table creation.
   */
  create(): void {
    this.isCreate = true;
  }

  /**
   * Create the table for the lifetime of the session only.
   */
  temporary(): void {
    this.isTemporary = true;
  }

  /**
   * Set the table's default character set (MySQL).
   */
  charset(charset: string): void {
    this.tableCharset = charset;
  }

  /**
   * Set the table's default collation (MySQL).
   */
  collation(collation: string): void {
    this.tableCollation = collation;
  }

  /**
   * Set the table's storage engine (MySQL).
   */
  engine(engine: string): void {
    this.tableEngine = engine;
  }

  /**
   * Indicate that the table should be dropped.
   */
  drop(): void {
    this.commands.push({ type: 'dropTable' });
  }

  /**
   * Indicate that the table should be dropped if it exists.
   */
  dropIfExists(): void {
    this.commands.push({ type: 'dropIfExistsTable' });
  }

  /**
   * Rename the table to a given name.
   */
  rename(to: string): void {
    this.commands.push({ type: 'renameTable', to });
  }

  /**
   * Add a column to a table, and place every column added inside the callback
   * after it: the first lands `after` the named column, each next after the
   * column just added, so the block keeps its declaration order.
   * Laravel: Blueprint::after()
   */
  after(column: string, callback: (table: Blueprint) => void): void {
    const previous = this.pendingAfter;

    this.pendingAfter = column;

    try {
      callback(this);
    } finally {
      this.pendingAfter = previous;
    }
  }

  /**
   * Drop a column
   */
  dropColumn(column: string | string[]): void {
    this.commands.push({
      type: 'dropColumn',
      columns: this.toArray(column),
    });
  }

  /**
   * Drop the created_at and updated_at columns, or one timestamp column by name.
   */
  dropTimestamps(column?: string): void {
    this.dropColumn(column ?? ['created_at', 'updated_at']);
  }

  /**
   * Drop the timezone-carrying created_at and updated_at columns.
   */
  dropTimestampsTz(): void {
    this.dropTimestamps();
  }

  /**
   * Drop the soft delete column
   */
  dropSoftDeletes(column: string = 'deleted_at'): void {
    this.dropColumn(column);
  }

  /**
   * Drop the timezone-carrying soft delete column.
   */
  dropSoftDeletesTz(column: string = 'deleted_at'): void {
    this.dropSoftDeletes(column);
  }

  /**
   * Drop the remember_token column.
   */
  dropRememberToken(): void {
    this.dropColumn('remember_token');
  }

  /**
   * Drop the `<name>_type` / `<name>_id` polymorphic pair and the index that
   * covers it.
   * Laravel: Blueprint::dropMorphs()
   */
  dropMorphs(name: string, indexName?: string): void {
    this.dropIndex(indexName ?? [`${name}_type`, `${name}_id`]);
    this.dropColumn([`${name}_type`, `${name}_id`]);
  }

  /**
   * Drop an index
   *
   * Accepts the index name, or the columns it covers, in which case the grammar
   * derives the name the same way `index()` generated it.
   */
  dropIndex(columns: string | string[]): void {
    this.commands.push(this.keyCommand('dropIndex', columns));
  }

  /**
   * Drop a unique index
   */
  dropUnique(columns: string | string[]): void {
    this.commands.push(this.keyCommand('dropUnique', columns));
  }

  /**
   * Drop the primary key
   */
  dropPrimary(): void {
    this.commands.push({ type: 'dropPrimary' });
  }

  /**
   * Drop a full-text index by name, or by the columns it covers.
   */
  dropFullText(columns: string | string[]): void {
    this.commands.push(this.keyCommand('dropFullText', columns));
  }

  /**
   * Drop a spatial index by name, or by the columns it covers.
   */
  dropSpatialIndex(columns: string | string[]): void {
    this.commands.push(this.keyCommand('dropSpatialIndex', columns));
  }

  /**
   * Drop a foreign key
   */
  dropForeign(columns: string | string[]): void {
    this.commands.push(this.keyCommand('dropForeign', columns));
  }

  /**
   * Drop a constrained foreign key column: the constraint first, then the
   * column it was declared on.
   * Laravel: Blueprint::dropConstrainedForeignId()
   */
  dropConstrainedForeignId(column: string): void {
    this.commands.push(this.keyCommand('dropForeign', [column]));
    this.dropColumn(column);
  }

  /**
   * Drop a constrained foreign key column named after a model.
   */
  dropConstrainedForeignIdFor(model: ModelIdentifier, column?: string): void {
    this.dropConstrainedForeignId(this.resolveModelReference(model, column).columnName);
  }

  /**
   * Drop a vector index
   *
   * Accepts the index name, or the columns it covers, in which case the grammar
   * derives the name `vectorIndex()` would have generated.
   */
  dropVectorIndex(columns: string | string[]): void {
    this.commands.push(this.keyCommand('dropVectorIndex', columns));
  }

  /**
   * Rename an index
   */
  renameIndex(from: string | string[], to: string): void {
    this.commands.push(
      Array.isArray(from) ? { type: 'renameIndex', columns: from, to } : { type: 'renameIndex', name: from, to }
    );
  }

  /**
   * Rename a column
   */
  renameColumn(from: string, to: string): void {
    this.commands.push({
      type: 'renameColumn',
      from,
      to,
    });
  }

  /**
   * Redefine existing columns instead of adding them.
   *
   * A definition that was just declared ( `$table->string('name')->change()` )
   * leaves the added-column list here, so the column is modified in place
   * instead of being created a second time.
   */
  change(column: ColumnDefinition | ColumnDefinition[]): void {
    const definitions = this.toArray(column);

    for (const definition of definitions) {
      const index = this.columns.indexOf(definition);

      if (index !== -1) {
        this.columns.splice(index, 1);
      }
    }

    this.commands.push({ type: 'change', definitions });
  }

  /**
   * The columns the blueprint adds, in declaration order. Columns handed to
   * `change()` have already left this list for the commands.
   */
  getColumns(): ColumnDefinition[] {
    return this.columns;
  }

  /**
   * The columns to add, matching Laravel's `getAddedColumns()`. Changed
   * definitions live in the commands rather than this list, so every column
   * here is an added one.
   */
  getAddedColumns(): ColumnDefinition[] {
    return this.columns;
  }

  /**
   * The commands the blueprint carries, in execution order.
   */
  getCommands(): BlueprintCommand[] {
    return this.commands;
  }

  /**
   * The table prefix the blueprint was built with. Index and constraint names
   * follow the repo convention of naming after the un-prefixed table; the
   * prefix is exposed so callers can address the physical table.
   */
  getPrefix(): string {
    return this.prefix;
  }

  /**
   * A deterministic snapshot of everything this blueprint will compile.
   */
  getState(): BlueprintState {
    return {
      table: this.table,
      prefix: this.prefix,
      creating: this.isCreate,
      temporary: this.isTemporary,
      columns: [...this.columns],
      indexes: this.indexes.map((index) => ({ ...index, columns: [...index.columns] })),
      foreignKeys: [...this.foreignKeys],
      commands: this.commands.map((command) => ({
        ...command,
        ...(command.columns ? { columns: [...command.columns] } : {}),
        ...(command.definitions ? { definitions: [...command.definitions] } : {}),
      })),
    };
  }

  /**
   * The statements the blueprint compiles to, in execution order. Running the
   * blueprint is reading this list: `build()` executes exactly what `toSql()`
   * returns, so the two never disagree.
   */
  toSql(grammar: SchemaGrammar): string[] {
    return this.isCreate ? grammar.compileCreate(this) : grammar.compileAlter(this);
  }

  /**
   * Execute the blueprint against a connection.
   */
  async build(grammar: SchemaGrammar, connection: SchemaConnection): Promise<void> {
    for (const statement of this.toSql(grammar)) {
      await connection.query(statement);
    }
  }

  /**
   * A command that targets a named key, or the key a column list would have
   * generated.
   */
  protected keyCommand(
    type: 'dropIndex' | 'dropUnique' | 'dropForeign' | 'dropVectorIndex' | 'dropFullText' | 'dropSpatialIndex',
    columns: string | string[]
  ): BlueprintCommand {
    return Array.isArray(columns) ? { type, columns } : { type, name: columns };
  }

  /**
   * Declare an integer-family column, with the optional counter and unsigned
   * flags Laravel's helpers carry.
   */
  private addIntegerColumn(
    column: string,
    type: 'integer' | 'bigInteger' | 'mediumInteger' | 'smallInteger' | 'tinyInteger',
    autoIncrement: boolean,
    unsigned: boolean
  ): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, type));

    if (unsigned) {
      col.isUnsigned = true;
    }

    if (autoIncrement) {
      col.isAutoIncrement = true;
      col.isPrimary = true;
    }

    return col;
  }

  /**
   * Declare a spatial column. The subtype and SRID only reach the statement
   * text where the grammar understands them.
   */
  private addSpatialColumn(
    column: string,
    type: 'geometry' | 'geography',
    subtype?: string,
    srid: number = 0
  ): ColumnDefinition {
    const col = this.registerColumn(new ColumnDefinition(column, type));
    col.subtype = subtype;
    col.srid = srid;

    return col;
  }

  /**
   * Declare the `<name>_type` string column, the identifier column of the
   * chosen key type, and the index covering the pair.
   */
  private addMorphs(
    name: string,
    indexName: string | undefined,
    after: string | undefined,
    idColumn: (column: string) => ColumnDefinition,
    nullable: boolean = false
  ): void {
    const type = this.string(`${name}_type`);
    const id = idColumn(`${name}_id`);

    if (nullable) {
      type.nullable();
      id.nullable();
    }

    if (after) {
      type.after(after);
      id.after(`${name}_type`);
    }

    this.index([`${name}_type`, `${name}_id`], indexName);
  }

  /**
   * The counter-free foreign key column matching a model's key type: uuid and
   * ulid keyed models get identifier columns, everything else an unsigned big
   * integer.
   */
  private foreignKeyColumnFor(keyType: string | undefined, column: string): ForeignIdColumnDefinition {
    if (keyType === 'uuid') {
      return this.foreignUuid(column);
    }

    if (keyType === 'ulid') {
      return this.foreignUlid(column);
    }

    return this.foreignId(column);
  }

  /**
   * The table, key column, foreign key column name and key type a model
   * identifier resolves to, falling back to the naming conventions when the
   * model cannot be instantiated or says nothing.
   */
  protected resolveModelReference(
    model: ModelIdentifier,
    column?: string
  ): { columnName: string; referencedTable: string; referencedColumn: string; keyType?: string } {
    const instance = this.instantiateModel(model);
    const modelName = this.modelName(model);

    return {
      columnName: column ?? instance?.getForeignKey?.() ?? `${snakeCase(modelName)}_id`,
      referencedTable: instance?.getTable?.() ?? pluralize(snakeCase(modelName)),
      referencedColumn: instance?.getKeyName?.() ?? 'id',
      keyType: instance?.getKeyType?.(),
    };
  }

  /**
   * The class name behind a model identifier: the constructor name, or the
   * string itself when a plain name was given.
   */
  protected modelName(model: ModelIdentifier): string {
    if (typeof model === 'string') {
      return model;
    }

    if (typeof model === 'function') {
      return model.name;
    }

    return model.constructor.name;
  }

  /**
   * Instantiate a model so its table and key names can be read. A model whose
   * constructor needs arguments is skipped rather than half-built, and the
   * naming conventions are used instead.
   */
  protected instantiateModel(model: ModelIdentifier): any {
    if (typeof model !== 'function') {
      return typeof model === 'object' && model !== null ? model : undefined;
    }

    try {
      return new (model as new (...args: any[]) => any)();
    } catch {
      return undefined;
    }
  }

  /**
   * Read a single item or a list of them as a list.
   */
  protected toArray<T>(value: T | T[]): T[] {
    return Array.isArray(value) ? (value as T[]) : [value as T];
  }
}
