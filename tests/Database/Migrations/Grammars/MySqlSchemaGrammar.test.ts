/**
 * MySQL schema grammar
 *
 * Compile-only checks for the MySQL dialect: backtick identifiers, the counter
 * spelled inside the column definition, keys addressed through `ALTER TABLE`,
 * and the session switch that lets a table be dropped out of order.
 */

import { describe, expect, it } from 'vitest';
import { Blueprint } from '@/Database/Migrations/Blueprint';
import { MySqlSchemaGrammar } from '@/Database/Migrations/Grammars';
import { raw } from '@/Database/Query/Expression';

const grammar = new MySqlSchemaGrammar();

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

describe('MySqlSchemaGrammar create table', () => {
  it('makes id() an auto-incrementing primary key', () => {
    expect(
      grammar.compileCreate(
        createBlueprint('users', (table) => {
          table.id();
        })
      )
    ).toEqual(['CREATE TABLE `users` (`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, PRIMARY KEY (`id`))']);
  });

  it('makes increments() an auto-incrementing primary key', () => {
    expect(
      grammar.compileCreate(
        createBlueprint('votes', (table) => {
          table.increments('vote_id');
        })
      )
    ).toEqual(['CREATE TABLE `votes` (`vote_id` INT UNSIGNED NOT NULL AUTO_INCREMENT, PRIMARY KEY (`vote_id`))']);
  });

  it('maps the native types, including the fixed-width identifiers', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('row', (table) => {
        table.bigInteger('signed');
        table.bigInteger('unsigned').unsigned();
        table.uuid('public_id');
        table.ulid('sort_key');
        table.boolean('active');
        table.enum('status', ["it's", 'live']);
        table.decimal('price', 12, 4);
        table.float('ratio');
        table.mediumText('body');
      })
    );

    expect(statement).toBe(
      'CREATE TABLE `row` (`signed` BIGINT NOT NULL, `unsigned` BIGINT UNSIGNED NOT NULL, ' +
        '`public_id` CHAR(36) NOT NULL, `sort_key` CHAR(26) NOT NULL, `active` TINYINT(1) NOT NULL, ' +
        "`status` ENUM('it\\'s', 'live') NOT NULL, `price` DECIMAL(12, 4) NOT NULL, " +
        '`ratio` FLOAT NOT NULL, `body` MEDIUMTEXT NOT NULL)'
    );
  });

  it('honours column placement, which only MySQL understands', () => {
    expect(
      grammar.compileAlter(
        alterBlueprint('users', (table) => {
          table.string('handle').first();
          table.integer('votes').after('handle');
        })
      )
    ).toEqual([
      'ALTER TABLE `users` ADD COLUMN `handle` VARCHAR(255) NOT NULL FIRST',
      'ALTER TABLE `users` ADD COLUMN `votes` INT NOT NULL AFTER `handle`',
    ]);
  });

  it('attaches foreign keys after the table exists', () => {
    const statements = grammar.compileCreate(
      createBlueprint('posts', (table) => {
        table.id();
        table.foreignId('user_id').constrained().cascadeOnDelete();
      })
    );

    expect(statements).toEqual([
      'CREATE TABLE `posts` (`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, `user_id` BIGINT UNSIGNED NOT NULL, PRIMARY KEY (`id`))',
      'ALTER TABLE `posts` ADD CONSTRAINT `posts_user_id_foreign` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE',
    ]);
  });

  it('rejects an unknown referential action instead of emitting it', () => {
    const blueprint = createBlueprint('posts', (table) => {
      table.foreignId('user_id').constrained();
    });

    (blueprint.foreignKeys[0] as any).onDeleteAction = 'cascade; DROP TABLE users';

    expect(() => grammar.compileCreate(blueprint)).toThrow(/Unsupported foreign key action/);
  });
});

