/**
 * PostgreSQL schema grammar
 *
 * Compile-only checks for the PostgreSQL dialect: `SERIAL` carries the counter,
 * the primary key is a table constraint, indexes and foreign keys are separate
 * statements, and the catalog answers table/column questions.
 */

import { describe, expect, it } from 'vitest';
import { Blueprint } from '@/Database/Migrations/Blueprint';
import { PostgresSchemaGrammar } from '@/Database/Migrations/Grammars';
import { raw } from '@/Database/Query/Expression';

const grammar = new PostgresSchemaGrammar();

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

describe('PostgresSchemaGrammar create table', () => {
  it('makes id() a BIGSERIAL primary key', () => {
    expect(
      grammar.compileCreate(
        createBlueprint('users', (table) => {
          table.id();
          table.string('email');
        })
      )
    ).toEqual(['CREATE TABLE "users" ("id" BIGSERIAL NOT NULL, "email" VARCHAR(255) NOT NULL, PRIMARY KEY ("id"))']);
  });

  it('makes increments() a SERIAL primary key', () => {
    expect(
      grammar.compileCreate(
        createBlueprint('votes', (table) => {
          table.increments('vote_id');
        })
      )
    ).toEqual(['CREATE TABLE "votes" ("vote_id" SERIAL NOT NULL, PRIMARY KEY ("vote_id"))']);
  });

  it('adds a composite primary key as a table constraint', () => {
    expect(
      grammar.compileCreate(
        createBlueprint('post_user', (table) => {
          table.foreignId('post_id');
          table.foreignId('user_id');
          table.primary(['post_id', 'user_id']);
        })
      )
    ).toEqual([
      'CREATE TABLE "post_user" ("post_id" BIGINT NOT NULL, "user_id" BIGINT NOT NULL, PRIMARY KEY ("post_id", "user_id"))',
    ]);
  });

  it('maps the native types', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('row', (table) => {
        table.bigInteger('big');
        table.integer('int');
        table.smallInteger('small');
        table.tinyInteger('tiny');
        table.uuid('public_id');
        table.ulid('sort_key');
        table.decimal('price', 12, 4);
        table.float('ratio');
        table.double('wide');
        table.boolean('active');
        table.datetime('at', 3);
        table.timestamp('stamped');
        table.json('plain');
        table.jsonb('structured');
        table.binary('bytes');
        table.longText('story');
        table.enum('status', ['draft', 'live']);
      })
    );

    expect(statement).toBe(
      'CREATE TABLE "row" ("big" BIGINT NOT NULL, "int" INTEGER NOT NULL, "small" SMALLINT NOT NULL, ' +
        '"tiny" SMALLINT NOT NULL, "public_id" UUID NOT NULL, "sort_key" VARCHAR(26) NOT NULL, ' +
        '"price" DECIMAL(12, 4) NOT NULL, "ratio" REAL NOT NULL, "wide" DOUBLE PRECISION NOT NULL, ' +
        '"active" BOOLEAN NOT NULL, "at" TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL, "stamped" TIMESTAMP WITHOUT TIME ZONE NOT NULL, ' +
        '"plain" JSON NOT NULL, "structured" JSONB NOT NULL, "bytes" BYTEA NOT NULL, "story" TEXT NOT NULL, ' +
        '"status" VARCHAR(255) NOT NULL)'
    );
  });

  it('emits indexes and foreign keys as separate statements', () => {
    const statements = grammar.compileCreate(
      createBlueprint('posts', (table) => {
        table.id();
        table.foreignId('user_id').constrained().cascadeOnDelete().restrictOnUpdate();
        table.string('slug');
        table.unique('slug');
        table.index(['user_id', 'slug']);
      })
    );

    expect(statements).toEqual([
      'CREATE TABLE "posts" ("id" BIGSERIAL NOT NULL, "user_id" BIGINT NOT NULL, "slug" VARCHAR(255) NOT NULL, PRIMARY KEY ("id"))',
      'CREATE UNIQUE INDEX "posts_slug_unique" ON "posts" ("slug")',
      'CREATE INDEX "posts_user_id_slug_index" ON "posts" ("user_id", "slug")',
      'ALTER TABLE "posts" ADD CONSTRAINT "posts_user_id_foreign" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ' +
        'ON DELETE CASCADE ON UPDATE RESTRICT',
    ]);
  });
});

