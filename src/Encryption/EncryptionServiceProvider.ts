/**
 * EncryptionServiceProvider
 *
 * Binds the Encrypter into the container under 'encrypter', reading the
 * application key from the `app.key` config value with the APP_KEY
 * environment variable as the fallback, exactly where Laravel's
 * config/app.php does. Keys retired by a rotation come from
 * `app.previous_keys` (or APP_PREVIOUS_KEYS) and keep old payloads - cookies
 * included - decryptable while new payloads seal under the current key.
 * Register it after the ConfigServiceProvider so configured values win:
 *
 * Laravel: Illuminate\Encryption\EncryptionServiceProvider
 *
 * @example
 * ```typescript
 * app.instance('config', new Config({ app: { key: 'base64:...' } }));
 * app.register(EncryptionServiceProvider);
 *
 * Crypt.decrypt(Crypt.encrypt({ a: 1 })); // { a: 1 }
 * ```
 */

import type { Config as ConfigClass } from '@/Foundation/Config/Config';
import { Encrypter } from '@/Encryption/Encrypter';
import { ServiceProvider } from '@/Foundation/ServiceProvider';

export class EncryptionServiceProvider extends ServiceProvider {
  register(): void {
    this.app.singleton('encrypter', () => {
      const encrypter = new Encrypter(this.resolveKey());
      const previous = this.resolvePreviousKeys();

      if (previous.length > 0) {
        encrypter.setPreviousKeys(previous);
      }

      return encrypter;
    });
  }

  /**
   * The services provided by this provider
   */
  provides(): string[] {
    return ['encrypter'];
  }

  /**
   * Locate the application key: config first, then the APP_KEY environment
   * variable; an unusable key fails fast when the encrypter is built
   */
  protected resolveKey(): string | Buffer {
    const configured = this.configService()?.get<string>('app.key');

    if (typeof configured === 'string' && configured !== '') {
      return configured;
    }

    if (Buffer.isBuffer(configured)) {
      return configured;
    }

    const fromEnv = process.env.APP_KEY;

    if (fromEnv) {
      return fromEnv;
    }

    // The Encrypter turns the empty key into MissingAppKeyException with
    // Laravel's exact boot-time message
    return '';
  }

  /**
   * The keys an APP_KEY rotation retired: `app.previous_keys` as a list or a
   * comma-separated string, falling back to the APP_PREVIOUS_KEYS environment
   * variable the way Laravel's config/app.php does
   * Laravel: EncryptionServiceProvider::registerConfiguredPreviousKeys()
   */
  protected resolvePreviousKeys(): Array<string | Buffer> {
    let source = this.configService()?.get<unknown>('app.previous_keys');

    if ((source === undefined || source === null || source === '') && process.env.APP_PREVIOUS_KEYS) {
      source = process.env.APP_PREVIOUS_KEYS;
    }

    const entries = Array.isArray(source) ? source : typeof source === 'string' ? source.split(',') : [];

    return entries.filter(
      (key): key is string | Buffer => (typeof key === 'string' && key !== '') || Buffer.isBuffer(key)
    );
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
