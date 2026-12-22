/**
 * MariaDB query grammar
 *
 * MariaDB speaks MySQL's dialect plus its own vector functions, so the grammar
 * inherits every MySQL behaviour and only has to add the distance spelling.
 */

import { describe, it, expect } from 'vitest';
import { raw } from '@/Database/Query/Expression';
import { MariaDbGrammar, MySqlGrammar } from '@/Database/Query/Grammars';
import { queryState } from '../support';

const grammar = new MariaDbGrammar();

describe('MariaDbGrammar', () => {
  it('keeps the MySQL identifier and literal behaviour', () => {
    expect(grammar).toBeInstanceOf(MySqlGrammar);
    expect(grammar.wrap('embedding')).toBe('`embedding`');
    expect(grammar.supportsReturning()).toBe(false);
    expect(grammar.usesLastInsertId()).toBe(true);
  });

  it('compiles cosine distance through the MariaDB vector functions', () => {
    expect(grammar.supportsVectorDistance()).toBe(true);
    expect(grammar.compileVectorDistanceExpression('embedding')).toBe(
      'vec_distance_cosine(`embedding`, vec_fromtext(?))'
    );
    expect(grammar.compileVectorDistanceExpression('items.embedding')).toBe(
      'vec_distance_cosine(`items`.`embedding`, vec_fromtext(?))'
    );
  });

  it('refuses to interpolate an unsafe column into the distance function', () => {
    expect(() => grammar.compileVectorDistanceExpression('embedding) = 1 OR 1 --')).toThrow(/Unsupported identifier/);
  });

  it('feeds the distance function through the normal where and order clauses', () => {
    const sql = grammar.compileSelect(
      queryState({
        table: 'items',
        wheres: [
          {
            column: raw(`${grammar.compileVectorDistanceExpression('embedding')} <= ?`),
            operator: 'raw',
            value: null,
            boolean: 'and',
          },
        ],
        orders: [{ column: raw(grammar.compileVectorDistanceExpression('embedding')), direction: 'asc' }],
      })
    );

    expect(sql).toBe(
      'SELECT * FROM `items` WHERE vec_distance_cosine(`embedding`, vec_fromtext(?)) <= ? ' +
        'ORDER BY vec_distance_cosine(`embedding`, vec_fromtext(?)) ASC'
    );
  });
});
