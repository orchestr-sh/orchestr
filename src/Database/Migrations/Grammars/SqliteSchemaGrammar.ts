/**
 * SQLite Schema Grammar
 *
 * Compiles schema statements for SQLite (the `sqlite` / `better-sqlite3`
 * drivers).
 *
 * SQLite shapes the schema rules the other dialects do not share: an
 * auto-incrementing key only exists as `INTEGER PRIMARY KEY AUTOINCREMENT`
 * declared on the column, a foreign key can only be written as part of the
 * `CREATE TABLE` statement, and an `ALTER TABLE` statement carries exactly one
 * action. Types the storage classes cannot keep (vectors, MySQL sets) fail
 * instead of quietly losing their meaning; the ones it can represent as text
 * (geometry, generated columns) compile to SQLite's own spellings.
 */

import type { Blueprint } from '../Blueprint';
import type { ColumnDefinition } from '../ColumnDefinition';
import { SchemaGrammar } from './SchemaGrammar';

export class SqliteSchemaGrammar extends SchemaGrammar {
  /**
   * SQLite quotes identifiers with double quotes.
   */
  protected readonly wrapGlyph = '"';

  /**
   * SQLite rolls DDL back with the rest of the transaction.
   */
  supportsSchemaTransactions(): boolean {
    return true;
  }

  /**
   * An auto-incrementing key has to be declared inside the column definition
   * for `AUTOINCREMENT` to apply.
   */
  protected inlinesPrimaryKey(): boolean {
    return true;
  }

  /**
   * Foreign keys can only be written while the table is created.
   */
  protected inlinesForeignKeys(): boolean {
    return true;
  }

  /**
   * The modifiers SQLite speaks, in the order they follow the column type:
   * placement and comments mean nothing here, collations and generated
   * expressions do.
   */
  protected columnModifiers(): string[] {
    return ['Nullable', 'Default', 'Collate', 'VirtualAs', 'StoredAs', 'Increment'];
  }

  /**
   * SQLite types: everything numeric collapses onto INTEGER and text onto the
   * VARCHAR/TEXT family, because storage classes are affinities, not limits.
   */
  protected typeFor(column: ColumnDefinition): string {
    switch (column.type) {
      case 'bigIncrements':
      case 'increments':
      case 'bigInteger':
      case 'integer':
      case 'mediumInteger':
      case 'smallInteger':
      case 'tinyInteger':
      case 'boolean':
      case 'year':
        return 'INTEGER';
      case 'char':
      case 'string':
      case 'uuid':
      case 'ulid':
        return this.varcharType(column);
      case 'ipAddress':
        return 'VARCHAR(45)';
      case 'macAddress':
        return 'VARCHAR(17)';
      case 'text':
      case 'tinyText':
      case 'mediumText':
      case 'longText':
      case 'json':
      case 'jsonb':
      case 'enum':
        return 'TEXT';
      case 'decimal':
      case 'float':
      case 'double':
        return 'REAL';
      case 'date':
        return 'DATE';
      case 'datetime':
      case 'dateTimeTz':
      case 'timestamp':
      case 'timestampTz':
        return 'DATETIME';
      case 'time':
      case 'timeTz':
        return 'TIME';
      case 'binary':
        return 'BLOB';
      case 'geometry':
      case 'geography':
        return 'GEOMETRY';
      case 'computed':
        throw new Error('This database driver requires a type, see the virtualAs / storedAs modifiers.');
      default:
        // `vector` and `set` land here on purpose: SQLite has no vector type to
        // represent and no MySQL set, so the schema fails with the
        // driver-unsupported error instead of quietly storing an untyped column.
        return this.unsupported(`the column type [${column.type}]`);
    }
  }

  /**
   * `AUTOINCREMENT` is only legal as part of an inline primary key.
   */
  protected compileAutoIncrement(column: ColumnDefinition): string {
    return column.isAutoIncrement ? ' PRIMARY KEY AUTOINCREMENT' : '';
  }

  /**
   * A column comparison order SQLite keeps in the definition, after the
   * default.
   */
  protected modifyCollate(column: ColumnDefinition): string {
    return column.collationValue ? ` COLLATE ${this.wrap(column.collationValue)}` : '';
  }

  /**
   * A virtual generated column: the expression runs on read.
   */
  protected modifyVirtualAs(column: ColumnDefinition): string {
    return column.virtualExpr ? ` AS (${column.virtualExpr})` : '';
  }

  /**
   * A stored generated column: the expression runs on write and persists.
   */
  protected modifyStoredAs(column: ColumnDefinition): string {
    return column.storedExpr ? ` AS (${column.storedExpr}) STORED` : '';
  }

  /**
   * SQLite stores booleans as integers, like the query grammar renders them.
   */
  protected parameterizeBoolean(value: boolean): string {
    return value ? '1' : '0';
  }

  /**
   * SQLite performs one action per `ALTER TABLE`, so each column is dropped in
   * its own statement.
   */
  protected compileDropColumns(blueprint: Blueprint, columns: string[]): string[] {
    if (columns.length === 0) {
      throw new Error('Cannot drop columns without naming at least one column.');
    }

    return columns.map((column) => `ALTER TABLE ${this.wrapTable(blueprint.table)} DROP COLUMN ${this.wrap(column)}`);
  }

  /**
   * A foreign key constraint cannot be dropped: SQLite has no statement for it.
   */
  protected compileDropForeign(blueprint: Blueprint, name: string): string[] {
    return this.unsupported('dropping foreign key constraints');
  }

  /**
   * A primary key cannot be dropped without rebuilding the table.
   */
  protected compileDropPrimary(blueprint: Blueprint): string[] {
    return this.unsupported('dropping primary keys');
  }

  /**
   * Changing a column would mean rebuilding the table.
   */
  protected compileChange(blueprint: Blueprint, column: ColumnDefinition): string[] {
    return this.unsupported('modifying table columns');
  }

  /**
   * SQLite can switch constraint checking off for the connection.
   */
  compileDisableForeignKeyConstraints(): string {
    return 'PRAGMA foreign_keys = OFF';
  }

  /**
   * ...and back on again.
   */
  compileEnableForeignKeyConstraints(): string {
    return 'PRAGMA foreign_keys = ON';
  }

  /**
   * SQLite keeps its catalog in `sqlite_master`.
   */
  compileHasTable(tableName: string): string {
    return `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = ${this.quoteLiteral(tableName)}`;
  }

  /**
   * The pragma lists every column of the table, each with its `name`; the
   * builder filters the rows, so asking about a missing column answers false.
   */
  compileColumnListing(tableName: string): string {
    return `PRAGMA table_info(${this.wrapTable(tableName)})`;
  }
}
