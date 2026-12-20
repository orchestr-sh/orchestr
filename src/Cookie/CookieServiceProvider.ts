/**
 * CookieServiceProvider
 *
 * Binds the application's cookie jar into the container under 'cookie' and
 * ships the middleware that drains it onto responses, the way Laravel's
 * CookieServiceProvider plus the framework's global middleware stack do.
 *
 * The defaults the jar builds cookies with come from the `cookie` config
 * section, layered over the cookie entries of the `session` section (Laravel
 * reads its jar defaults from there) and under the framework defaults, so an
 * app can configure cookie behaviour without touching middleware:
 *
 * ```typescript
 * // config/cookie.ts
 * export default { path: '/', domain: '.example.com', secure: true, same_site: 'None' };
 * ```
 *
 * Register it after the ConfigServiceProvider so configured values win.
 *
 * Laravel: Illuminate\Cookie\CookieServiceProvider
 *
 * @example
 * ```typescript
 * app.register(CookieServiceProvider);
 *
 * const kernel = new Kernel(app);
 * app.instance('kernel', kernel);
 *
 * await app.boot(); // AddQueuedCookiesToResponse is now in the global stack
 * ```
 */

import type { CookieConfig } from '@/Cookie/CookieJar';
import type { Config as ConfigClass } from '@/Foundation/Config/Config';
import type { Kernel } from '@/Foundation/Http/Kernel';
import type { Middleware } from '@/Routing/Pipeline';
import { normaliseSameSite } from '@/Cookie/Cookie';
import { CookieJar, COOKIE_DEFAULTS } from '@/Cookie/CookieJar';
import { AddQueuedCookiesToResponse } from '@/Cookie/Middleware/AddQueuedCookiesToResponse';
import { ServiceProvider } from '@/Foundation/ServiceProvider';

export class CookieServiceProvider extends ServiceProvider {
  /**
   * Bind the jar (a per-application queue, so it is a singleton) and the
   * middleware reference the Kernel stack consumes
   */
  register(): void {
    this.app.singleton('cookie', () => new CookieJar(this.getConfig()));
    this.app.bind('cookie.middleware', () => AddQueuedCookiesToResponse);
  }

  /**
   * The services provided by this provider
   */
  provides(): string[] {
    return ['cookie', 'cookie.middleware'];
  }

  /**
   * Fill in the `cookie` configuration defaults and place the queued-cookie
   * middleware in the Kernel's global stack
   */
  boot(): void {
    this.mergeConfigDefaults();
    this.installMiddleware();
  }

  /**
   * The jar configuration: `cookie` over `session`'s cookie entries, with the
   * unset keys left out so CookieJar's own defaults apply
   */
  protected getConfig(): Partial<CookieConfig> {
    const configService = this.configService();

    if (!configService) {
      return {};
    }

    const fromSession = pickConfig(configService.get<unknown>('session'));
    const fromCookie = pickConfig(configService.get<unknown>('cookie'));

    return { ...fromSession, ...fromCookie };
  }

  /**
   * Layer the shipped defaults under whatever the application configured,
   * mirroring config/cookie.php: framework keys answer unless the app
   * overrides them
   */
  protected mergeConfigDefaults(): void {
    const configService = this.configService();

    if (!configService) {
      return;
    }

    configService.set('cookie', { ...COOKIE_DEFAULTS, ...this.getConfig() });
  }

  /**
   * Put the middleware in front of the application's own stack so anything
   * that queues a cookie - routing, session, auth - runs inside it
   */
  protected installMiddleware(): void {
    const middleware = this.app.bound('cookie.middleware')
      ? this.app.make<Middleware>('cookie.middleware')
      : AddQueuedCookiesToResponse;

    if (!this.app.bound('kernel')) {
      return;
    }

    let kernel: Kernel;

    try {
      kernel = this.app.make<Kernel>('kernel');
    } catch {
      return;
    }

    // Registering the provider twice must not drain the queue through the
    // same response twice
    if (kernel.getMiddleware().includes(middleware)) {
      return;
    }

    kernel.prepend(middleware);
  }

  /**
   * Resolve the config repository when the ConfigServiceProvider registered
   * one
   */
  protected configService(): ConfigClass | null {
    try {
      return this.app.bound('config') ? this.app.make<ConfigClass>('config') : null;
    } catch {
      return null;
    }
  }
}

/**
 * Copy the cookie-relevant keys out of a config section, skipping the ones it
 * does not state (and tolerating nothing else: an unusable value is treated as
 * unset rather than reaching a cookie)
 */
function pickConfig(section: unknown): Partial<CookieConfig> {
  const source = section && typeof section === 'object' ? (section as Record<string, any>) : {};
  const picked: Partial<CookieConfig> = {};

  if (isFilled(source.path)) {
    picked.path = String(source.path);
  }

  if (isFilled(source.domain)) {
    picked.domain = String(source.domain);
  }

  if (typeof source.secure === 'boolean') {
    picked.secure = source.secure;
  }

  const sameSite = normaliseSameSite(isFilled(source.same_site) ? String(source.same_site) : undefined);

  if (sameSite) {
    picked.same_site = sameSite;
  }

  return picked;
}

/**
 * A config value that actually states something
 */
function isFilled(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}