describe('PostgresSchemaGrammar defaults', () => {
  it('doubles quotes inside a string default', () => {
    expect(
      grammar.compileCreate(
        createBlueprint('products', (table) => {
          table.string('nickname').default("O'Brien");
        })
      )
    ).toEqual([`CREATE TABLE "products" ("nickname" VARCHAR(255) NOT NULL DEFAULT 'O''Brien')`]);
  });

  it('uses boolean literals and passes wrapped SQL through', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('flags', (table) => {
        table.boolean('active').default(true);
        table.timestamp('created_at').default(raw('CURRENT_TIMESTAMP'));
      })
    );

    expect(statement).toBe(
      'CREATE TABLE "flags" ("active" BOOLEAN NOT NULL DEFAULT TRUE, "created_at" TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP)'
    );
  });
});

describe('PostgresSchemaGrammar alter table', () => {
  it('drops several columns in one statement', () => {
    expect(
      grammar.compileAlter(
        alterBlueprint('users', (table) => {
          table.dropColumn(['name', 'email']);
        })
      )
    ).toEqual(['ALTER TABLE "users" DROP COLUMN "name", DROP COLUMN "email"']);
  });

  it('drops indexes, keys and constraints by name or columns', () => {
    expect(
      grammar.compileAlter(
        alterBlueprint('users', (table) => {
          table.dropIndex('users_name_index');
          table.dropUnique(['email']);
          table.dropPrimary();
          table.dropForeign(['user_id']);
        })
      )
    ).toEqual([
      'DROP INDEX IF EXISTS "users_name_index"',
      'DROP INDEX IF EXISTS "users_email_unique"',
      'ALTER TABLE "users" DROP CONSTRAINT "users_pkey"',
      'ALTER TABLE "users" DROP CONSTRAINT "users_user_id_foreign"',
    ]);
  });

  it('renames an index and a column', () => {
    expect(
      grammar.compileAlter(
        alterBlueprint('users', (table) => {
          table.renameIndex('users_email_index', 'users_handle_index');
          table.renameColumn('name', 'full_name');
        })
      )
    ).toEqual([
      'ALTER INDEX "users_email_index" RENAME TO "users_handle_index"',
      'ALTER TABLE "users" RENAME COLUMN "name" TO "full_name"',
    ]);
  });

  it('redefines a column in place', () => {
    const blueprint = new Blueprint('users');
    blueprint.string('name', 100).nullable().default('anon').change();

    expect(grammar.compileAlter(blueprint)).toEqual([
      'ALTER TABLE "users" ALTER COLUMN "name" TYPE VARCHAR(100)',
      'ALTER TABLE "users" ALTER COLUMN "name" DROP NOT NULL',
      `ALTER TABLE "users" ALTER COLUMN "name" SET DEFAULT 'anon'`,
    ]);
  });

  it('refuses to turn an existing column into a counter', () => {
    const blueprint = new Blueprint('users');
    blueprint.increments('id').change();

    expect(() => grammar.compileAlter(blueprint)).toThrow(/auto-incrementing/);
  });
});

describe('PostgresSchemaGrammar introspection', () => {
  it('asks the catalog for tables and columns', () => {
    expect(grammar.compileHasTable('users')).toBe(
      'SELECT "tablename" AS "name" FROM "pg_tables" ' +
        `WHERE "schemaname" NOT IN ('pg_catalog', 'information_schema') AND "tablename" = 'users'`
    );

    expect(grammar.compileColumnListing('users')).toBe(
      'SELECT "column_name" AS "name" FROM "information_schema"."columns" ' +
        `WHERE "table_schema" = current_schema() AND "table_name" = 'users'`
    );
  });
});

describe('PostgresSchemaGrammar capabilities', () => {
  it('has no session switch for foreign keys', () => {
    expect(grammar.compileDisableForeignKeyConstraints()).toBe('');
    expect(grammar.compileEnableForeignKeyConstraints()).toBe('');
  });

  it('keeps DDL inside a transaction', () => {
    expect(grammar.supportsSchemaTransactions()).toBe(true);
  });

  it('wraps identifiers the PostgreSQL way', () => {
    expect(grammar.wrapTable('users')).toBe('"users"');
    expect(grammar.compileDropTable('users')).toBe('DROP TABLE "users" CASCADE');
    expect(grammar.compileDropTableIfExists('users')).toBe('DROP TABLE IF EXISTS "users" CASCADE');
  });
});

