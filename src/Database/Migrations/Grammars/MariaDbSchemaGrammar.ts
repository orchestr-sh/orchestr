/**
 * MariaDB Schema Grammar
 *
 * Compiles schema statements for MariaDB (the `mariadb` driver), which keeps
 * MySQL's DDL shapes plus its own vector column and index support from 11.7.
 * Split from `MySqlSchemaGrammar` because MySQL has no vector index statement
 * for this grammar to compile.
 */

import type { Blueprint, IndexDefinition } from '../Blueprint';
import { MySqlSchemaGrammar } from './MySqlSchemaGrammar';

export class MariaDbSchemaGrammar extends MySqlSchemaGrammar {
  /**
   * MariaDB's ANN index: a `VECTOR INDEX` sized by `M` (the neighbour count)
   * and matched by cosine distance, added through ALTER TABLE because MariaDB
   * has no standalone `CREATE VECTOR INDEX` for existing tables.
   */
  compileVectorIndex(blueprint: Blueprint, index: IndexDefinition): string {
    const name = index.name || this.createIndexName(blueprint.table, index.columns, 'vector');

    return (
      `ALTER TABLE ${this.wrapTable(blueprint.table)} ADD VECTOR INDEX ${this.wrap(name)} ` +
      `(${this.columnize(index.columns)}) M=6 DISTANCE=cosine`
    );
  }
}
