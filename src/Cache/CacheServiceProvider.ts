/**
 * CacheServiceProvider
 *
 * Registers cache services into the container.
 * Mirrors Laravel's Illuminate\Cache\CacheServiceProvider.
 */

import type { RedisConnectionResolver } from '@/Redis/Contracts/RedisConnection';
import { ServiceProvider } from '@/Foundation/ServiceProvider';
import type { CacheConfig } from './CacheManager';
import type { CacheEventDispatcher } from './Contracts/EventDispatcher';
import { CacheManager } from './CacheManager';
import { ArrayStore } from './Stores/ArrayStore';
import { DatabaseStore } from './Stores/DatabaseStore';
import { FileStore } from './Stores/FileStore';
import { NullStore } from './Stores/NullStore';
import { RedisStore } from './Stores/RedisStore';

export class CacheServiceProvider extends ServiceProvider {
  /**
   * Register cache services
   */
  register(): void {
    this.app.singleton('cache', () => {
      const config = this.getConfig();
      const manager = new CacheManager(config);

      // Register built-in drivers
      manager.registerDriver('array', (storeConfig) => new ArrayStore(storeConfig, config.prefix));

      manager.registerDriver('file', (storeConfig) => new FileStore(storeConfig, config.prefix));

      manager.registerDriver('database', (storeConfig) => new DatabaseStore(storeConfig, config.prefix, this.app));

      // Redis stores run through the shared `redis` manager when the
      // RedisServiceProvider registered one; the store's `connection` key
      // picks the named connection (Laravel: Arr::get($config,
      // 'connection', 'default')). An explicitly injected `client` still
      // wins for isolated tests.
      manager.registerDriver('redis', (storeConfig) => {
        if (storeConfig.client) {
          return new RedisStore(storeConfig, config.prefix);
        }

        const redis = this.resolveRedis();

        return redis
          ? new RedisStore(redis, storeConfig.connection || 'default', config.prefix)
          : new RedisStore(storeConfig, config.prefix);
      });

      manager.registerDriver('null', () => new NullStore());

      // Give repositories the event dispatcher so they can broadcast
      // cache events. The events service may not be registered yet.
      try {
        manager.setEventDispatcher(this.app.make<CacheEventDispatcher>('events'));
      } catch {
        // Event dispatcher not available
      }

      return manager;
    });

    // Bind the default store directly for convenience
    this.app.singleton('cache.store', () => {
      return this.app.make<CacheManager>('cache').store();
    });
  }

  /**
   * The shared Redis manager when the RedisServiceProvider registered one
   */
  protected resolveRedis(): RedisConnectionResolver | null {
    if (!this.app.bound('redis')) {
      return null;
    }

    try {
      return this.app.make<RedisConnectionResolver>('redis');
    } catch {
      // Redis service not registered or not resolvable in this context
      return null;
    }
  }

  /**
   * Get the cache configuration
   */
  protected getConfig(): CacheConfig {
    try {
      const configService = this.app.make('config') as any;
      const cacheConfig = configService?.items?.cache || configService?.get?.('cache');
      if (cacheConfig) {
        return {
          default: cacheConfig.default || 'array',
          prefix: cacheConfig.prefix || 'orchestr_cache_',
          stores: cacheConfig.stores || { array: { driver: 'array' } },
          remember: cacheConfig.remember,
        };
      }
    } catch {
      // Config service not available
    }

    // Default configuration
    return {
      default: 'array',
      prefix: 'orchestr_cache_',
      stores: {
        array: {
          driver: 'array',
          serialize: false,
        },
        redis: {
          driver: 'redis',
          host: process.env.REDIS_HOST || '127.0.0.1',
          port: Number(process.env.REDIS_PORT || 6379),
          password: process.env.REDIS_PASSWORD || undefined,
          db: Number(process.env.REDIS_DB || 0),
        },
        null: {
          driver: 'null',
        },
      },
    };
  }
}