describe('PostgresSchemaGrammar vectors', () => {
  it('sizes vector columns and keeps the unbounded form bare', () => {
    expect(
      grammar.compileCreate(
        createBlueprint('posts', (table) => {
          table.id();
          table.vector('embedding', 3);
          table.vector('open_embedding').nullable();
        })
      )
    ).toEqual([
      'CREATE TABLE "posts" ("id" BIGSERIAL NOT NULL, "embedding" VECTOR(3) NOT NULL, "open_embedding" VECTOR, PRIMARY KEY ("id"))',
    ]);
  });

  it('rejects a non-numeric dimension instead of interpolating it', () => {
    expect(() =>
      grammar.compileCreate(
        createBlueprint('posts', (table) => {
          table.vector('embedding', '3) ; DROP TABLE users; --' as any);
        })
      )
    ).toThrow(/Invalid dimensions/);

    expect(() =>
      grammar.compileCreate(
        createBlueprint('posts', (table) => {
          table.vector('embedding', 0);
        })
      )
    ).toThrow(/at least one dimension/);
  });

  it('creates an HNSW index over the cosine operator class', () => {
    const statements = grammar.compileCreate(
      createBlueprint('posts', (table) => {
        table.id();
        table.vector('embedding', 1536);
        table.vectorIndex('embedding');
        table.vectorIndex('embedding', 'posts_embedding_hnsw');
      })
    );

    expect(statements).toEqual([
      'CREATE TABLE "posts" ("id" BIGSERIAL NOT NULL, "embedding" VECTOR(1536) NOT NULL, PRIMARY KEY ("id"))',
      'CREATE INDEX "posts_embedding_vector_index" ON "posts" USING HNSW ("embedding" vector_cosine_ops)',
      'CREATE INDEX "posts_embedding_hnsw" ON "posts" USING HNSW ("embedding" vector_cosine_ops)',
    ]);
  });

  it('drops vector indexes by columns or by name', () => {
    expect(
      grammar.compileAlter(
        alterBlueprint('posts', (table) => {
          table.dropVectorIndex(['embedding']);
          table.dropVectorIndex('custom_vector_index');
        })
      )
    ).toEqual(['DROP INDEX IF EXISTS "posts_embedding_vector_index"', 'DROP INDEX IF EXISTS "custom_vector_index"']);
  });

  it('refuses to drop a vector index without a name or columns', () => {
    expect(() => grammar.compileAlter(alterBlueprint('posts', (table) => table.dropVectorIndex([])))).toThrow(
      /without a key name or the columns/
    );
  });

  it('installs pgvector with CREATE EXTENSION IF NOT EXISTS', () => {
    expect(grammar.compileCreateExtension('vector')).toBe('CREATE EXTENSION IF NOT EXISTS "vector"');
    expect(grammar.compileCreateExtension('vector', 'public')).toBe(
      'CREATE EXTENSION IF NOT EXISTS "vector" SCHEMA "public"'
    );
  });

  it('refuses unsafe extension and schema names instead of interpolating them', () => {
    expect(() => grammar.compileCreateExtension('vector; DROP TABLE users--')).toThrow(/Unsupported identifier/);
    expect(() => grammar.compileCreateExtension('vector', 'public"x')).toThrow(/Unsupported identifier/);
  });
});

