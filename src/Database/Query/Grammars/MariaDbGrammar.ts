/**
 * MariaDB Grammar
 *
 * Compiles query state for MariaDB (the `mariadb` driver), which speaks MySQL
 * dialect plus the vector functions MariaDB ships since 11.7. Split from
 * `MySqlGrammar` because those functions - and the vector distance queries built
 * on them - do not exist on MySQL itself.
 */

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
}
