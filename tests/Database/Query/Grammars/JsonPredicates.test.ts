/**
 * JSON predicate grammar coverage
 *
 * Every JSON clause family is pinned per driver: the SQLite `json_each` and
 * `json_type` spellings, the MySQL `json_contains`/`json_overlaps` functions,
 * and the PostgreSQL `jsonb` operators, each with the exact binding the driver
 * has to receive. Laravel 13.48: SQLiteGrammar/MySqlGrammar/PostgresGrammar.
 */

import { describe, it, expect } from 'vitest';
import { raw } from '@/Database/Query/Expression';
import { MariaDbGrammar, MySqlGrammar, PostgresGrammar, SqliteGrammar } from '@/Database/Query/Grammars';
import { queryOn } from '../support';

const sqlite = () => queryOn(new SqliteGrammar()).builder;
const mysql = () => queryOn(new MySqlGrammar()).builder;
const postgres = () => queryOn(new PostgresGrammar()).builder;

describe('SqliteGrammar JSON predicates', () => {
  it('compiles contains as an element-wise json_each probe', () => {
    const builder = sqlite();

    builder.whereJsonContains('data->tags', 'apple');

    expect(builder.toSql()).toBe(
      `SELECT * FROM "users" WHERE EXISTS (SELECT 1 FROM json_each("data", '$."tags"') WHERE "json_each"."value" IS ?)`
    );
    expect(builder.getBindings()).toEqual(['apple']);
  });

  it('binds the value itself, not its JSON text', () => {
    expect(sqlite().whereJsonContains('data->tags', 5).getBindings()).toEqual([5]);
    expect(sqlite().whereJsonContains('data->tags', true).getBindings()).toEqual([true]);
  });

  it('negates contains and overlaps with NOT', () => {
    expect(sqlite().whereJsonDoesntContain('data->tags', 'apple').toSql()).toBe(
      `SELECT * FROM "users" WHERE NOT EXISTS (SELECT 1 FROM json_each("data", '$."tags"') WHERE "json_each"."value" IS ?)`
    );
    expect(sqlite().whereJsonDoesntOverlap('data->tags', ['a']).toSql()).toBe(
      `SELECT * FROM "users" WHERE NOT EXISTS (SELECT 1 FROM json_each("data", '$."tags"') AS "lhs", json_each(?) AS "rhs" ` +
        `WHERE "lhs"."type" = "rhs"."type" AND "lhs"."value" IS "rhs"."value")`
    );
  });

  it('binds overlaps as JSON text so json_each can read the compared array', () => {
    const builder = sqlite();

    builder.whereJsonOverlaps('data->tags', ['a', 'b']);

    expect(builder.getBindings()).toEqual(['["a","b"]']);
  });

  it('compiles contains-key through json_type', () => {
    expect(sqlite().whereJsonContainsKey('data->options').toSql()).toBe(
      `SELECT * FROM "users" WHERE json_type("data", '$."options"') IS NOT NULL`
    );
    expect(sqlite().whereJsonDoesntContainKey('data->options').toSql()).toBe(
      `SELECT * FROM "users" WHERE NOT json_type("data", '$."options"') IS NOT NULL`
    );
    expect(sqlite().whereJsonContainsKey('data->options').getBindings()).toEqual([]);
  });

  it('compiles length with json_array_length', () => {
    const builder = sqlite();

    builder.whereJsonLength('data->tags', '>', 2).orWhereJsonLength('data->tags', 3);

    expect(builder.toSql()).toBe(
      `SELECT * FROM "users" WHERE json_array_length("data", '$."tags"') > ? OR json_array_length("data", '$."tags"') = ?`
    );
    expect(builder.getBindings()).toEqual([2, 3]);
  });

  it('reads json selectors in plain columns and selects alike', () => {
    expect(sqlite().select('data->options->lang').toSql()).toBe(
      `SELECT json_extract("data", '$."options"."lang"') FROM "users"`
    );
    expect(sqlite().where('data->options->lang', 'en').toSql()).toBe(
      `SELECT * FROM "users" WHERE json_extract("data", '$."options"."lang"') = ?`
    );
  });

  it('escapes quotes and array subscripts inside the path', () => {
    expect(sqlite().whereJsonContains("data->o'n", 'x').toSql()).toBe(
      `SELECT * FROM "users" WHERE EXISTS (SELECT 1 FROM json_each("data", '$."o''n"') WHERE "json_each"."value" IS ?)`
    );
    expect(sqlite().whereJsonContains('data->tags[2]', 'x').toSql()).toBe(
      `SELECT * FROM "users" WHERE EXISTS (SELECT 1 FROM json_each("data", '$."tags"[2]') WHERE "json_each"."value" IS ?)`
    );
  });
});

