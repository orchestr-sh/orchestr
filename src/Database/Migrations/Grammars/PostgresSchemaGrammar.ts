/**
 * PostgreSQL Schema Grammar
 *
 * Compiles schema statements for PostgreSQL (the `postgres` / `postgresjs`
 * drivers).
 *
 * PostgreSQL keeps identity, time-zone and generated-column syntax in the
 * column definition, stores comments as their own `COMMENT ON COLUMN`
 * statements, and expresses full-text search as a GIN index over
 * `to_tsvector` and spatial indexing through GiST.
 */

import type { Blueprint, IndexDefinition } from '../Blueprint';
import type { ColumnDefinition } from '../ColumnDefinition';
import { SchemaGrammar } from './SchemaGrammar';

export class PostgresSchemaGrammar extends SchemaGrammar {
  /**
   * PostgreSQL quotes identifiers with double quotes.
   */
  protected readonly wrapGlyph = '"';

  /**
   * PostgreSQL is the dialect that keeps DDL in transactions, which is why
   * migrations run inside one here.
   */
  supportsSchemaTransactions(): boolean {
    return true;
  }

  /**
   * The PostgreSQL modifier order: collation right after the type, then
   * nullability and default, the generated/identity clauses, and the counter.
   */
  protected columnModifiers(): string[] {
    return ['Collate', 'Nullable', 'Default', 'VirtualAs', 'StoredAs', 'GeneratedAs', 'Increment'];
  }

  /**
   * PostgreSQL native types. `SERIAL`/`BIGSERIAL`/`SMALLSERIAL` carry the
   * auto-incrementing behaviour, so no separate clause is compiled for it.
   */
  protected typeFor(column: ColumnDefinition): string {
    switch (column.type) {
      case 'bigIncrements':
        return 'BIGSERIAL';
      case 'increments':
        return 'SERIAL';
      case 'bigInteger':
        return column.isAutoIncrement && !column.generatedIdentity ? 'BIGSERIAL' : 'BIGINT';
      case 'integer':
      case 'mediumInteger':
        return column.isAutoIncrement && !column.generatedIdentity ? 'SERIAL' : 'INTEGER';
      case 'smallInteger':
      case 'tinyInteger':
        return column.isAutoIncrement && !column.generatedIdentity ? 'SMALLSERIAL' : 'SMALLINT';
      case 'year':
        return column.isAutoIncrement && !column.generatedIdentity ? 'SERIAL' : 'INTEGER';
      case 'char':
        return this.charType(column);
      case 'string':
      case 'ulid':
        return this.varcharType(column);
      case 'uuid':
        return 'UUID';
      case 'ipAddress':
        return 'INET';
      case 'macAddress':
        return 'MACADDR';
      case 'tinyText':
        return 'VARCHAR(255)';
      case 'text':
      case 'mediumText':
      case 'longText':
        return 'TEXT';
      case 'decimal':
        return this.decimalType(column, 'DECIMAL');
      case 'float':
        return 'REAL';
      case 'double':
        return 'DOUBLE PRECISION';
      case 'boolean':
        return 'BOOLEAN';
      case 'date':
        return 'DATE';
      case 'datetime':
      case 'dateTimeTz':
      case 'timestamp':
      case 'timestampTz':
        return this.temporalType(
          column,
          'TIMESTAMP',
          column.type === 'dateTimeTz' || column.type === 'timestampTz' ? 'WITH TIME ZONE' : 'WITHOUT TIME ZONE'
        );
      case 'time':
      case 'timeTz':
        return this.temporalType(column, 'TIME', column.type === 'timeTz' ? 'WITH TIME ZONE' : 'WITHOUT TIME ZONE');
      case 'json':
        return 'JSON';
      case 'jsonb':
        return 'JSONB';
      case 'binary':
        return 'BYTEA';
      case 'vector':
        return this.vectorType(column);
      case 'geometry':
      case 'geography':
        return this.spatialType(column);
      case 'enum':
        // A real PostgreSQL enum is a type of its own and has to be created
        // separately, so a plain varchar keeps migrations single-statement.
        return 'VARCHAR(255)';
      case 'computed':
        throw new Error('This database driver does not support the computed type.');
      default:
        // `set` lands here: only MySQL has the type to store it in.
        return this.unsupported(`the column type [${column.type}]`);
    }
  }

  /**
   * Boolean defaults use PostgreSQL's own literals rather than the `1`/`0`
   * spelling the SQLite grammar borrows from the query layer.
   */
  protected parameterizeBoolean(value: boolean): string {
    return value ? 'TRUE' : 'FALSE';
  }