describe('MySqlSchemaGrammar defaults', () => {
  it('escapes quotes and backslashes in a string default', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('products', (table) => {
        table.string('label').default("O'Brien\\");
      })
    );

    expect(statement).toBe(`CREATE TABLE \`products\` (\`label\` VARCHAR(255) NOT NULL DEFAULT 'O\\'Brien\\\\')`);
  });

  it('renders booleans as integers and passes wrapped SQL through', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('flags', (table) => {
        table.boolean('active').default(false);
        table.timestamp('created_at').default(raw('CURRENT_TIMESTAMP'));
      })
    );

    expect(statement).toBe(
      'CREATE TABLE `flags` (`active` TINYINT(1) NOT NULL DEFAULT 0, `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)'
    );
  });
});

describe('MySqlSchemaGrammar alter table', () => {
  it('addresses keys through the table', () => {
    expect(
      grammar.compileAlter(
        alterBlueprint('users', (table) => {
          table.dropIndex(['name']);
          table.dropUnique('users_email_unique');
          table.dropPrimary();
          table.dropForeign(['user_id']);
          table.renameIndex('users_name_index', 'users_handle_index');
        })
      )
    ).toEqual([
      'ALTER TABLE `users` DROP INDEX `users_name_index`',
      'ALTER TABLE `users` DROP INDEX `users_email_unique`',
      'ALTER TABLE `users` DROP PRIMARY KEY',
      'ALTER TABLE `users` DROP FOREIGN KEY `users_user_id_foreign`',
      'ALTER TABLE `users` RENAME INDEX `users_name_index` TO `users_handle_index`',
    ]);
  });

  it('drops timestamps and soft deletes', () => {
    expect(
      grammar.compileAlter(
        alterBlueprint('users', (table) => {
          table.dropTimestamps();
          table.dropSoftDeletes('archived_at');
        })
      )
    ).toEqual([
      'ALTER TABLE `users` DROP COLUMN `created_at`, DROP COLUMN `updated_at`',
      'ALTER TABLE `users` DROP COLUMN `archived_at`',
    ]);
  });

  it('redefines a column in place with MODIFY, carrying its modifiers', () => {
    const blueprint = new Blueprint('users');
    blueprint.string('name', 100).nullable().comment('display name').after('email').change();

    expect(grammar.compileAlter(blueprint)).toEqual([
      "ALTER TABLE `users` MODIFY `name` VARCHAR(100) COMMENT 'display name' AFTER `email`",
    ]);
  });
});

describe('MySqlSchemaGrammar introspection', () => {
  it('scopes the catalog lookup to the current database', () => {
    expect(grammar.compileHasTable('users')).toBe(
      'SELECT `TABLE_NAME` AS `name` FROM `information_schema`.`TABLES` ' +
        "WHERE `TABLE_SCHEMA` = DATABASE() AND `TABLE_NAME` = 'users'"
    );

    expect(grammar.compileColumnListing('users')).toBe(
      'SELECT `COLUMN_NAME` AS `name` FROM `information_schema`.`COLUMNS` ' +
        "WHERE `TABLE_SCHEMA` = DATABASE() AND `TABLE_NAME` = 'users'"
    );
  });
});

describe('MySqlSchemaGrammar capabilities', () => {
  it('toggles constraint checking for the session', () => {
    expect(grammar.compileDisableForeignKeyConstraints()).toBe('SET FOREIGN_KEY_CHECKS=0');
    expect(grammar.compileEnableForeignKeyConstraints()).toBe('SET FOREIGN_KEY_CHECKS=1');
  });

  it('commits DDL implicitly, so migrations are not wrapped in a transaction', () => {
    expect(grammar.supportsSchemaTransactions()).toBe(false);
  });
});

