/**
 * QueueServiceProvider
 *
 * Registers queue services into the container.
 * Mirrors Laravel's Illuminate\Queue\QueueServiceProvider.
 */

import { ServiceProvider } from '@/Foundation/ServiceProvider';
import type { QueueConfig, QueueConnectionConfig } from './QueueManager';
import { DatabaseDriver } from './Drivers/DatabaseDriver';
import { NullDriver } from './Drivers/NullDriver';
import { RedisDriver } from './Drivers/RedisDriver';
import { SyncDriver } from './Drivers/SyncDriver';
import { DatabaseFailedJobProvider } from './Failed/DatabaseFailedJobProvider';
import { QueueManager } from './QueueManager';
import { Worker } from './Workers/Worker';

export class QueueServiceProvider extends ServiceProvider {
  /**
   * Register queue services
   */
  register(): void {
    this.app.singleton('queue', () => {
      const config = this.getConfig();
      const manager = new QueueManager(config, this.app);

      // Register built-in drivers
      manager.registerDriver('sync', (driverConfig) => new SyncDriver(driverConfig, this.app));
      manager.registerDriver('database', (driverConfig) => new DatabaseDriver(driverConfig, this.app));
      manager.registerDriver('null', (driverConfig) => new NullDriver(driverConfig));
      // ioredis is an optional peer dependency; the driver only connects
      // (and therefore only requires ioredis) when a redis connection is used.
      // When the RedisServiceProvider registered the shared `redis` manager,
      // the driver runs through it (config.connection selects the named
      // Redis connection); otherwise it self-connects from its own config.
      manager.registerDriver('redis', (driverConfig) => new RedisDriver(this.withSharedRedis(driverConfig)));

      return manager;
    });

    this.app.singleton('queue.worker', () => {
      const manager = this.app.make<QueueManager>('queue');
      return new Worker(manager, this.app);
    });

    this.app.singleton('queue.failer', () => {
      const config = this.getConfig();
      const failedConfig = config.failed || { driver: 'database', table: 'failed_jobs' };

      return new DatabaseFailedJobProvider(this.app, {
        table: failedConfig.table || 'failed_jobs',
        database: failedConfig.database,
      });
    });
  }

  /**
   * Point a redis queue connection at the shared `redis` manager when the
   * RedisServiceProvider registered one (Laravel: RedisQueue receives the
   * Redis factory). An explicitly injected client or config-owned manager
   * entry is left untouched so isolated setups keep working.
   */
  protected withSharedRedis(config: QueueConnectionConfig): QueueConnectionConfig {
    if (config.client || (config as any).redis) {
      return config;
    }

    if (!this.app.bound('redis')) {
      return config;
    }

    try {
      return { ...config, redis: this.app.make('redis') };
    } catch {
      // Redis service not registered or not resolvable in this context
      return config;
    }
  }

  /**
   * Get the queue configuration
   */
  protected getConfig(): QueueConfig {
    try {
      const configService = this.app.make('config') as any;
      const queueConfig = configService?.items?.queue || configService?.get?.('queue');
      if (queueConfig) {
        return queueConfig;
      }
    } catch {
      // Config service not available
    }

    // Default configuration, mirroring Laravel's config/queue.php: the
    // redis connection runs on the shared Redis service, falling back to
    // the REDIS_* environment.
    return {
      default: 'sync',
      connections: {
        sync: {
          driver: 'sync',
        },
        redis: {
          driver: 'redis',
          // Laravel config/queue.php: 'connection' selects the *Redis*
          // connection on the shared redis service.
          connection: 'default',
          queue: process.env.REDIS_QUEUE || 'default',
          retry_after: 90,
          block_for: null,
          host: process.env.REDIS_HOST || '127.0.0.1',
          port: Number(process.env.REDIS_PORT || 6379),
          password: process.env.REDIS_PASSWORD || undefined,
          db: Number(process.env.REDIS_DB || 0),
        },
      },
      failed: {
        driver: 'database',
        database: 'sqlite',
        table: 'failed_jobs',
      },
    };
  }
}