  /**
   * The comparison order the column stores its text with.
   */
  protected modifyCollate(column: ColumnDefinition): string {
    return column.collationValue ? ` COLLATE ${this.wrap(column.collationValue)}` : '';
  }

  /**
   * A virtual generated column: PostgreSQL spells the clause out and marks
   * the storage kind.
   */
  protected modifyVirtualAs(column: ColumnDefinition): string {
    return column.virtualExpr ? ` GENERATED ALWAYS AS (${column.virtualExpr}) VIRTUAL` : '';
  }

  /**
   * A stored generated column.
   */
  protected modifyStoredAs(column: ColumnDefinition): string {
    return column.storedExpr ? ` GENERATED ALWAYS AS (${column.storedExpr}) STORED` : '';
  }

  /**
   * An identity column: `BY DEFAULT` accepts explicit values unless
   * `always()` said otherwise, and a string carries the sequence options
   * verbatim.
   */
  protected modifyGeneratedAs(column: ColumnDefinition): string {
    const options = column.generatedIdentity;

    if (options === undefined || options === false) {
      return '';
    }

    const when = column.isAlways ? 'ALWAYS' : 'BY DEFAULT';
    const sequence = typeof options === 'string' && options !== '' ? ` (${options})` : '';

    return ` GENERATED ${when} AS IDENTITY${sequence}`;
  }

  /**
   * PostgreSQL keeps column comments out of the table definition: every
   * column that carries one gets its own statement after the table, the
   * indexes and the constraints are in place.
   */
  protected compileColumnComments(blueprint: Blueprint): string[] {
    return this.commentedColumns(blueprint)
      .filter((column) => column.commentText !== undefined)
      .map(
        (column) =>
          `COMMENT ON COLUMN ${this.wrapTable(blueprint.table)}.${this.wrap(column.name)} IS ` +
          this.quoteLiteral(column.commentText as string)
      );
  }

  /**
   * The primary key constraint follows PostgreSQL's default naming, which is
   * what a table created by this framework carries.
   */
  protected compileDropPrimary(blueprint: Blueprint): string[] {
    return [`ALTER TABLE ${this.wrapTable(blueprint.table)} DROP CONSTRAINT ${this.wrap(`${blueprint.table}_pkey`)}`];
  }

  /**
   * Full-text search on PostgreSQL is a GIN index over the concatenated
   * `to_tsvector` of the columns, in the default configuration's language.
   */
  compileFullTextIndex(blueprint: Blueprint, index: IndexDefinition): string {
    const name = index.name || this.createIndexName(blueprint.table, this.namedColumns(index), 'fulltext');
    const vectors = index.columns.map((column) => `TO_TSVECTOR('english', ${this.wrap(column)})`).join(' || ');

    return `CREATE INDEX ${this.wrap(name)} ON ${this.wrapTable(blueprint.table)} USING GIN ((${vectors}))`;
  }

  /**
   * Spatial indexing runs through the GiST access method.
   */
  compileSpatialIndex(blueprint: Blueprint, index: IndexDefinition): string {
    const name = index.name || this.createIndexName(blueprint.table, this.namedColumns(index), 'spatial');

    return `CREATE INDEX ${this.wrap(name)} ON ${this.wrapTable(blueprint.table)} USING GIST (${this.columnize(index.columns)})`;
  }

  /**
   * pgvector's ANN access method: an HNSW index over the cosine distance
   * operator class, which is the operator `<=>` query expressions compile to.
   */
  compileVectorIndex(blueprint: Blueprint, index: IndexDefinition): string {
    const name = index.name || this.createIndexName(blueprint.table, this.namedColumns(index), 'vector');
    const columns = index.columns.map((column) => `${this.wrap(column)} vector_cosine_ops`).join(', ');

    return `CREATE INDEX ${this.wrap(name)} ON ${this.wrapTable(blueprint.table)} USING HNSW (${columns})`;
  }

  /**
   * Dropping a full-text or spatial key takes the index itself.
   */
  protected compileDropFullText(blueprint: Blueprint, name: string): string[] {
    return this.compileDropIndex(blueprint, name);
  }

  /**
   * ...same for spatial.
   */
  protected compileDropSpatialIndex(blueprint: Blueprint, name: string): string[] {
    return this.compileDropIndex(blueprint, name);
  }

