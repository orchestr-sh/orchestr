/**
 * Vector queries against a real database engine
 *
 * The better-sqlite3 build cannot host pgvector, but MariaDB's compiled distance
 * SQL is plain function-call syntax with backtick identifiers, which SQLite
 * parses happily once the two functions are registered. Running the real
 * `MariaDbGrammar` output through a real engine is what proves the bound JSON
 * vectors, the ordering, and the select aliases behave end to end - and that the
 * default SQLite grammar refuses the same queries before anything reaches the
 * driver.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DrizzleAdapter } from '@/Database/Adapters/DrizzleAdapter';
import { Connection } from '@/Database/Connection';
import { Builder } from '@/Database/Query/Builder';
import { MariaDbGrammar } from '@/Database/Query/Grammars';
import { WITH_BETTER_SQLITE } from '../../support';

const SCHEMA = `CREATE TABLE posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT,
  embedding TEXT
)`;

/**
 * Cosine distance: 1 - cosine similarity, matching pgvector's `<=>` and
 * MariaDB's `VEC_DISTANCE_COSINE()` semantics.
 */
function cosineDistance(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }

  return 1 - dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

describe.skipIf(!WITH_BETTER_SQLITE)('Vector queries (better-sqlite3 engine, MariaDB grammar)', () => {
  let adapter: DrizzleAdapter;
  let grammar: MariaDbGrammar;
  let posts: Builder;

  function query(): Builder {
    return new Builder(adapter, grammar).from('posts');
  }

  beforeEach(async () => {
    adapter = new DrizzleAdapter({ driver: 'better-sqlite3', database: ':memory:' });
    await adapter.connect();

    // The raw better-sqlite3 client behind drizzle is where SQLite extensions
    // are registered; vectors stay JSON text on the way in, like the bindings.
    const sqlite = adapter.getDriver().$client;
    sqlite.function('vec_fromtext', (text: string) => text);
    sqlite.function('vec_distance_cosine', (first: string, second: string) =>
      cosineDistance(JSON.parse(first), JSON.parse(second))
    );

    await adapter.query(SCHEMA);
    grammar = new MariaDbGrammar();
    posts = query();

    await posts.insert([
      { title: 'Exact', embedding: JSON.stringify([1, 0]) },
      { title: 'Close', embedding: JSON.stringify([0.6, 0.8]) },
      { title: 'Orthogonal', embedding: JSON.stringify([0, 1]) },
    ]);
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  it('filters by similarity and returns the nearest rows first', async () => {
    const rows = await query().whereVectorSimilarTo('embedding', [1, 0], 0.5).get();

    expect(rows.map((row) => row.title)).toEqual(['Exact', 'Close']);
  });

  it('keeps the distance bound out of the statement text', async () => {
    const builder = query().whereVectorSimilarTo('embedding', [0.99999, 0.00001], 0.5, false);

    expect(builder.toSql()).not.toContain('0.99999');

    // The filtered result set still excludes the orthogonal row on distance
    // alone, and the table is untouched: nothing leaked into the SQL text.
    expect((await builder.get()).map((row) => row.title).sort()).toEqual(['Close', 'Exact']);
    expect(await query().count()).toBe(3);
  });

  it('orders by distance without filtering when asked alone', async () => {
    const rows = await query().select('title').orderByVectorDistance('embedding', [0, 1]).get();

    expect(rows.map((row) => row.title)).toEqual(['Orthogonal', 'Close', 'Exact']);
  });

  it('selects the distance under the default and a custom alias', async () => {
    const rows = await query()
      .select('title')
      .selectVectorDistance('embedding', [1, 0])
      .selectVectorDistance('embedding', [1, 0], 'proximity')
      .orderBy('id')
      .get();

    expect(rows.map((row) => row.title)).toEqual(['Exact', 'Close', 'Orthogonal']);

    // Float cosine values, so compare with tolerance rather than exact digits.
    expect(rows.map((row) => row.embedding_distance)).toEqual([0, expect.closeTo(0.4, 6), 1]);
    expect(rows.map((row) => row.proximity)).toEqual(rows.map((row) => row.embedding_distance));
  });

  it('combines an or distance clause with the plain wheres', async () => {
    const rows = await query()
      .where('title', '=', 'Exact')
      .orWhereVectorDistanceLessThan('embedding', [0, 1], 0.1)
      .orderBy('id', 'desc')
      .get();

    expect(rows.map((row) => row.title)).toEqual(['Orthogonal', 'Exact']);
  });

  it('rejects malformed vectors before the driver runs', async () => {
    await expect(() => query().whereVectorSimilarTo('embedding', [NaN, 0.5]).get()).toThrow(/is not a finite number/);

    expect(await query().count()).toBe(3);
  });

  it('fails clearly on the default SQLite grammar without touching the data', async () => {
    const connection = new Connection(adapter, { driver: 'better-sqlite3', database: ':memory:' });

    expect(() => connection.table('posts').whereVectorSimilarTo('embedding', [1, 0], 0.5)).toThrow(
      /Vector distance queries are only supported by Postgres and MariaDB/
    );
    expect(() => connection.table('posts').selectVectorDistance('embedding', [1, 0])).toThrow(
      /only supported by Postgres and MariaDB/
    );

    expect(await connection.table('posts').count()).toBe(3);
  });
});