describe('PostgresSchemaGrammar column types', () => {
  it('maps the everyday types onto native spellings', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('row', (table) => {
        table.char('code', 8);
        table.tinyText('note');
        table.mediumInteger('mid');
        table.unsignedMediumInteger('mid_unsigned');
        table.unsignedInteger('plain_unsigned');
        table.year('made');
        table.ipAddress('visitor');
        table.macAddress('device');
      })
    );

    expect(statement).toBe(
      'CREATE TABLE "row" ("code" CHAR(8) NOT NULL, "note" VARCHAR(255) NOT NULL, "mid" INTEGER NOT NULL, ' +
        '"mid_unsigned" INTEGER NOT NULL, "plain_unsigned" INTEGER NOT NULL, "made" INTEGER NOT NULL, ' +
        '"visitor" INET NOT NULL, "device" MACADDR NOT NULL)'
    );
  });

  it('makes the small counter columns serial primary keys', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('row', (table) => {
        table.tinyIncrements('tiny_id');
        table.smallIncrements('small_id');
        table.mediumIncrements('medium_id');
      })
    );

    expect(statement).toBe(
      'CREATE TABLE "row" ("tiny_id" SMALLSERIAL NOT NULL, "small_id" SMALLSERIAL NOT NULL, ' +
        '"medium_id" SERIAL NOT NULL, PRIMARY KEY ("tiny_id", "small_id", "medium_id"))'
    );
  });

  it('keeps the time zone in the temporal spellings', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('events', (table) => {
        table.time('plain', 3);
        table.timeTz('zoned');
        table.timestampTz('stamp', 6);
        table.dateTimeTz('moment');
      })
    );

    expect(statement).toBe(
      'CREATE TABLE "events" ("plain" TIME(3) WITHOUT TIME ZONE NOT NULL, "zoned" TIME WITH TIME ZONE NOT NULL, ' +
        '"stamp" TIMESTAMP(6) WITH TIME ZONE NOT NULL, "moment" TIMESTAMP WITH TIME ZONE NOT NULL)'
    );
  });

  it('spells PostGIS types with their subtype and SRID', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('places', (table) => {
        table.geometry('loc');
        table.geometry('point_loc', 'point', 4326);
        table.geography('area', 'polygon');
      })
    );

    expect(statement).toBe(
      'CREATE TABLE "places" ("loc" GEOMETRY NOT NULL, "point_loc" GEOMETRY(point,4326) NOT NULL, ' +
        '"area" GEOGRAPHY(polygon,4326) NOT NULL)'
    );
  });

  it('passes a raw column definition through verbatim', () => {
    expect(
      grammar.compileCreate(
        createBlueprint('items', (table) => {
          table.rawColumn('score', 'NUMERIC(5, 2) DEFAULT 0');
        })
      )
    ).toEqual(['CREATE TABLE "items" ("score" NUMERIC(5, 2) DEFAULT 0 NOT NULL)']);
  });

  it('refuses the MySQL-only set and the computed shorthand', () => {
    expect(() =>
      grammar.compileCreate(
        createBlueprint('row', (table) => {
          table.set('flags', ['a']);
        })
      )
    ).toThrow(/does not support the column type \[set\]/);

    expect(() =>
      grammar.compileCreate(
        createBlueprint('row', (table) => {
          table.computed('size', 'width * height');
        })
      )
    ).toThrow(/does not support the computed type/);
  });
});

describe('PostgresSchemaGrammar column modifiers', () => {
  it('places collation after the type and generated clauses after the default', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('orders', (table) => {
        table.string('code').collation('C').default('x');
        table.integer('quantity').default(1);
        table.integer('total').storedAs('quantity * 2');
        table.integer('half').virtualAs('quantity / 2');
        table.integer('counter').generatedAs();
        table.integer('always_counter').generatedAs('START WITH 100', true);
      })
    );

    expect(statement).toBe(
      'CREATE TABLE "orders" (' +
        `"code" VARCHAR(255) COLLATE "C" NOT NULL DEFAULT 'x', ` +
        '"quantity" INTEGER NOT NULL DEFAULT 1, ' +
        '"total" INTEGER NOT NULL GENERATED ALWAYS AS (quantity * 2) STORED, ' +
        '"half" INTEGER NOT NULL GENERATED ALWAYS AS (quantity / 2) VIRTUAL, ' +
        '"counter" INTEGER NOT NULL GENERATED BY DEFAULT AS IDENTITY, ' +
        '"always_counter" INTEGER NOT NULL GENERATED ALWAYS AS IDENTITY (START WITH 100))'
    );
  });

  it('stores comments as statements of their own after the table', () => {
    const statements = grammar.compileCreate(
      createBlueprint('users', (table) => {
        table.id();
        table.string('email').comment('contact');
        table.index('email');
      })
    );

    expect(statements).toEqual([
      'CREATE TABLE "users" ("id" BIGSERIAL NOT NULL, "email" VARCHAR(255) NOT NULL, PRIMARY KEY ("id"))',
      'CREATE INDEX "users_email_index" ON "users" ("email")',
      `COMMENT ON COLUMN "users"."email" IS 'contact'`,
    ]);
  });

  it('re-issues the comment when a changed column carries one', () => {
    const blueprint = new Blueprint('users');
    const name = blueprint.string('name');
    name.comment('shown');
    name.change();

    expect(grammar.compileAlter(blueprint)).toEqual([
      'ALTER TABLE "users" ALTER COLUMN "name" TYPE VARCHAR(255)',
      'ALTER TABLE "users" ALTER COLUMN "name" SET NOT NULL',
      `COMMENT ON COLUMN "users"."name" IS 'shown'`,
    ]);
  });

  it('carries the collation into a column type change', () => {
    const blueprint = new Blueprint('users');
    blueprint.string('name', 100).collation('C').change();

    expect(grammar.compileAlter(blueprint)[0]).toBe(
      'ALTER TABLE "users" ALTER COLUMN "name" TYPE VARCHAR(100) COLLATE "C"'
    );
  });
});