  /**
   * pgvector is a real extension, so this is where the vector type and the
   * `<=>` operator come from. An existing install is left alone, making the
   * call safe to run in every migration.
   */
  compileCreateExtension(name: string, schema?: string): string {
    return `CREATE EXTENSION IF NOT EXISTS ${this.wrap(name)}${schema ? ` SCHEMA ${this.wrap(schema)}` : ''}`;
  }

  /**
   * Renaming an index keeps its definition and its name in the catalog.
   */
  protected compileRenameIndex(blueprint: Blueprint, from: string, to: string): string[] {
    return [`ALTER INDEX ${this.wrap(from)} RENAME TO ${this.wrap(to)}`];
  }

  /**
   * PostgreSQL can redefine a column in place, one statement per attribute.
   */
  protected compileChange(blueprint: Blueprint, column: ColumnDefinition): string[] {
    if (column.isAutoIncrement) {
      throw new Error(
        `Cannot make [${blueprint.table}.${column.name}] auto-incrementing: attaching a sequence to an existing column is not supported.`
      );
    }

    const table = this.wrapTable(blueprint.table);
    const name = this.wrap(column.name);

    const statements = [
      `ALTER TABLE ${table} ALTER COLUMN ${name} TYPE ${this.columnType(column)}${this.modifyCollate(column)}`,
    ];

    if (column.isNullable) {
      statements.push(`ALTER TABLE ${table} ALTER COLUMN ${name} DROP NOT NULL`);
    } else {
      statements.push(`ALTER TABLE ${table} ALTER COLUMN ${name} SET NOT NULL`);
    }

    if (column.defaultValue !== undefined) {
      statements.push(`ALTER TABLE ${table} ALTER COLUMN ${name} SET DEFAULT ${this.compileDefaultValue(column)}`);
    }

    if (column.isPrimary) {
      statements.push(
        `ALTER TABLE ${table} ADD CONSTRAINT ${this.wrap(`${blueprint.table}_pkey`)} PRIMARY KEY (${name})`
      );
    }

    return statements;
  }

  /**
   * PostgreSQL has no session switch for foreign keys: constraints are enforced
   * by deferrability, not by a toggle, so nothing is compiled and the
   * statements simply run.
   */
  compileDisableForeignKeyConstraints(): string {
    return '';
  }

  /**
   * ...and nothing to turn back on.
   */
  compileEnableForeignKeyConstraints(): string {
    return '';
  }

  /**
   * PostgreSQL has no constraint switch, so a drop takes the dependent tables
   * with it instead of relying on one. `dropAllTables` can therefore run in any
   * order.
   */
  compileDropTable(tableName: string): string {
    return `DROP TABLE ${this.wrapTable(tableName)} CASCADE`;
  }

  /**
   * ...and the guarded form cascades too.
   */
  compileDropTableIfExists(tableName: string): string {
    return `DROP TABLE IF EXISTS ${this.wrapTable(tableName)} CASCADE`;
  }

  /**
   * `pg_tables` covers the tables in the current search path.
   */
  compileHasTable(tableName: string): string {
    return (
      'SELECT "tablename" AS "name" FROM "pg_tables" ' +
      `WHERE "schemaname" NOT IN ('pg_catalog', 'information_schema') AND "tablename" = ${this.quoteLiteral(tableName)}`
    );
  }

  /**
   * The column list comes from the information schema for the current schema.
   */
  compileColumnListing(tableName: string): string {
    return (
      'SELECT "column_name" AS "name" FROM "information_schema"."columns" ' +
      `WHERE "table_schema" = current_schema() AND "table_name" = ${this.quoteLiteral(tableName)}`
    );
  }

  /**
   * PostGIS names the geometry/geography type and, when given, the subtype and
   * the spatial reference system inside the type.
   */
  private spatialType(column: ColumnDefinition): string {
    const keyword = column.type.toUpperCase();

    if (!column.subtype) {
      return keyword;
    }

    const subtype = this.optionName(column.subtype, 'geometry subtype').toLowerCase();

    return column.srid ? `${keyword}(${subtype},${this.integer(column.srid, 'srid')})` : `${keyword}(${subtype})`;
  }

  /**
   * The `DECIMAL(p, s)` spelling, validated so a precision cannot be text.
   */
  private decimalType(column: ColumnDefinition, keyword: string): string {
    if (column.precision === undefined || column.scale === undefined) {
      return `${keyword}(8, 2)`;
    }

    return `${keyword}(${this.integer(column.precision, 'precision')}, ${this.integer(column.scale, 'scale')})`;
  }
}