describe('MySqlSchemaGrammar vectors', () => {
  it('creates vector columns sized by their dimension count', () => {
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

  it('refuses vector indexes instead of emitting a plain index that cannot serve distance', () => {
    expect(() =>
      grammar.compileCreate(
        createBlueprint('posts', (table) => {
          table.vector('embedding', 1536);
          table.vectorIndex('embedding');
        })
      )
    ).toThrow(/does not support vector indexes/);
  });

  it('has no extension mechanism to install pgvector with', () => {
    expect(() => grammar.compileCreateExtension('vector')).toThrow(/Extensions are only supported by Postgres/);
  });
});

describe('MySqlSchemaGrammar column types', () => {
  it('maps the everyday width, unsigned and counter types', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('row', (table) => {
        table.char('code', 8);
        table.tinyText('note');
        table.mediumInteger('mid');
        table.unsignedMediumInteger('mid_unsigned');
        table.unsignedInteger('plain_unsigned');
        table.unsignedSmallInteger('small_unsigned');
        table.unsignedTinyInteger('tiny_unsigned');
        table.year('made');
        table.ipAddress('visitor');
        table.macAddress('device');
        table.set('flags', ['a', 'b']);
      })
    );

    expect(statement).toBe(
      'CREATE TABLE `row` (`code` CHAR(8) NOT NULL, `note` TINYTEXT NOT NULL, `mid` MEDIUMINT NOT NULL, ' +
        '`mid_unsigned` MEDIUMINT UNSIGNED NOT NULL, `plain_unsigned` INT UNSIGNED NOT NULL, ' +
        '`small_unsigned` SMALLINT UNSIGNED NOT NULL, `tiny_unsigned` TINYINT UNSIGNED NOT NULL, ' +
        "`made` YEAR NOT NULL, `visitor` VARCHAR(45) NOT NULL, `device` VARCHAR(17) NOT NULL, `flags` SET('a', 'b') NOT NULL)"
    );
  });

  it('makes the small counter columns auto-incrementing primary keys', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('row', (table) => {
        table.tinyIncrements('tiny_id');
        table.smallIncrements('small_id');
        table.mediumIncrements('medium_id');
      })
    );

    expect(statement).toBe(
      'CREATE TABLE `row` (`tiny_id` TINYINT UNSIGNED NOT NULL AUTO_INCREMENT, ' +
        '`small_id` SMALLINT UNSIGNED NOT NULL AUTO_INCREMENT, `medium_id` MEDIUMINT UNSIGNED NOT NULL AUTO_INCREMENT, ' +
        'PRIMARY KEY (`tiny_id`, `small_id`, `medium_id`))'
    );
  });

  it('folds the timezone variants onto the same MySQL types', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('events', (table) => {
        table.time('at_time', 3);
        table.timeTz('at_time_tz');
        table.timestampTz('stamp_tz');
        table.dateTimeTz('moment', 6);
      })
    );

    expect(statement).toBe(
      'CREATE TABLE `events` (`at_time` TIME(3) NOT NULL, `at_time_tz` TIME NOT NULL, ' +
        '`stamp_tz` TIMESTAMP NOT NULL, `moment` DATETIME(6) NOT NULL)'
    );
  });

  it('spells spatial columns with their subtype and SRID', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('places', (table) => {
        table.geometry('loc');
        table.geometry('point_loc', 'point', 4326);
        table.geography('area', 'polygon');
      })
    );

    expect(statement).toBe(
      'CREATE TABLE `places` (`loc` GEOMETRY NOT NULL, `point_loc` POINT SRID 4326 NOT NULL, ' +
        '`area` POLYGON SRID 4326 NOT NULL)'
    );
  });

  it('passes a raw column definition through verbatim', () => {
    expect(
      grammar.compileCreate(
        createBlueprint('items', (table) => {
          table.rawColumn('score', 'DECIMAL(5, 2) DEFAULT 0');
        })
      )
    ).toEqual(['CREATE TABLE `items` (`score` DECIMAL(5, 2) DEFAULT 0 NOT NULL)']);
  });

  it('refuses a computed column and names the modifiers that work instead', () => {
    expect(() =>
      grammar.compileCreate(
        createBlueprint('items', (table) => {
          table.computed('size', 'width * height');
        })
      )
    ).toThrow(/requires a type, see the virtualAs \/ storedAs modifiers/);
  });

  it('refuses a set without values instead of emitting an empty list', () => {
    expect(() =>
      grammar.compileCreate(
        createBlueprint('row', (table) => {
          table.set('flags', []);
        })
      )
    ).toThrow(/without any allowed values/);
  });
});

