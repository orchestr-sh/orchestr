/**
 * MariaDB schema grammar
 *
 * MariaDB keeps MySQL's DDL shapes and adds its own vector index statement, so
 * these tests pin what it changes and what it deliberately shares.
 */

import { describe, expect, it } from 'vitest';
import { Blueprint } from '@/Database/Migrations/Blueprint';
import { MariaDbSchemaGrammar, MySqlSchemaGrammar } from '@/Database/Migrations/Grammars';

const grammar = new MariaDbSchemaGrammar();

function createBlueprint(table: string, callback: (blueprint: Blueprint) => void): Blueprint {
  const blueprint = new Blueprint(table);
  blueprint.isCreate = true;
  callback(blueprint);

  return blueprint;
}

function alterBlueprint(table: string, callback: (blueprint: Blueprint) => void): Blueprint {
  const blueprint = new Blueprint(table);
  callback(blueprint);

  return blueprint;
}

describe('MariaDbSchemaGrammar', () => {
  it('inherits the MySQL column shapes', () => {
    expect(grammar).toBeInstanceOf(MySqlSchemaGrammar);

    expect(
      grammar.compileCreate(
        createBlueprint('posts', (table) => {
          table.id();
          table.vector('embedding', 1536);
        })
      )
    ).toEqual([
      'CREATE TABLE `posts` (`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, `embedding` VECTOR(1536) NOT NULL, PRIMARY KEY (`id`))',
    ]);
  });

  it('adds a cosine vector index through ALTER TABLE', () => {
    const statements = grammar.compileCreate(
      createBlueprint('posts', (table) => {
        table.id();
        table.vector('embedding', 1536);
        table.vectorIndex('embedding');
        table.vectorIndex('embedding', 'posts_embedding_cosine');
      })
    );

    expect(statements).toEqual([
      'CREATE TABLE `posts` (`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, `embedding` VECTOR(1536) NOT NULL, PRIMARY KEY (`id`))',
      'ALTER TABLE `posts` ADD VECTOR INDEX `posts_embedding_vector_index` (`embedding`) M=6 DISTANCE=cosine',
      'ALTER TABLE `posts` ADD VECTOR INDEX `posts_embedding_cosine` (`embedding`) M=6 DISTANCE=cosine',
    ]);
  });

  it('drops a vector index as a plain index through ALTER TABLE', () => {
    expect(
      grammar.compileAlter(
        alterBlueprint('posts', (table) => {
          table.dropVectorIndex(['embedding']);
          table.dropVectorIndex('named_vector_index');
        })
      )
    ).toEqual([
      'ALTER TABLE `posts` DROP INDEX `posts_embedding_vector_index`',
      'ALTER TABLE `posts` DROP INDEX `named_vector_index`',
    ]);
  });

  it('still has no extension mechanism', () => {
    expect(() => grammar.compileCreateExtension('vector')).toThrow(/Extensions are only supported by Postgres/);
  });

  it('spells the geometry SRID the MariaDB way', () => {
    expect(
      grammar.compileCreate(
        createBlueprint('places', (table) => {
          table.geometry('point', 'point', 4326);
        })
      )
    ).toEqual(['CREATE TABLE `places` (`point` POINT REF_SYSTEM_ID=4326 NOT NULL)']);
  });
});
