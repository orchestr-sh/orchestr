/**
 * Vector similarity queries
 *
 * The query builder owns the fluent vector API and the binding of vectors as
 * parameters; the grammars own the distance spelling. These suites pin both
 * halves: exact SQL and bindings for supported drivers, clear failures for
 * unsupported ones, and the embedding contract behind string prompts.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { EMBEDDING_RESOLVER_BINDING } from '@/Database/Contracts/EmbeddingResolver';
import { DatabaseManager } from '@/Database/DatabaseManager';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { MariaDbGrammar, MySqlGrammar, PostgresGrammar, SqliteGrammar } from '@/Database/Query/Grammars';
import { Application } from '@/Foundation/Application';
import { Collection } from '@/Support/Collection';
import { setGlobalApp } from '@/Support/helpers';
import { queryOn, recordAdapter } from '../support';

const VECTOR = [0.1, 0.2, 0.3];
const VECTOR_JSON = '[0.1,0.2,0.3]';

class Post extends Ensemble {
  protected timestamps: boolean = false;

  getTable(): string {
    return 'posts';
  }
}

describe('Query Builder vector clauses (PostgreSQL)', () => {
  it('filters by similarity and orders by distance by default', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    builder.whereVectorSimilarTo('embedding', VECTOR, 0.8);

    expect(builder.toSql()).toBe(
      'SELECT * FROM "posts" WHERE ("embedding" <=> ?) <= ? ORDER BY ("embedding" <=> ?) ASC'
    );
    // `minSimilarity` flips into a cosine-distance bound: 1 - similarity.
    expect(builder.getBindings()).toEqual([VECTOR_JSON, 1 - 0.8, VECTOR_JSON]);
  });

  it('keeps vector contents out of the statement text', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    builder.whereVectorSimilarTo('embedding', VECTOR, 0.5);

    expect(builder.toSql()).not.toContain('0.1');
    expect(builder.toSql()).not.toContain('0.2, 0.3');
  });

  it('applies the documented similarity default', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    builder.whereVectorSimilarTo('embedding', VECTOR);

    expect(builder.getBindings()).toEqual([VECTOR_JSON, 0.4, VECTOR_JSON]);
  });

  it('skips the distance ordering when order is false', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    builder.whereVectorSimilarTo('embedding', VECTOR, 0.5, false);

    expect(builder.toSql()).toBe('SELECT * FROM "posts" WHERE ("embedding" <=> ?) <= ?');
    expect(builder.getBindings()).toEqual([VECTOR_JSON, 0.5]);
  });

  it('compiles a stand-alone distance bound', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    builder.whereVectorDistanceLessThan('embedding', VECTOR, 0.25);

    expect(builder.toSql()).toBe('SELECT * FROM "posts" WHERE ("embedding" <=> ?) <= ?');
    expect(builder.getBindings()).toEqual([VECTOR_JSON, 0.25]);
  });

  it('joins distance bounds into OR where clauses', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    builder.where('id', '=', 7).orWhereVectorDistanceLessThan('embedding', VECTOR, 0.25);

    expect(builder.toSql()).toBe('SELECT * FROM "posts" WHERE "id" = ? OR ("embedding" <=> ?) <= ?');
    expect(builder.getBindings()).toEqual([7, VECTOR_JSON, 0.25]);
  });

  it('selects the distance under the `<column>_distance` default alias', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    builder.selectVectorDistance('embedding', VECTOR);

    expect(builder.toSql()).toBe('SELECT *, ("embedding" <=> ?) as "embedding_distance" FROM "posts"');
    expect(builder.getRawBindings().select).toEqual([VECTOR_JSON]);
  });

  it('selects the distance under a caller-provided alias', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    builder.select('id').selectVectorDistance('embedding', VECTOR, 'dist');

    expect(builder.toSql()).toBe('SELECT "id", ("embedding" <=> ?) as "dist" FROM "posts"');
  });

  it('orders by distance nearest-first', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    builder.orderByVectorDistance('embedding', VECTOR);

    expect(builder.toSql()).toBe('SELECT * FROM "posts" ORDER BY ("embedding" <=> ?) ASC');
    expect(builder.getRawBindings().order).toEqual([VECTOR_JSON]);
  });

  it('keeps every clause group in statement order', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    builder
      .selectVectorDistance('embedding', VECTOR, 'dist')
      .where('active', '=', true)
      .orderByVectorDistance('embedding', VECTOR);

    expect(builder.toSql()).toBe(
      'SELECT *, ("embedding" <=> ?) as "dist" FROM "posts" WHERE "active" = ? ORDER BY ("embedding" <=> ?) ASC'
    );
    expect(builder.getBindings()).toEqual([VECTOR_JSON, true, VECTOR_JSON]);
  });

  it('accepts collections as vectors', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    builder.whereVectorDistanceLessThan('embedding', new Collection<number>(VECTOR), 0.5);

    expect(builder.getBindings()).toEqual([VECTOR_JSON, 0.5]);
  });

  it('qualifies the column inside the distance expression', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    builder.whereVectorDistanceLessThan('posts.embedding', VECTOR, 0.5);

    expect(builder.toSql()).toBe('SELECT * FROM "posts" WHERE ("posts"."embedding" <=> ?) <= ?');
  });
});

describe('Query Builder vector clauses (MariaDB)', () => {
  it('compiles the function form of every clause', () => {
    const { builder } = queryOn(new MariaDbGrammar(), 'posts');

    builder.selectVectorDistance('embedding', VECTOR, 'dist').whereVectorSimilarTo('embedding', VECTOR, 0.5);

    expect(builder.toSql()).toBe(
      'SELECT *, vec_distance_cosine(`embedding`, vec_fromtext(?)) as `dist` FROM `posts` ' +
        'WHERE vec_distance_cosine(`embedding`, vec_fromtext(?)) <= ? ' +
        'ORDER BY vec_distance_cosine(`embedding`, vec_fromtext(?)) ASC'
    );
    expect(builder.getBindings()).toEqual([VECTOR_JSON, VECTOR_JSON, 0.5, VECTOR_JSON]);
  });
});

describe('Query Builder vector clauses on unsupported drivers', () => {
  it.each([
    ['SQLite', SqliteGrammar, '"posts"'],
    ['MySQL', MySqlGrammar, '`posts`'],
  ])('%s fails every vector method before producing SQL or touching the driver', (_name, Grammar, quoted) => {
    const { builder, queries } = queryOn(new Grammar(), 'posts');

    expect(() => builder.whereVectorSimilarTo('embedding', VECTOR)).toThrow(
      /Vector distance queries are only supported by Postgres and MariaDB/
    );
    expect(() => builder.whereVectorDistanceLessThan('embedding', VECTOR, 0.5)).toThrow(
      /only supported by Postgres and MariaDB/
    );
    expect(() => builder.orWhereVectorDistanceLessThan('embedding', VECTOR, 0.5)).toThrow(
      /only supported by Postgres and MariaDB/
    );
    expect(() => builder.selectVectorDistance('embedding', VECTOR)).toThrow(/only supported by Postgres and MariaDB/);
    expect(() => builder.orderByVectorDistance('embedding', VECTOR)).toThrow(/only supported by Postgres and MariaDB/);

    expect(builder.toSql()).toBe(`SELECT * FROM ${quoted}`);
    expect(queries).toEqual([]);
  });

  it('refuses before embedding a prompt so nothing is wasted on a dead query', () => {
    let called = 0;
    const app = new Application();
    app.singleton(EMBEDDING_RESOLVER_BINDING, () => ({
      toEmbedding: () => {
        called += 1;
        return VECTOR;
      },
    }));

    const { builder } = queryOn(new SqliteGrammar(), 'posts');
    expect(() => builder.whereVectorSimilarTo('embedding', 'a sunset')).toThrow(
      /only supported by Postgres and MariaDB/
    );
    expect(called).toBe(0);
  });
});

describe('Query Builder vector validation', () => {
  it.each([
    ['empty', []],
    ['NaN', [NaN]],
    ['Infinity', [0.1, Infinity]],
    ['string components', ['0.1', '0.2']],
    ['nested arrays', [0.1, [0.2]]],
    ['null components', [null]],
  ])('rejects a %s vector before the query can run', (_label, vector) => {
    const { builder, queries } = queryOn(new PostgresGrammar(), 'posts');

    expect(() => builder.whereVectorSimilarTo('embedding', vector as any)).toThrow(/Invalid vector for column/);
    expect(() => builder.selectVectorDistance('embedding', vector as any)).toThrow(/Invalid vector for column/);
    expect(() => builder.orderByVectorDistance('embedding', vector as any)).toThrow(/Invalid vector for column/);

    expect(builder.toSql()).toBe('SELECT * FROM "posts"');
    expect(builder.getBindings()).toEqual([]);
    expect(queries).toEqual([]);
  });

  it.each([42, null, undefined, { not: 'a vector' }])('rejects the non-vector value %j', (vector) => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    expect(() => builder.whereVectorDistanceLessThan('embedding', vector as any, 0.5)).toThrow(
      /expected a non-empty array or collection/
    );
  });

  it('names the offending component and index', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    expect(() => builder.whereVectorDistanceLessThan('embedding', [0.1, NaN, 0.3], 0.5)).toThrow(
      /component \[NaN\] at index \[1\] is not a finite number/
    );
  });

  it('rejects non-finite similarity and distance bounds', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    expect(() => builder.whereVectorDistanceLessThan('embedding', VECTOR, NaN)).toThrow(/Invalid max distance/);
    expect(() => builder.whereVectorSimilarTo('embedding', VECTOR, Infinity)).toThrow(/Invalid min similarity/);
    expect(() => builder.whereVectorSimilarTo('embedding', VECTOR, '0.5' as any)).toThrow(/Invalid min similarity/);

    expect(builder.getBindings()).toEqual([]);
  });

  it('never interpolates a prompt into the statement', () => {
    const app = new Application();
    app.singleton(EMBEDDING_RESOLVER_BINDING, () => ({ toEmbedding: () => VECTOR }));

    const { builder } = queryOn(new PostgresGrammar(), 'posts');
    builder.whereVectorDistanceLessThan('embedding', "sunset'); DROP TABLE posts;--", 0.5);

    expect(builder.toSql()).toBe('SELECT * FROM "posts" WHERE ("embedding" <=> ?) <= ?');
    expect(builder.getBindings()).toEqual([VECTOR_JSON, 0.5]);
  });
});

describe('Query Builder embedding resolver', () => {
  beforeEach(() => {
    // A bare application: nothing bound under the embedding resolver.
    setGlobalApp(new Application());
  });

  it('fails with an actionable message when no resolver is bound', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    expect(() => builder.whereVectorSimilarTo('embedding', 'a sunset over the sea')).toThrow(
      /no embedding resolver is bound to the container/
    );
    expect(() => builder.whereVectorSimilarTo('embedding', 'a sunset')).toThrow(
      /Bind an EmbeddingResolver implementation/
    );
    expect(() => builder.whereVectorSimilarTo('embedding', 'a sunset')).toThrow(/pass a numeric vector/);
  });

  it('resolves a synchronous resolver into the vector parameter', () => {
    const prompts: string[] = [];
    const app = new Application();
    app.singleton(EMBEDDING_RESOLVER_BINDING, () => ({
      toEmbedding: (text: string) => {
        prompts.push(text);
        return VECTOR;
      },
    }));

    const { builder } = queryOn(new PostgresGrammar(), 'posts');
    builder.whereVectorDistanceLessThan('embedding', 'a sunset', 0.5);

    expect(prompts).toEqual(['a sunset']);
    expect(builder.getBindings()).toEqual([VECTOR_JSON, 0.5]);
  });

  it('accepts a collection from the resolver', () => {
    const app = new Application();
    app.singleton(EMBEDDING_RESOLVER_BINDING, () => ({ toEmbedding: () => new Collection<number>(VECTOR) }));

    const { builder } = queryOn(new PostgresGrammar(), 'posts');
    builder.orderByVectorDistance('embedding', 'a sunset');

    expect(builder.getBindings()).toEqual([VECTOR_JSON]);
  });

  it('rejects a malformed embedding from a synchronous resolver', () => {
    const app = new Application();
    app.singleton(EMBEDDING_RESOLVER_BINDING, () => ({ toEmbedding: () => [0.1, 'x'] as any }));

    const { builder, queries } = queryOn(new PostgresGrammar(), 'posts');

    expect(() => builder.orderByVectorDistance('embedding', 'a sunset')).toThrow(/embedding for prompt \[a sunset\]/);
    expect(builder.getBindings()).toEqual([]);
    expect(queries).toEqual([]);
  });

  it('rejects a malformed embedding from an asynchronous resolver at execution', async () => {
    const app = new Application();
    app.singleton(EMBEDDING_RESOLVER_BINDING, () => ({ toEmbedding: async () => [] as any }));

    const { builder, queries } = queryOn(new PostgresGrammar(), 'posts');
    builder.orderByVectorDistance('embedding', 'a sunset');

    await expect(builder.get()).rejects.toThrow(/a vector must have at least one component/);
    expect(queries).toEqual([]);
  });

  it('defers an asynchronous resolver and refuses to expose pending bindings', async () => {
    let calls = 0;
    const app = new Application();
    app.singleton(EMBEDDING_RESOLVER_BINDING, () => ({
      toEmbedding: async (text: string) => {
        calls += 1;
        return [text.length / 10, 0.25];
      },
    }));

    const { builder, queries } = queryOn(new PostgresGrammar(), 'posts');
    builder.whereVectorSimilarTo('embedding', 'sunset');

    // The statement shape is complete before the embedding lands.
    expect(builder.toSql()).toBe(
      'SELECT * FROM "posts" WHERE ("embedding" <=> ?) <= ? ORDER BY ("embedding" <=> ?) ASC'
    );
    expect(() => builder.getBindings()).toThrow(/resolveVectors/);

    await builder.get();

    // One resolver call feeds both the where bound and the ordering.
    expect(calls).toBe(1);
    expect(queries).toHaveLength(1);
    expect(queries[0].bindings).toEqual(['[0.6,0.25]', 0.4, '[0.6,0.25]']);
    expect(builder.getBindings()).toEqual(['[0.6,0.25]', 0.4, '[0.6,0.25]']);
  });

  it('settles a prompt once for every builder holding the clause', async () => {
    let calls = 0;
    const app = new Application();
    app.singleton(EMBEDDING_RESOLVER_BINDING, () => ({
      toEmbedding: async () => {
        calls += 1;
        return VECTOR;
      },
    }));

    const { builder } = queryOn(new PostgresGrammar(), 'posts');
    builder.whereVectorSimilarTo('embedding', 'a sunset');

    const clone = builder.clone();
    await clone.get();

    expect(calls).toBe(1);
    expect(clone.getBindings()).toEqual([VECTOR_JSON, 0.4, VECTOR_JSON]);

    await builder.resolveVectors();
    expect(calls).toBe(1);
    expect(builder.getBindings()).toEqual([VECTOR_JSON, 0.4, VECTOR_JSON]);
  });

  it('reports resolver failures without running the query', async () => {
    const app = new Application();
    app.singleton(EMBEDDING_RESOLVER_BINDING, () => ({
      toEmbedding: async () => {
        throw new Error('provider unreachable');
      },
    }));

    const { builder, queries } = queryOn(new PostgresGrammar(), 'posts');
    builder.whereVectorDistanceLessThan('embedding', 'a sunset', 0.5);

    await expect(builder.get()).rejects.toThrow(/provider unreachable/);
    expect(queries).toEqual([]);
  });
});

describe('Query Builder vector API surface', () => {
  it('is available on builders from any grammar', () => {
    const { builder } = queryOn(new PostgresGrammar(), 'posts');

    expect(typeof builder.whereVectorSimilarTo).toBe('function');
    expect(typeof builder.whereVectorDistanceLessThan).toBe('function');
    expect(typeof builder.orWhereVectorDistanceLessThan).toBe('function');
    expect(typeof builder.selectVectorDistance).toBe('function');
    expect(typeof builder.orderByVectorDistance).toBe('function');
  });

  it('reaches Ensemble model queries through the builder inheritance', () => {
    const recorder = recordAdapter();
    const manager = new DatabaseManager({
      default: 'test',
      connections: { test: { adapter: 'recording', driver: 'pgsql', database: 'db' } },
    });
    manager.registerAdapter('recording', () => recorder.adapter);
    Ensemble.setConnectionResolver(manager);

    const query = Post.query().whereVectorSimilarTo('embedding', VECTOR, 0.8);

    expect(query.toSql()).toBe('SELECT * FROM "posts" WHERE ("embedding" <=> ?) <= ? ORDER BY ("embedding" <=> ?) ASC');
    expect(query.getBindings()).toEqual([VECTOR_JSON, 1 - 0.8, VECTOR_JSON]);
  });
});
