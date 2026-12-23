/**
 * MySQL Schema Grammar
 *
 * Compiles schema statements for MySQL and MariaDB (the `mysql` / `mysql2`
 * drivers).
 *
 * MySQL is the dialect that speaks the most of the column language: fixed and
 * variable text widths, `YEAR`, sets, invisible and generated columns,
 * per-column character sets, comments and column placement. Its modifier
 * order - options right after the type, `AS (...)` generation before the
 * nullability, `AFTER`/`FIRST` dead last - is what the grammar pins.
 */

import { quoteMySqlLiteral } from '@/Database/Query/Grammars';
import type { Blueprint, IndexDefinition } from '../Blueprint';
import type { ColumnDefinition } from '../ColumnDefinition';
import { SchemaGrammar } from './SchemaGrammar';

export class MySqlSchemaGrammar extends SchemaGrammar {
  /**
   * MySQL quotes identifiers with backticks.
   */
  protected readonly wrapGlyph = '`';

  /**
   * MySQL strings honour backslash escapes as well as doubled quotes, so the
   * query grammar's MySQL literal rules are reused here rather than restated.
   */
  protected quoteLiteral(value: string): string {
    return quoteMySqlLiteral(value);
  }

  /**
   * MySQL booleans are tinyint values, like in the query grammar.
   */
  protected parameterizeBoolean(value: boolean): string {
    return value ? '1' : '0';
  }

  /**
   * MySQL commits implicitly around every DDL statement, so wrapping a
   * migration in a transaction would be theatre rather than protection.
   */
  supportsSchemaTransactions(): boolean {
    return false;
  }

  /**
   * The MySQL modifier order: charset and collation belong to the type, the
   * generated expression comes before nullability, and placement (`AFTER` /
   * `FIRST`) is the final thing written.
   */
  protected columnModifiers(): string[] {
    return [
      'Charset',
      'Collate',
      'VirtualAs',
      'StoredAs',
      'Nullable',
      'Default',
      'Invisible',
      'Increment',
      'Comment',
      'Position',
    ];
  }

  /**
   * MySQL types, including the unsigned integers Laravel's `foreignId()` and
   * `morphs()` rely on and the `ENUM(...)` list spelled with quoted values.
   */
  protected typeFor(column: ColumnDefinition): string {
    switch (column.type) {
      case 'bigIncrements':
        return 'BIGINT UNSIGNED';
      case 'increments':
        return 'INT UNSIGNED';
      case 'bigInteger':
        return column.isUnsigned ? 'BIGINT UNSIGNED' : 'BIGINT';
      case 'integer':
        return column.isUnsigned ? 'INT UNSIGNED' : 'INT';
      case 'mediumInteger':
        return column.isUnsigned ? 'MEDIUMINT UNSIGNED' : 'MEDIUMINT';
      case 'smallInteger':
        return column.isUnsigned ? 'SMALLINT UNSIGNED' : 'SMALLINT';
      case 'tinyInteger':
        return column.isUnsigned ? 'TINYINT UNSIGNED' : 'TINYINT';
      case 'char':
        return this.charType(column);
      case 'string':
        return this.varcharType(column);
      case 'uuid':
        return 'CHAR(36)';
      case 'ulid':
        return 'CHAR(26)';
      case 'ipAddress':
        return 'VARCHAR(45)';
      case 'macAddress':
        return 'VARCHAR(17)';
      case 'tinyText':
        return 'TINYTEXT';
      case 'text':
        return 'TEXT';
      case 'mediumText':
        return 'MEDIUMTEXT';
      case 'longText':
        return 'LONGTEXT';
      case 'decimal':
        return this.decimalType(column, 'DECIMAL');
      case 'float':
        return this.precisionPair(column, 'FLOAT');
      case 'double':
        return this.precisionPair(column, 'DOUBLE');
      case 'boolean':
        return 'TINYINT(1)';
      case 'date':
        return 'DATE';
      case 'datetime':
      case 'dateTimeTz':
        return this.temporalType(column, 'DATETIME');
      case 'time':
      case 'timeTz':
        return this.temporalType(column, 'TIME');
      case 'timestamp':
      case 'timestampTz':
        return this.temporalType(column, 'TIMESTAMP');
      case 'year':
        return 'YEAR';
      case 'json':
      case 'jsonb':
        return 'JSON';
      case 'binary':
        return 'BLOB';
      case 'vector':
        return this.vectorType(column);
      case 'enum':
        return `ENUM(${this.quotedValueList(column)})`;
      case 'set':
        return `SET(${this.quotedValueList(column)})`;
      case 'geometry':
      case 'geography':
        return this.spatialType(column);
      case 'computed':
        throw new Error('This database driver requires a type, see the virtualAs / storedAs modifiers.');
      default:
        return this.unsupported(`the column type [${column.type}]`);
    }
  }

