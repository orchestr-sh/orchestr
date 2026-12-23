/**
 * MariaDB Grammar
 *
 * Compiles query state for MariaDB (the `mariadb` driver), which speaks MySQL
 * dialect plus the vector functions MariaDB ships since 11.7. Split from
 * `MySqlGrammar` because those functions - and the vector distance queries built
 * on them - do not exist on MySQL itself.
 */

import type { JoinType } from '@/Database/Contracts/QueryBuilderInterface';
import type { Expression } from '@/Database/Query/Expression';
import { MySqlGrammar } from './MySqlGrammar';

export class MariaDbGrammar extends MySqlGrammar {
  /**
   * MariaDB has `VEC_DISTANCE_COSINE()` and the `VECTOR` type, so the vector
   * query methods run here.
   */
  supportsVectorDistance(): boolean {
    return true;
  }

  /**
   * MariaDB's cosine distance between the column and the bound vector. The
   * vector arrives as its JSON text form and `vec_fromtext()` parses it, which
   * keeps the parameter bound instead of interpolated.
   */
  compileVectorDistanceExpression(column: string | Expression): string {
    return `vec_distance_cosine(${this.wrap(column)}, vec_fromtext(?))`;
  }

  /**
   * MariaDB has no lateral derived tables yet, so the clause that names them
   * has to fail rather than emit SQL the server would reject.
   * Laravel: MariaDbGrammar::compileJoinLateral()
   */
  compileJoinLateral(type: JoinType, expression: string): string {
    throw new Error('This database engine does not support lateral joins.');
  }

  /**
   * MariaDB's `json_value()` reads scalars but answers NULL for objects and
   * arrays, so the selector falls back to `json_query()` for those.
   * Laravel: MariaDbGrammar::wrapJsonSelector()
   */
  protected wrapJsonSelector(value: string): string {
    const [field, path] = this.wrapJsonFieldAndPath(value);

    // json_value() returns null for objects and arrays, so fall back to json_query()...
    return `coalesce(json_value(${field}${path}), json_query(${field}${path}))`;
  }
}
