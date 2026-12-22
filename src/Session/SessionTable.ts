/**
 * Session table definition
 *
 * The schema the `database` session driver stores its rows in, in one place:
 * the `session:table` generator writes it out as a migration, applications can
 * hand it to `Schema.create()` themselves, and the driver's tests build their
 * SQLite fixture from it - so the columns the store reads and writes and the
 * columns the framework ships can never drift apart.
 *
 * Mirrors Laravel's default `create_sessions_table` migration and
 * `Illuminate\Session\Console\SessionTableCommand`.
 */

import type { Blueprint } from '@/Database/Migrations/Blueprint';

/**
 * The table the database driver writes to unless configured otherwise
 * Laravel: config('session.table')
 */
export const SESSIONS_TABLE = 'sessions';

/**
 * User agents are stored truncated, like Laravel's `mb_substr(..., 0, 500)`
 */
export const SESSION_USER_AGENT_LIMIT = 500;

/**
 * Describe the sessions table on a blueprint: the session ID as primary key,
 * a nullable indexed user reference, the request's origin, the encoded
 * payload and an indexed activity stamp - the index being what makes
 * pruning expired rows a cheap range scan.
 */
export function defineSessionsTable(table: Blueprint): void {
  table.string('id').primary();
  table.foreignId('user_id').nullable().index();
  table.string('ip_address', 45).nullable();
  table.text('user_agent').nullable();
  table.longText('payload');
  table.integer('last_activity').index();
}

/**
 * The migration source `session:table` writes, matching Laravel's stub column
 * for column and `dropIfExists` on the way down.
 */
export function sessionsMigrationStub(): string {
  return `import { Migration } from '@orchestr-sh/orchestr';
import type { SchemaBuilder } from '@orchestr-sh/orchestr';

export default class CreateSessionsTable extends Migration {
  async up(schema: SchemaBuilder): Promise<void> {
    await schema.create('sessions', (table) => {
      table.string('id').primary();
      table.foreignId('user_id').nullable().index();
      table.string('ip_address', 45).nullable();
      table.text('user_agent').nullable();
      table.longText('payload');
      table.integer('last_activity').index();
    });
  }

  async down(schema: SchemaBuilder): Promise<void> {
    await schema.dropIfExists('sessions');
  }
}
`;
}
