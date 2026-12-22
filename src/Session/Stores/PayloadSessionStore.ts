/**
 * PayloadSessionStore
 *
 * The shared half of every session driver that persists the framework-encoded
 * payload through external storage - currently the database row and the Redis
 * key. It owns what those two have in common, so neither store duplicates it:
 *
 * - the encode/decode seal: attributes become JSON, optionally encrypted
 *   through the application encrypter, then base64 text (Laravel's
 *   base64_encode(serialize(...)) shape in this port's JSON flavour);
 * - the asynchronous lifecycle: start() reads through fetch(), save() queues
 *   a write, and whenSaved() drains the queue and reports the first failure;
 * - the container seams (bound()) stores need because they are built before
 *   every subsystem is up.
 *
 * Subclasses decide what "storage" means: fetch() loads the encoded payload
 * for the current ID, write()/destroy() queue mutations against it. Expiry is
 * left to whatever backs the store (a last_activity column pruned by gc(), a
 * Redis TTL) - the base only answers with the configured lifetime in seconds.
 */

import type { Encrypter } from '@/Encryption/Contracts/Encrypter';
import { getGlobalApp } from '@/Support/helpers';
import type { SessionStoreConfig } from './BaseSessionStore';
import { BaseSessionStore } from './BaseSessionStore';

export interface PayloadSessionStoreConfig extends SessionStoreConfig {
  /** Seal payloads with the application encrypter before storing them */
  encrypt?: boolean;
  /** Encrypter seam, used when `encrypt` is on */
  encrypter?: () => Encrypter | null;
}

export abstract class PayloadSessionStore extends BaseSessionStore {
  /**
   * The payload decoded for the running request, filled in by start()
   */
  private loaded: Record<string, any> | null = null;

  /**
   * Serial queue of the storage mutations save()/destroy() issued, so they
   * reach storage in the order the request asked for
   */
  private queued: Promise<void> = Promise.resolve();

  /**
   * First failure the queue recorded; whenSaved() reports it
   */
  private failure: unknown = null;

  constructor(
    protected config: PayloadSessionStoreConfig,
    id?: string
  ) {
    super(config, id);
  }

  /**
   * Read the stored payload, then start like every other store. A store that
   * cannot reach its storage fails loudly here rather than handing out a
   * session that silently never persists.
   * Laravel: Store::start() on the DatabaseSessionHandler
   */
  async start(): Promise<void> {
    if (this.isStarted()) {
      return;
    }

    this.loaded = await this.fetch();

    super.start();
  }

  /**
   * The payload start() read; the synchronous half the base store adopts
   */
  protected read(): Record<string, any> | null {
    return this.loaded;
  }

  /**
   * Wait for the queued storage mutations to reach storage, raising the
   * first failure they recorded. The session middleware calls this after the
   * response has been sent; tests and background workers use it directly.
   */
  async whenSaved(): Promise<void> {
    for (;;) {
      const settled = this.queued;

      await settled;

      if (settled === this.queued) {
        break;
      }
    }

    const failure = this.failure;

    this.failure = null;

    if (failure) {
      throw failure;
    }
  }

  /**
   * Load this session's stored payload, or null when there is none
   */
  protected abstract fetch(): Promise<Record<string, any> | null>;

  /**
   * Queue a storage mutation behind the ones already pending and keep
   * failures on the store instead of raising them unobserved
   */
  protected enqueue(mutate: () => Promise<void>): void {
    this.queued = this.queued.then(async () => {
      try {
        await mutate();
      } catch (error) {
        this.failure ??= error;
      }
    });
  }

  /**
   * Encode attributes the way the payload drivers serialise them - JSON -
   * and hand it on base64 like Laravel's handlers do, sealing it first when
   * session encryption is configured.
   */
  protected encode(attributes: Record<string, any>): string {
    const json = JSON.stringify(attributes);

    return this.toStorage(this.shouldEncrypt() ? this.requireEncrypter().encryptString(json) : json);
  }

  /**
   * Undo encode(). Anything that cannot be opened or parsed - a payload from
   * a rotated key, a hand-edited row, a truncated write - reads as a missing
   * session rather than throwing, like the corrupt-file case.
   */
  protected decode(stored: unknown): Record<string, any> | null {
    if (typeof stored !== 'string' || stored === '') {
      return null;
    }

    const text = this.fromStorage(stored);

    if (text === null) {
      return null;
    }

    try {
      const payload = this.shouldEncrypt() ? this.requireEncrypter().decryptString(text) : text;
      const parsed = JSON.parse(payload);

      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * Whether the encryption seal is on for this store
   * Laravel: Store::$shouldEncrypt
   */
  protected shouldEncrypt(): boolean {
    return this.config.encrypt === true;
  }

  /**
   * The application encrypter the seal uses: the `encrypter` seam or the
   * container's `encrypter`, the same boundary encrypted cookies cross.
   * Encryption with no key configured is a hard error - the alternative is
   * storing secrets in plain text while believing they are sealed.
   */
  protected requireEncrypter(): Encrypter {
    const resolved = typeof this.config.encrypter === 'function' ? this.config.encrypter() : null;
    const encrypter = resolved ?? this.bound<Encrypter>('encrypter');

    if (!encrypter) {
      throw new Error(
        'Encrypted sessions need an encryption key: register the EncryptionServiceProvider ' +
          'or provide an `encrypter` seam in the session store config.'
      );
    }

    return encrypter;
  }

  /**
   * Resolve a container binding without failing when the application or the
   * service is absent - session stores are built before every subsystem is up
   */
  protected bound<T>(name: string): T | null {
    const app = getGlobalApp();

    if (!app || !app.bound(name)) {
      return null;
    }

    try {
      return app.make<T>(name);
    } catch {
      return null;
    }
  }

  /**
   * UTF-8 bytes to base64 text, the encoding Laravel's handlers store under
   */
  private toStorage(text: string): string {
    return Buffer.from(text, 'utf-8').toString('base64');
  }

  private fromStorage(encoded: string): string | null {
    try {
      const decoded = Buffer.from(encoded, 'base64').toString('utf-8');

      return decoded === '' && encoded !== '' ? null : decoded;
    } catch {
      return null;
    }
  }
}
