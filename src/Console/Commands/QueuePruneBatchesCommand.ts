/**
 * QueuePruneBatchesCommand
 *
 * Prune stale entries from the batches database through the configured
 * `queue.batching` repository (ticket 057): finished batches past the cutoff,
 * optionally plus unfinished and cancelled records.
 * Mirrors Laravel's `php artisan queue:prune-batches`.
 */

import { resolveBatchRepository } from '@/Bus/BatchRepositoryResolver';
import { Command, CommandOptions } from '@/Console/Command';
import { Application } from '@/Foundation/Application';

export class QueuePruneBatchesCommand extends Command {
  signature = 'queue:prune-batches';
  description = 'Prune stale entries from the batches database';

  constructor(protected app: Application) {
    super();
  }

  async handle(_args: string[], options: CommandOptions): Promise<void> {
    const hours = Number(options.hours) || 24;
    const unfinished = options.unfinished === true || options.unfinished === 'true';
    const cancelled = options.cancelled === true || options.cancelled === 'true';
    const before = new Date(Date.now() - hours * 60 * 60 * 1000);

    try {
      const repository = resolveBatchRepository(this.app);

      let deleted = await repository.prune(before);

      if (unfinished) {
        deleted += await repository.pruneUnfinished(before);
      }

      if (cancelled) {
        deleted += await repository.pruneCancelled(before);
      }

      this.info(`Pruned ${deleted} batch(es) older than ${hours} hour(s).`);
    } catch (error) {
      this.error(`Failed to prune batches: ${(error as Error).message}`);
    }
  }
}