describe('MySqlGrammar JSON predicates', () => {
  it('compiles contains with json_contains and the JSON-text binding', () => {
    const builder = mysql();

    builder.whereJsonContains('data->tags', 'apple');

    expect(builder.toSql()).toBe(`SELECT * FROM \`users\` WHERE json_contains(\`data\`, ?, '$."tags"')`);
    expect(builder.getBindings()).toEqual(['"apple"']);
  });

  it('compiles overlaps with json_overlaps, extracting a path target first', () => {
    expect(mysql().whereJsonOverlaps('data->tags', ['a']).toSql()).toBe(
      `SELECT * FROM \`users\` WHERE json_overlaps(json_extract(\`data\`, '$."tags"'), ?)`
    );
    expect(mysql().whereJsonOverlaps('data', ['a']).toSql()).toBe(
      'SELECT * FROM `users` WHERE json_overlaps(`data`, ?)'
    );
  });

  it('compiles contains-key with json_contains_path', () => {
    expect(mysql().whereJsonContainsKey('data->options').toSql()).toBe(
      `SELECT * FROM \`users\` WHERE ifnull(json_contains_path(\`data\`, 'one', '$."options"'), 0)`
    );
    expect(mysql().whereJsonDoesntContainKey('data->options').toSql()).toBe(
      `SELECT * FROM \`users\` WHERE NOT ifnull(json_contains_path(\`data\`, 'one', '$."options"'), 0)`
    );
  });

  it('compiles length with json_length', () => {
    const builder = mysql();

    builder.whereJsonLength('data->tags', '>=', 2);

    expect(builder.toSql()).toBe(`SELECT * FROM \`users\` WHERE json_length(\`data\`, '$."tags"') >= ?`);
    expect(builder.getBindings()).toEqual([2]);
  });

  it('unquotes json selectors used as plain columns', () => {
    expect(mysql().select('data->options->lang').toSql()).toBe(
      `SELECT json_unquote(json_extract(\`data\`, '$."options"."lang"')) FROM \`users\``
    );
  });

  it('keeps an expression value inline and unbound', () => {
    const builder = mysql();

    builder.whereJsonContains('data', raw("JSON_ARRAY('a')"));

    expect(builder.toSql()).toBe(`SELECT * FROM \`users\` WHERE json_contains(\`data\`, JSON_ARRAY('a'))`);
    expect(builder.getBindings()).toEqual([]);
  });
});

describe('PostgresGrammar JSON predicates', () => {
  it('compiles contains with the jsonb containment operator', () => {
    const builder = postgres();

    builder.whereJsonContains('data->tags', 'apple');

    expect(builder.toSql()).toBe(`SELECT * FROM "users" WHERE ("data"->'tags')::jsonb @> ?`);
    expect(builder.getBindings()).toEqual(['"apple"']);
  });

  it('compiles overlaps through the element cross-match', () => {
    expect(postgres().whereJsonOverlaps('data->tags', ['a', 'b']).toSql()).toBe(
      `SELECT * FROM "users" WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(("data"->'tags')::jsonb) AS "lhs", ` +
        `jsonb_array_elements((?)::jsonb) AS "rhs" WHERE "lhs" = "rhs")`
    );
    expect(postgres().whereJsonDoesntOverlap('data->tags', ['a']).toSql()).toContain('NOT EXISTS');
  });

  it('checks object keys with jsonb_exists and array indices with a length case', () => {
    expect(postgres().whereJsonContainsKey('data->options').toSql()).toBe(
      `SELECT * FROM "users" WHERE coalesce(jsonb_exists(("data")::jsonb, 'options'), false)`
    );
    expect(postgres().whereJsonContainsKey('data->tags->1').toSql()).toBe(
      `SELECT * FROM "users" WHERE CASE WHEN jsonb_typeof(("data"->'tags')::jsonb) = 'array' ` +
        `THEN jsonb_array_length(("data"->'tags')::jsonb) >= 2 ELSE false END`
    );
    expect(postgres().whereJsonContainsKey('data->tags[-2]').toSql()).toBe(
      `SELECT * FROM "users" WHERE CASE WHEN jsonb_typeof(("data"->'tags')::jsonb) = 'array' ` +
        `THEN jsonb_array_length(("data"->'tags')::jsonb) >= 2 ELSE false END`
    );
    expect(postgres().whereJsonDoesntContainKey('data->options').toSql()).toContain('NOT coalesce');
  });

  it('compiles length with jsonb_array_length', () => {
    const builder = postgres();

    builder.whereJsonLength('data->tags', '=', 2);

    expect(builder.toSql()).toBe(`SELECT * FROM "users" WHERE jsonb_array_length(("data"->'tags')::jsonb) = ?`);
    expect(builder.getBindings()).toEqual([2]);
  });

  it('wraps selectors with the arrow operators, text-extracting the last segment', () => {
    expect(postgres().select('data->options->lang').toSql()).toBe(`SELECT "data"->'options'->>'lang' FROM "users"`);
    expect(postgres().select('data->options->0').toSql()).toBe(`SELECT "data"->'options'->>0 FROM "users"`);
  });

  it('quotes a key that contains a quote', () => {
    expect(postgres().whereJsonContainsKey("data->o'n").toSql()).toBe(
      `SELECT * FROM "users" WHERE coalesce(jsonb_exists(("data")::jsonb, 'o''n'), false)`
    );
  });

  it('binds a nested path value as JSON text', () => {
    const builder = postgres();

    builder.whereJsonContains('data->options->lang', 'en');

    expect(builder.toSql()).toBe(`SELECT * FROM "users" WHERE ("data"->'options'->'lang')::jsonb @> ?`);
    expect(builder.getBindings()).toEqual(['"en"']);
  });
});

