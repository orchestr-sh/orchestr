/**
 * LogServiceProvider - wires the channel manager into the container
 * Laravel: Illuminate\Log\LogServiceProvider
 *
 * Binds `log` to a {@link LogManager} assembled from the `logging` config
 * section (falling back to the framework defaults), aliases it for
 * `app.make(Logger)`-style resolution, and installs a one-time process-exit hook
 * that closes every live manager's handlers so buffered file descriptors are
 * flushed and released on shutdown without the application doing anything.
 *
 * Mirrors the thin "configuration shell" other providers use: the drivers and
 * formatters belong to the manager, not here.
 *
 * @example
 * ```typescript
 * app.instance('config', new Config({ logging: { default: 'daily', channels: {...} } }));
 * app.register(LogServiceProvider);
 *
 * app.make<LogManager>('log').channel('daily').info('booted');
 * ```
 */

import type { Config as ConfigClass } from '@/Foundation/Config/Config';
import type { LoggingConfig } from '@/Log/LogManager';
import { ServiceProvider } from '@/Foundation/ServiceProvider';
import { LogManager } from '@/Log/LogManager';

/** Every live manager, so the shared exit hook can flush all of them once. */
const liveManagers = new Set<LogManager>();

let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) {
    return;
  }

  exitHookInstalled = true;

  // 'exit' cannot await, so this is a synchronous close sweep: each handler
  // flushes and releases its descriptor as the process goes down.
  process.on('exit', () => {
    for (const manager of liveManagers) {
      manager.close();
    }
  });
}

export class LogServiceProvider extends ServiceProvider {
  register(): void {
    this.app.singleton('log', (app) => {
      const manager = new LogManager(this.getConfig(), app);

      liveManagers.add(manager);
      installExitHook();

      return manager;
    });

    this.app.alias('log', LogManager);
  }

  /**
   * The services provided by this provider
   */
  provides(): string[] {
    return ['log'];
  }

  /**
   * Drop the application's manager from the shutdown sweep (used by the test
   * harness when it flushes an application so handles never leak between runs).
   */
  static forget(manager: LogManager): void {
    liveManagers.delete(manager);
  }

  /**
   * Pull the raw `logging` configuration out of the config repository.
   */
  protected getConfig(): LoggingConfig {
    const configService = this.configService();

    if (!configService) {
      return {};
    }

    const section = configService.get('logging');

    return section && typeof section === 'object' ? (section as LoggingConfig) : {};
  }

  /**
   * Resolve the config repository when the ConfigServiceProvider registered one.
   */
  protected configService(): ConfigClass | null {
    try {
      return this.app.bound('config') ? this.app.make<ConfigClass>('config') : null;
    } catch {
      return null;
    }
  }
}
