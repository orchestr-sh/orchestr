/**
 * Batch repository resolution
 *
 * One entry point the dispatcher, the worker and console commands share to
 * reach the application's {@link BatchRepository}:
 *
 * 1. An explicit `bus.batch.repository` container binding always wins, so
 *    applications (and tests) can bind their own storage.
 * 2. Otherwise the configured `queue.batching` connection is used: a
 *    {@link DatabaseBatchRepository} over `queue.batching.database` /
 *    `queue.batching.table` when both a batching config and a `db` service
 *    exist - mirroring Laravel's `BatchConfiguration`.
 * 3. With nothing configured, batches still work through the process-local
 *    {@link InMemoryBatchRepository} instead of throwing.
 *
 * The resolved repository is memoized on the container so every component of
 * one application shares the same record store.
 */

import type { DatabaseManager } from '@/Database/DatabaseManager';
import type { Application } from '@/Foundation/Application';
import type { QueueManager } from '@/Queue/QueueManager';
import type { BatchRepository } from './BatchRepository';
import { BatchFactory } from './BatchFactory';
import { DatabaseBatchRepository } from './DatabaseBatchRepository';
import { InMemoryBatchRepository } from './InMemoryBatchRepository';

/** Container binding for the shared batch repository */
export const BATCH_REPOSITORY = 'bus.batch.repository';

/** Laravel: queue.batching defaults - the default db connection, job_batches */
const DEFAULT_BATCHES_TABLE = 'job_batches';

/**
 * Read `queue.batching` from whichever configuration surface the application
 * exposes (config service first, then the live QueueManager, since a faked
 * queue service may not answer getConfig()).
 */
function readBatchingConfig(app: Application): { database?: string; table?: string } | null {
  if (app.bound('config')) {
    try {
      const config = app.make<any>('config');
      const queue = typeof config?.get === 'function' ? config.get('queue') : config?.items?.queue;

      if (queue?.batching) {
        return normalizeBatchingConfig(queue.batching);
      }
    } catch {
      // Config service not resolvable in this context
    }
  }

  if (app.bound('queue')) {
    try {
      const manager = app.make<QueueManager>('queue');
      const batching = manager.getConfig?.()?.batching;

      if (batching) {
        return normalizeBatchingConfig(batching);
      }
    } catch {
      // Queue service (possibly a fake) does not expose its configuration
    }
  }

  return null;
}

function normalizeBatchingConfig(batching: any): { database?: string; table?: string } | null {
  if (typeof batching === 'string') {
    return { table: batching };
  }

  if (batching && typeof batching === 'object') {
    return { database: batching.database, table: batching.table };
  }

  return null;
}

/**
 * Build the repository described by the application's configuration, without
 * binding it anywhere (fresh instances for independent processes/tests).
 */
export function makeBatchRepository(app: Application): BatchRepository {
  const factory = new BatchFactory(app);
  const batching = readBatchingConfig(app);

  if (batching && app.bound('db')) {
    try {
      const db = app.make<DatabaseManager>('db');
      const connection = db.connection(batching.database || undefined);

      return new DatabaseBatchRepository(factory, connection, batching.table || DEFAULT_BATCHES_TABLE);
    } catch {
      // Database service not bootable: fall back to process-local storage
    }
  }

  return new InMemoryBatchRepository(factory);
}

/**
 * Resolve (and memoize) the application's batch repository.
 */
export function resolveBatchRepository(app: Application): BatchRepository {
  if (app.bound(BATCH_REPOSITORY)) {
    return app.make<BatchRepository>(BATCH_REPOSITORY);
  }

  const repository = makeBatchRepository(app);
  app.instance(BATCH_REPOSITORY, repository);

  return repository;
}