  /**
   * MySQL declares the counter on the column itself.
   */
  protected compileAutoIncrement(column: ColumnDefinition): string {
    return column.isAutoIncrement ? ' AUTO_INCREMENT' : '';
  }

  /**
   * `AFTER` and `FIRST` only mean something to MySQL among the supported
   * dialects.
   */
  protected compileColumnPosition(column: ColumnDefinition): string {
    if (column.isFirst) {
      return ' FIRST';
    }

    return column.afterColumn ? ` AFTER ${this.wrap(column.afterColumn)}` : '';
  }

  /**
   * The column character set, validated so it cannot carry SQL.
   */
  protected modifyCharset(column: ColumnDefinition): string {
    return column.charsetValue ? ` CHARACTER SET ${this.optionName(column.charsetValue, 'character set')}` : '';
  }

  /**
   * The column collation.
   */
  protected modifyCollate(column: ColumnDefinition): string {
    return column.collationValue ? ` COLLATE ${this.wrap(column.collationValue)}` : '';
  }

  /**
   * A virtual generated column: `AS (expr)` with the expression evaluated on
   * read.
   */
  protected modifyVirtualAs(column: ColumnDefinition): string {
    return column.virtualExpr ? ` AS (${column.virtualExpr})` : '';
  }

  /**
   * A stored generated column.
   */
  protected modifyStoredAs(column: ColumnDefinition): string {
    return column.storedExpr ? ` AS (${column.storedExpr}) STORED` : '';
  }

  /**
   * An invisible column stays out of `SELECT *`.
   */
  protected modifyInvisible(column: ColumnDefinition): string {
    return column.isInvisible ? ' INVISIBLE' : '';
  }

  /**
   * The column comment, stored in the table definition itself.
   */
  protected modifyComment(column: ColumnDefinition): string {
    return column.commentText ? ` COMMENT ${this.quoteLiteral(column.commentText)}` : '';
  }

  /**
   * MySQL indexes live on the table, so they are dropped through
   * `ALTER TABLE ... DROP INDEX`.
   */
  protected compileDropIndex(blueprint: Blueprint, name: string): string[] {
    if (!name) {
      throw new Error('Cannot drop an index without naming it.');
    }

    return [`ALTER TABLE ${this.wrapTable(blueprint.table)} DROP INDEX ${this.wrap(name)}`];
  }

  /**
   * A full-text index is a table-level key in MySQL.
   */
  compileFullTextIndex(blueprint: Blueprint, index: IndexDefinition): string {
    const name = index.name || this.createIndexName(blueprint.table, this.namedColumns(index), 'fulltext');

    return `ALTER TABLE ${this.wrapTable(blueprint.table)} ADD FULLTEXT ${this.wrap(name)} (${this.columnize(index.columns)})`;
  }

  /**
   * ...and so is a spatial one.
   */
  compileSpatialIndex(blueprint: Blueprint, index: IndexDefinition): string {
    const name = index.name || this.createIndexName(blueprint.table, this.namedColumns(index), 'spatial');

    return `ALTER TABLE ${this.wrapTable(blueprint.table)} ADD SPATIAL INDEX ${this.wrap(name)} (${this.columnize(index.columns)})`;
  }

  /**
   * Dropping either kind of key addresses it by name through the table.
   */
  protected compileDropFullText(blueprint: Blueprint, name: string): string[] {
    return this.compileDropIndex(blueprint, name);
  }

  /**
   * ...same statement shape as any other index.
   */
  protected compileDropSpatialIndex(blueprint: Blueprint, name: string): string[] {
    return this.compileDropIndex(blueprint, name);
  }

  /**
   * The primary key has no name to reference in MySQL.
   */
  protected compileDropPrimary(blueprint: Blueprint): string[] {
    return [`ALTER TABLE ${this.wrapTable(blueprint.table)} DROP PRIMARY KEY`];
  }

  /**
   * MySQL spells a dropped constraint as a dropped foreign key.
   */
  protected compileDropForeign(blueprint: Blueprint, name: string): string[] {
    if (!name) {
      throw new Error('Cannot drop a foreign key without naming it.');
    }

    return [`ALTER TABLE ${this.wrapTable(blueprint.table)} DROP FOREIGN KEY ${this.wrap(name)}`];
  }