describe('MariaDbGrammar JSON predicates', () => {
  const mariadb = () => queryOn(new MariaDbGrammar()).builder;

  it('reads json selectors with the coalesce the plain MySQL one lacks', () => {
    expect(mariadb().select('data->name').toSql()).toBe(
      `SELECT coalesce(json_value(\`data\`, '$."name"'), json_query(\`data\`, '$."name"')) FROM \`users\``
    );
  });

  it('keeps the MySQL JSON function spellings', () => {
    expect(mariadb().whereJsonContains('data->tags', 'x').toSql()).toBe(
      `SELECT * FROM \`users\` WHERE json_contains(\`data\`, ?, '$."tags"')`
    );
    expect(mariadb().whereJsonLength('data->tags', '>', 1).toSql()).toBe(
      `SELECT * FROM \`users\` WHERE json_length(\`data\`, '$."tags"') > ?`
    );
  });
});

describe('Unsupported where clauses throw on every driver', () => {
  it('refuses full-text search on SQLite, which can only match FTS tables', () => {
    expect(() => sqlite().whereFullText('title', 'ada').toSql()).toThrow(/does not support fulltext search operations/);
  });

  it('compiles MySQL and PostgreSQL full-text clauses with their own options', () => {
    expect(mysql().whereFullText('title', 'laravel php').toSql()).toBe(
      'SELECT * FROM `users` WHERE MATCH (`title`) AGAINST (? IN NATURAL LANGUAGE MODE)'
    );
    expect(mysql().whereFullText(['title', 'body'], 'laravel', { mode: 'boolean' }).toSql()).toBe(
      'SELECT * FROM `users` WHERE MATCH (`title`, `body`) AGAINST (? IN BOOLEAN MODE)'
    );
    expect(mysql().whereFullText('title', 'x', { expanded: true }).toSql()).toBe(
      'SELECT * FROM `users` WHERE MATCH (`title`) AGAINST (? IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION)'
    );
    expect(postgres().whereFullText(['title', 'body'], 'laravel').toSql()).toBe(
      `SELECT * FROM "users" WHERE (to_tsvector('english', "title") || to_tsvector('english', "body")) @@ plainto_tsquery('english', ?)`
    );
    expect(postgres().whereFullText('title', 'x', { mode: 'websearch', language: 'french' }).toSql()).toBe(
      `SELECT * FROM "users" WHERE (to_tsvector('french', "title")) @@ websearch_to_tsquery('french', ?)`
    );
    expect(postgres().whereFullText('title', 'x', { mode: 'raw' }).toSql()).toBe(
      `SELECT * FROM "users" WHERE (to_tsvector('english', "title")) @@ to_tsquery('english', ?)`
    );
    expect(postgres().whereFullText('search_vector', 'x', { mode: 'phrase', vector: true }).toSql()).toBe(
      `SELECT * FROM "users" WHERE ("search_vector") @@ phraseto_tsquery('english', ?)`
    );
  });

  it('binds the full-text search term once, in the where group', () => {
    const builder = mysql();

    builder.where('a', 1).orWhereFullText('title', 'ada');

    expect(builder.toSql()).toBe(
      'SELECT * FROM `users` WHERE `a` = ? OR MATCH (`title`) AGAINST (? IN NATURAL LANGUAGE MODE)'
    );
    expect(builder.getBindings()).toEqual([1, 'ada']);
  });

  it('falls back to english for an unknown PostgreSQL text-search configuration', () => {
    expect(postgres().whereFullText('title', 'x', { language: 'klingon' }).toSql()).toContain("to_tsvector('english'");
  });
});
