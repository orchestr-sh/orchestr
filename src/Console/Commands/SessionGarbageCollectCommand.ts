/**
 * SessionGarbageCollectCommand
 *
 * Run the session garbage collector explicitly - the deterministic counterpart
 * to the write lottery that prunes expired rows as sessions are saved. Both go
 * through the store's single `gc()` method, so a scheduled run and a lottery hit
 * can never disagree about what "expired" means.
 * Mirrors Laravel's `php artisan session:garbage-collect`.
 */

import type { Store } from '@/Session/Contracts/Store';
import type { SessionManager } from '@/Session/SessionManager';
import { Command, CommandOptions } from '@/Console/Command';
import { Application } from '@/Foundation/Application';

export class SessionGarbageCollectCommand extends Command {
  signature = 'session:garbage-collect';
  description = 'Run the session garbage collector';

  constructor(protected app: Application) {
    super();
  }

  async handle(_args: string[], _options: CommandOptions): Promise<void> {
    let manager: SessionManager;
    let store: Store;

    try {
      manager = this.app.make<SessionManager>('session');
      store = manager.store();
    } catch (error) {
      this.error(`Cannot run the session garbage collector: ${(error as Error).message}`);
      return;
    }

    if (typeof store.gc !== 'function') {
      this.error(`The [${manager.getDefaultDriver()}] session driver has no garbage collector to run.`);
      return;
    }

    try {
      const removed = await store.gc(manager.config.lifetime * 60);

      this.info(`Session garbage collector ran successfully. Pruned ${removed} expired session(s).`);
    } catch (error) {
      this.error(`Failed to collect session garbage: ${(error as Error).message}`);
    }
  }
}