describe('PostgresSchemaGrammar index commands', () => {
  it('compiles full-text as a GIN index over to_tsvector and spatial as GiST', () => {
    const statements = grammar.compileCreate(
      createBlueprint('posts', (table) => {
        table.id();
        table.text('title');
        table.text('body');
        table.geometry('point');
        table.fullText(['title', 'body']);
        table.spatialIndex('point', 'posts_point_rtree');
      })
    );

    expect(statements.slice(1)).toEqual([
      'CREATE INDEX "posts_title_body_fulltext" ON "posts" USING GIN ((TO_TSVECTOR(\'english\', "title") || TO_TSVECTOR(\'english\', "body")))',
      'CREATE INDEX "posts_point_rtree" ON "posts" USING GIST ("point")',
    ]);
  });

  it('drops full-text and spatial keys with the index', () => {
    expect(
      grammar.compileAlter(
        alterBlueprint('posts', (table) => {
          table.dropFullText(['body']);
          table.dropSpatialIndex(['point']);
        })
      )
    ).toEqual(['DROP INDEX IF EXISTS "posts_body_fulltext"', 'DROP INDEX IF EXISTS "posts_point_spatial"']);
  });

  it('creates an index over a raw expression under its explicit name', () => {
    const statements = grammar.compileCreate(
      createBlueprint('users', (table) => {
        table.string('email');
        table.rawIndex('LOWER("email")', 'users_email_lower_index');
      })
    );

    expect(statements[1]).toBe('CREATE INDEX "users_email_lower_index" ON "users" (LOWER("email"))');
  });
});

describe('PostgresSchemaGrammar morphs, identifiers and table operations', () => {
  it('indexes the polymorphic pairs it declares', () => {
    const statements = grammar.compileCreate(
      createBlueprint('comments', (table) => {
        table.id();
        table.uuidMorphs('subject');
        table.nullableUlidMorphs('author');
      })
    );

    expect(statements[0]).toBe(
      'CREATE TABLE "comments" ("id" BIGSERIAL NOT NULL, "subject_type" VARCHAR(255) NOT NULL, ' +
        '"subject_id" UUID NOT NULL, "author_type" VARCHAR(255), "author_id" VARCHAR(26), PRIMARY KEY ("id"))'
    );
    expect(statements.slice(1)).toEqual([
      'CREATE INDEX "comments_subject_type_subject_id_index" ON "comments" ("subject_type", "subject_id")',
      'CREATE INDEX "comments_author_type_author_id_index" ON "comments" ("author_type", "author_id")',
    ]);
  });

  it('drops the constraint before the column of a constrained foreign id', () => {
    expect(
      grammar.compileAlter(
        alterBlueprint('posts', (table) => {
          table.dropConstrainedForeignId('user_id');
        })
      )
    ).toEqual([
      'ALTER TABLE "posts" DROP CONSTRAINT "posts_user_id_foreign"',
      'ALTER TABLE "posts" DROP COLUMN "user_id"',
    ]);
  });

  it('creates temporary tables like every dialect that can', () => {
    expect(
      grammar.compileCreate(
        createBlueprint('scratch', (table) => {
          table.id();
          table.temporary();
        })
      )
    ).toEqual(['CREATE TEMPORARY TABLE "scratch" ("id" BIGSERIAL NOT NULL, PRIMARY KEY ("id"))']);
  });

  it('renames and drops through blueprint commands', () => {
    const blueprint = new Blueprint('scratch');
    blueprint.rename('archive');
    blueprint.drop();

    expect(grammar.compileAlter(blueprint)).toEqual([
      'ALTER TABLE "scratch" RENAME TO "archive"',
      'DROP TABLE "scratch" CASCADE',
    ]);
  });
});