describe('MySqlSchemaGrammar column modifiers', () => {
  it('orders charset, collation, nullability, default, visibility, counter, comment and placement', () => {
    const [statement] = grammar.compileAlter(
      alterBlueprint('users', (table) => {
        table
          .string('handle', 60)
          .charset('utf8mb4')
          .collation('utf8mb4_unicode_ci')
          .nullable()
          .default('anon')
          .invisible()
          .comment('public name')
          .after('email');
      })
    );

    expect(statement).toBe(
      'ALTER TABLE `users` ADD COLUMN `handle` VARCHAR(60) CHARACTER SET utf8mb4 COLLATE `utf8mb4_unicode_ci` ' +
        "DEFAULT 'anon' INVISIBLE COMMENT 'public name' AFTER `email`"
    );
  });

  it('places the counter before the comment on an incrementing column', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('logs', (table) => {
        table.integer('seq', true, true).comment('ordering');
      })
    );

    expect(statement).toBe(
      "CREATE TABLE `logs` (`seq` INT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'ordering', PRIMARY KEY (`seq`))"
    );
  });

  it('compiles virtual and stored generated columns after the type', () => {
    const [statement] = grammar.compileCreate(
      createBlueprint('orders', (table) => {
        table.integer('quantity');
        table.decimal('total', 12, 2).storedAs('quantity * 2');
        table.string('sku_upper').nullable().virtualAs('UPPER(`sku`)');
      })
    );

    expect(statement).toBe(
      'CREATE TABLE `orders` (`quantity` INT NOT NULL, `total` DECIMAL(12, 2) AS (quantity * 2) STORED NOT NULL, ' +
        '`sku_upper` VARCHAR(255) AS (UPPER(`sku`)))'
    );
  });

  it('rejects a charset name that could carry SQL', () => {
    expect(() =>
      grammar.compileCreate(
        createBlueprint('users', (table) => {
          table.string('name').charset('utf8; DROP TABLE users; --');
        })
      )
    ).toThrow(/Invalid character set name/);
  });
});

describe('MySqlSchemaGrammar index commands', () => {
  it('adds full-text and spatial keys through the table', () => {
    const statements = grammar.compileCreate(
      createBlueprint('posts', (table) => {
        table.id();
        table.text('body');
        table.geometry('point');
        table.fullText('body');
        table.spatialIndex('point', 'posts_point_location');
      })
    );

    expect(statements.slice(1)).toEqual([
      'ALTER TABLE `posts` ADD FULLTEXT `posts_body_fulltext` (`body`)',
      'ALTER TABLE `posts` ADD SPATIAL INDEX `posts_point_location` (`point`)',
    ]);
  });

  it('drops full-text and spatial keys by columns or by name', () => {
    expect(
      grammar.compileAlter(
        alterBlueprint('posts', (table) => {
          table.dropFullText(['body']);
          table.dropSpatialIndex('custom_spatial');
        })
      )
    ).toEqual([
      'ALTER TABLE `posts` DROP INDEX `posts_body_fulltext`',
      'ALTER TABLE `posts` DROP INDEX `custom_spatial`',
    ]);
  });

  it('creates an index over a raw expression under its explicit name', () => {
    const statements = grammar.compileCreate(
      createBlueprint('users', (table) => {
        table.string('email');
        table.rawIndex('LOWER(`email`)', 'users_email_lower_index');
      })
    );

    expect(statements[1]).toBe('CREATE INDEX `users_email_lower_index` ON `users` (LOWER(`email`))');
  });
});

