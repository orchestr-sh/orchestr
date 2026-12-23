/**
 * ColumnDefinition
 *
 * Represents a column definition in a migration
 */

import { ColumnDefinition as IColumnDefinition } from '@/Database/Contracts/Schema';
import type { Blueprint } from './Blueprint';

export class ColumnDefinition implements IColumnDefinition {
  public name: string;
  public type: string;
  public length?: number;
  public precision?: number;
  public scale?: number;
  public isNullable: boolean = false;
  public defaultValue?: any;
  public isUnsigned: boolean = false;
  public isUnique: boolean = false;
  public isPrimary: boolean = false;
  public isAutoIncrement: boolean = false;
  public indexName?: string;
  public commentText?: string;
  public afterColumn?: string;
  public isFirst: boolean = false;
  public enumValues?: string[];

  /**
   * The component count of a `vector` column, when the declaration sized one.
   */
  public dimensions?: number;

  /**
   * Character set and collation the column stores its values with. MySQL
   * spells both into the column definition; SQLite and PostgreSQL only speak
   * the collation.
   */
  public charsetValue?: string;
  public collationValue?: string;

  /**
   * The expressions of the generated (virtual / stored) column forms.
   */
  public virtualExpr?: string;
  public storedExpr?: string;

  /**
   * PostgreSQL identity options: `true` asks for a plain identity, a string
   * carries the sequence options verbatim, and `always` makes the identity the
   * only source of values.
   */
  public generatedIdentity?: string | boolean;
  public isAlways?: boolean;

  /**
   * MySQL hides an invisible column from `SELECT *`.
   */
  public isInvisible?: boolean;

  /**
   * The raw SQL a `rawColumn()` declaration carries, and the expression a
   * `computed()` one was given.
   */
  public definition?: string;
  public expression?: string;

  /**
   * The geometry subtype (`point`, `polygon`, ...) and the spatial reference
   * system identifier of a spatial column.
   */
  public subtype?: string;
  public srid?: number;

  /**
   * The blueprint the column was declared on. Columns created directly with
   * `new ColumnDefinition(...)` have none, which only means there is no table
   * to attach an index or a modification to.
   */
  protected owningBlueprint?: Blueprint;

  constructor(name: string, type: string) {
    this.name = name;
    this.type = type;
  }

  /**
   * Tell the column which blueprint owns it, so modifiers that describe table
   * level objects (indexes, changes) can register themselves there.
   */
  setBlueprint(blueprint: Blueprint): this {
    this.owningBlueprint = blueprint;

    return this;
  }

  /**
   * The blueprint the column belongs to, when there is one.
   */
  getBlueprint(): Blueprint | undefined {
    return this.owningBlueprint;
  }

  /**
   * Allow NULL values
   */
  nullable(): this {
    this.isNullable = true;
    return this;
  }

  /**
   * Set a default value
   */
  default(value: any): this {
    this.defaultValue = value;
    return this;
  }

  /**
   * Mark as unsigned (for numeric types)
   */
  unsigned(): this {
    this.isUnsigned = true;
    return this;
  }

  /**
   * Make the column count rows on its own. Only the integer family supports
   * the counter; other types compile it away, the way the grammars treat an
   * increment request they cannot express.
   */
  autoIncrement(value: boolean = true): this {
    this.isAutoIncrement = value;
    return this;
  }

  /**
   * Add a unique constraint
   */
  unique(indexName?: string): this {
    this.isUnique = true;
    this.owningBlueprint?.addIndex([this.name], 'unique', indexName ?? this.indexName);

    return this;
  }

  /**
   * Add an index
   */
  index(indexName?: string): this {
    this.indexName = indexName;
    this.owningBlueprint?.addIndex([this.name], 'index', indexName);

    return this;
  }

  /**
   * Add a full-text index over this column
   */
  fullText(indexName?: string): this {
    this.owningBlueprint?.addIndex([this.name], 'fulltext', indexName);

    return this;
  }

  /**
   * Add a spatial index over this column
   */
  spatialIndex(indexName?: string): this {
    this.owningBlueprint?.addIndex([this.name], 'spatial', indexName);

    return this;
  }

  /**
   * Set as primary key
   */
  primary(): this {
    this.isPrimary = true;

    return this;
  }

  /**
   * Add a comment
   */
  comment(comment: string): this {
    this.commentText = comment;
    return this;
  }

  /**
   * Store the column with this character set (MySQL).
   */
  charset(charset: string): this {
    this.charsetValue = charset;
    return this;
  }

  /**
   * Compare and sort the column with this collation.
   */
  collation(collation: string): this {
    this.collationValue = collation;
    return this;
  }

  /**
   * Derive the column from an expression on read. The expression is raw SQL.
   */
  virtualAs(expression: string): this {
    this.virtualExpr = expression;
    return this;
  }

  /**
   * Derive the column from an expression and persist the result. The
   * expression is raw SQL.
   */
  storedAs(expression: string): this {
    this.storedExpr = expression;
    return this;
  }

  /**
   * Back the column with an identity sequence (PostgreSQL). A string carries
   * the sequence options verbatim.
   */
  generatedAs(options: string | boolean = true, always: boolean = false): this {
    this.generatedIdentity = options;
    this.isAlways = always;
    return this;
  }

  /**
   * Require the identity sequence to produce every value, instead of merely
   * supplying a default for one.
   */
  always(value: boolean = true): this {
    this.isAlways = value;
    return this;
  }

  /**
   * Hide the column from `SELECT *` (MySQL).
   */
  invisible(value: boolean = true): this {
    this.isInvisible = value;
    return this;
  }

  /**
   * Place column after another column
   */
  after(column: string): this {
    this.afterColumn = column;
    return this;
  }

  /**
   * Place column first
   */
  first(): this {
    this.isFirst = true;
    return this;
  }

  /**
   * Mark the column as a modification of an existing column instead of a new
   * one, so `Schema::table()` redefines it rather than adding it.
   */
  change(): this {
    if (!this.owningBlueprint) {
      throw new Error(
        `Cannot change column [${this.name}]: the definition does not belong to a blueprint. Declare it inside a Schema::table() callback.`
      );
    }

    this.owningBlueprint.change(this);

    return this;
  }
}