  /**
   * Renaming an index is a table operation in MySQL.
   */
  protected compileRenameIndex(blueprint: Blueprint, from: string, to: string): string[] {
    return [`ALTER TABLE ${this.wrapTable(blueprint.table)} RENAME INDEX ${this.wrap(from)} TO ${this.wrap(to)}`];
  }

  /**
   * MySQL redefines a column in place with `MODIFY`, carrying the whole new
   * definition - type, modifiers and placement - through it.
   */
  protected compileChange(blueprint: Blueprint, column: ColumnDefinition): string[] {
    const definition = this.compileColumnDefinition(column, false);

    return [`ALTER TABLE ${this.wrapTable(blueprint.table)} MODIFY ${definition}`];
  }

  /**
   * `SET FOREIGN_KEY_CHECKS` is a session variable, and mysql2 checks a pooled
   * connection out per statement, so the toggle has to stay on one connection to
   * mean anything.
   */
  requiresPinnedSessionForConstraintToggle(): boolean {
    return true;
  }

  /**
   * The session-wide switch MySQL uses when constraints are turned off.
   */
  compileDisableForeignKeyConstraints(): string {
    return 'SET FOREIGN_KEY_CHECKS=0';
  }

  /**
   * ...and back on again.
   */
  compileEnableForeignKeyConstraints(): string {
    return 'SET FOREIGN_KEY_CHECKS=1';
  }

  /**
   * MySQL reads its catalog from `information_schema` for the current database.
   */
  compileHasTable(tableName: string): string {
    return (
      'SELECT `TABLE_NAME` AS `name` FROM `information_schema`.`TABLES` ' +
      'WHERE `TABLE_SCHEMA` = DATABASE() ' +
      `AND \`TABLE_NAME\` = ${this.quoteLiteral(tableName)}`
    );
  }

  /**
   * The column list is filtered to the current database as well, so a column of
   * the same name in another schema cannot answer for this one.
   */
  compileColumnListing(tableName: string): string {
    return (
      'SELECT `COLUMN_NAME` AS `name` FROM `information_schema`.`COLUMNS` ' +
      'WHERE `TABLE_SCHEMA` = DATABASE() ' +
      `AND \`TABLE_NAME\` = ${this.quoteLiteral(tableName)}`
    );
  }

  /**
   * MySQL is the dialect that honours the table-level character set, collation
   * and engine the blueprint can carry.
   */
  protected compileCreateTable(blueprint: Blueprint): string {
    let sql = super.compileCreateTable(blueprint);

    if (blueprint.tableCharset) {
      sql += ` DEFAULT CHARACTER SET ${this.optionName(blueprint.tableCharset, 'character set')}`;
    }

    if (blueprint.tableCollation) {
      sql += ` COLLATE ${this.optionName(blueprint.tableCollation, 'collation')}`;
    }

    if (blueprint.tableEngine) {
      sql += ` ENGINE = ${this.optionName(blueprint.tableEngine, 'storage engine')}`;
    }

    return sql;
  }

  /**
   * The geometry spelling: MySQL names the subtype directly, and an SRID
   * follows it. MariaDB spells that clause differently, which the subclass
   * says through `sridClause()`.
   */
  protected spatialType(column: ColumnDefinition): string {
    const subtype = (column.subtype ?? '').toLowerCase();
    const allowed = [
      'point',
      'linestring',
      'polygon',
      'geometrycollection',
      'multipoint',
      'multilinestring',
      'multipolygon',
    ];
    const name = allowed.includes(subtype) ? subtype.toUpperCase() : column.type.toUpperCase();

    return name + this.sridClause(column);
  }

  /**
   * MySQL 8 attaches the spatial reference system with `SRID`.
   */
  protected sridClause(column: ColumnDefinition): string {
    return column.srid ? ` SRID ${this.integer(column.srid, 'srid')}` : '';
  }

  /**
   * The `DECIMAL(p, s)` spelling, defaulting to Laravel's `8, 2`.
   */
  private decimalType(column: ColumnDefinition, keyword: string): string {
    if (column.precision === undefined || column.scale === undefined) {
      return `${keyword}(8, 2)`;
    }

    return `${keyword}(${this.integer(column.precision, 'precision')}, ${this.integer(column.scale, 'scale')})`;
  }

  /**
   * `FLOAT`/`DOUBLE` take an optional precision pair.
   */
  private precisionPair(column: ColumnDefinition, keyword: string): string {
    if (column.precision === undefined || column.scale === undefined) {
      return keyword;
    }

    return `${keyword}(${this.integer(column.precision, 'precision')}, ${this.integer(column.scale, 'scale')})`;
  }
}