describe('MySqlSchemaGrammar morphs, identifiers and drop helpers', () => {
  it('indexes the polymorphic pair it declares', () => {
    const statements = grammar.compileCreate(
      createBlueprint('comments', (table) => {
        table.id();
        table.morphs('commentable');
      })
    );

    expect(statements).toEqual([
      'CREATE TABLE `comments` (`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, `commentable_type` VARCHAR(255) NOT NULL, ' +
        '`commentable_id` BIGINT UNSIGNED NOT NULL, PRIMARY KEY (`id`))',
      'CREATE INDEX `comments_commentable_type_commentable_id_index` ON `comments` (`commentable_type`, `commentable_id`)',
    ]);
  });

  it('sizes identifier columns for foreign keys', () => {
    const statements = grammar.compileCreate(
      createBlueprint('posts', (table) => {
        table.id();
        table.foreignUuid('author_uuid').constrained('users', 'uuid');
        table.foreignUlid('share_code').constrained('shares', 'code');
      })
    );

    expect(statements[0]).toContain('`author_uuid` CHAR(36) NOT NULL');
    expect(statements[0]).toContain('`share_code` CHAR(26) NOT NULL');
    expect(statements[1]).toBe(
      'ALTER TABLE `posts` ADD CONSTRAINT `posts_author_uuid_foreign` FOREIGN KEY (`author_uuid`) REFERENCES `users` (`uuid`)'
    );
    expect(statements[2]).toBe(
      'ALTER TABLE `posts` ADD CONSTRAINT `posts_share_code_foreign` FOREIGN KEY (`share_code`) REFERENCES `shares` (`code`)'
    );
  });

  it('drops morph pairs, tokens, timestamps and constrained foreign ids in order', () => {
    expect(
      grammar.compileAlter(
        alterBlueprint('comments', (table) => {
          table.dropMorphs('commentable');
          table.dropRememberToken();
          table.dropTimestampsTz();
          table.dropSoftDeletesTz();
          table.dropConstrainedForeignId('user_id');
        })
      )
    ).toEqual([
      'ALTER TABLE `comments` DROP INDEX `comments_commentable_type_commentable_id_index`',
      'ALTER TABLE `comments` DROP COLUMN `commentable_type`, DROP COLUMN `commentable_id`',
      'ALTER TABLE `comments` DROP COLUMN `remember_token`',
      'ALTER TABLE `comments` DROP COLUMN `created_at`, DROP COLUMN `updated_at`',
      'ALTER TABLE `comments` DROP COLUMN `deleted_at`',
      'ALTER TABLE `comments` DROP FOREIGN KEY `comments_user_id_foreign`',
      'ALTER TABLE `comments` DROP COLUMN `user_id`',
    ]);
  });
});

describe('MySqlSchemaGrammar table operations', () => {
  it('creates a temporary table with its charset, collation and engine', () => {
    const statements = grammar.compileCreate(
      createBlueprint('reports', (table) => {
        table.id();
        table.temporary();
        table.charset('utf8mb4');
        table.collation('utf8mb4_unicode_ci');
        table.engine('InnoDB');
      })
    );

    expect(statements[0]).toBe(
      'CREATE TEMPORARY TABLE `reports` (`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, PRIMARY KEY (`id`)) ' +
        'DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci ENGINE = InnoDB'
    );
  });

  it('renames, drops and conditionally drops through blueprint commands', () => {
    const rename = new Blueprint('reports');
    rename.rename('archive');

    const drop = new Blueprint('reports');
    drop.drop();

    const dropIfExists = new Blueprint('reports');
    dropIfExists.dropIfExists();

    expect(grammar.compileAlter(rename)).toEqual(['ALTER TABLE `reports` RENAME TO `archive`']);
    expect(grammar.compileAlter(drop)).toEqual(['DROP TABLE `reports`']);
    expect(grammar.compileAlter(dropIfExists)).toEqual(['DROP TABLE IF EXISTS `reports`']);
  });

  it('rejects an engine name that could carry SQL', () => {
    const reports = new Blueprint('reports');
    reports.engine('InnoDB; DROP TABLE users');
    reports.drop();

    expect(() => grammar.compileAlter(reports)).not.toThrow();

    const create = createBlueprint('reports', (table) => {
      table.id();
      table.engine('ndb; --');
    });

    expect(() => grammar.compileCreate(create)).toThrow(/Invalid storage engine name/);
  });
});
