/**
 * SessionTableCommand
 *
 * Create a migration for the session database table.
 * Mirrors Laravel's `php artisan session:table`.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { Command, CommandOptions } from '@/Console/Command';
import { Application } from '@/Foundation/Application';
import { sessionsMigrationStub } from '@/Session/SessionTable';

export class SessionTableCommand extends Command {
  signature = 'session:table';
  description = 'Create a migration for the session database table';

  constructor(protected app: Application) {
    super();
  }

  async handle(_args: string[], options: CommandOptions): Promise<void> {
    const migrationsPath = (options.path as string) || this.app.databasePath('migrations');
    await fs.mkdir(migrationsPath, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const fileName = `${timestamp}_create_sessions_table.ts`;
    const filePath = path.join(migrationsPath, fileName);

    await fs.writeFile(filePath, sessionsMigrationStub());

    this.info(`Migration created successfully: ${filePath}`);
    this.comment('Run "npx orchestr migrate" to create the table.');
  }
}
