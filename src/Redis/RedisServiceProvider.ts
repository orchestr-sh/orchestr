/**
 * RedisServiceProvider
 *
 * Registers the shared Redis manager under the `redis` container binding,
 * mirroring Illuminate\Redis\RedisServiceProvider. Configuration comes
 * from the `database.redis` config section (Laravel's home for it, with a
 * top-level `redis` section accepted as a synonym); without one, the
 * default/cache connections fall back to the REDIS_* environment variables
 * just like Laravel's config/database.php.
 *
 * The manager is created lazily and never touches the optional ioredis
 * dependency until a real connection runs a command.
 *
 * @example
 * ```typescript
 * app.register(RedisServiceProvider);
 *
 * const redis = app.make<RedisManager>('redis');
 * await redis.connection('cache').get('key');
 * ```
 */

import { ServiceProvider } from '@/Foundation/ServiceProvider';
import type { RedisConfig } from './RedisManager';
import { RedisManager } from './RedisManager';

export class RedisServiceProvider extends ServiceProvider {
  /**
   * Register the shared Redis manager
   */
  register(): void {
    this.app.singleton('redis', () => {
      const manager = new RedisManager(this.getConfig());

      // Command events flow through the application's dispatcher when one
      // is registered; the events service may not exist yet.
      try {
        manager.setEventDispatcher(this.app.make('events'));
      } catch {
        // Event dispatcher not available
      }

      return manager;
    });
  }

  /**
   * The services provided by this provider
   */
  provides(): string[] {
    return ['redis'];
  }

  /**
   * Read the redis configuration out of the config repository
   */
  protected getConfig(): RedisConfig {
    const configured = this.readConfig();

    if (configured) {
      return configured;
    }

    return this.environmentDefaults();
  }

  /**
   * Pull the `database.redis` (or `redis`) section from the config service
   */
  protected readConfig(): RedisConfig | null {
    try {
      const configService = this.app.make('config') as any;
      const section =
        configService?.items?.database?.redis ??
        (typeof configService?.get === 'function'
          ? (configService.get('database.redis') ?? configService.get('redis'))
          : undefined);

      return section && typeof section === 'object' ? (section as RedisConfig) : null;
    } catch {
      // Config service not available
    }

    return null;
  }

  /**
   * Laravel's config/database.php redis defaults, expressed through the
   * REDIS_* environment variables.
   */
  protected environmentDefaults(): RedisConfig {
    const shared = {
      url: process.env.REDIS_URL || undefined,
      host: process.env.REDIS_HOST || '127.0.0.1',
      port: Number(process.env.REDIS_PORT || 6379),
      username: process.env.REDIS_USERNAME || undefined,
      password: process.env.REDIS_PASSWORD || undefined,
    };

    return {
      default: 'default',
      client: 'ioredis',
      connections: {
        default: { ...shared, database: Number(process.env.REDIS_DB || 0) },
        cache: { ...shared, database: Number(process.env.REDIS_CACHE_DB || 1) },
      },
    };
  }
}
