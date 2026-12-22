/**
 * In-memory Redis client test double for the session store
 *
 * Models the command subset RedisSessionStore issues against a shared
 * connection - GET, SET (with EX/PX and the NX/XX guards), DEL, EXISTS, TTL
 * and EVAL - with real expiry accounting: entries carry an absolute expiry,
 * reads lazily drop expired keys, and a `clockOffset` stands in for elapsed
 * time so sliding-expiry and lock-timeout behaviour can be asserted without
 * waiting on wall-clock seconds. The store's release script is emulated in
 * JavaScript with identical owner-checked semantics (the same approach as
 * tests/Cache/support/FakeRedisClient). No Redis server and no ioredis
 * package are involved.
 *
 * If the Lua script changes, update emulateRelease accordingly: the fidelity
 * of this emulation is what makes the lock tests meaningful.
 */

import { REDIS_SESSION_RELEASE_SCRIPT } from '@/Session/Stores/RedisSessionStore';

export interface RecordedCall {
  command: string;
  args: any[];
}

interface StringEntry {
  value: string;
  /** Absolute expiry in unix seconds, or null when the key lives forever */
  expireAt: number | null;
}

export class FakeRedisClient {
  strings: Map<string, StringEntry> = new Map();
  calls: RecordedCall[] = [];

  /** Shifted by `advance()`; stands in for elapsed seconds */
  clockOffset = 0;

  /** When set, the next command throws it once */
  failure: Error | null = null;

  /** Restricts the injected failure to one command name (any command when null) */
  failureCommand: string | null = null;

  // --- Test seams ---

  /** Pretend N seconds have passed (affects expiry bookkeeping only) */
  advance(seconds: number): void {
    this.clockOffset += seconds;
  }

  /** Make the next command reject with an arbitrary error, optionally only for one command */
  failNextWith(error: Error, command?: string): void {
    this.failure = error;
    this.failureCommand = command ?? null;
  }

  /** Claim a lock key as another owner, standing in for a concurrent request */
  holdLock(key: string, owner: string, seconds = 10): void {
    this.strings.set(key, { value: owner, expireAt: this.now() + seconds });
  }

  /** Live value for a key, bypassing the recording path */
  peek(key: string): string | null {
    return this.live(key)?.value ?? null;
  }

  /** Remaining TTL in seconds: -1 forever, -2 missing */
  remaining(key: string): number {
    const entry = this.live(key);

    if (!entry) {
      return -2;
    }

    return entry.expireAt === null ? -1 : entry.expireAt - this.now();
  }

  // --- Redis commands ---

  async get(key: string): Promise<string | null> {
    this.record('get', [key]);

    return this.live(key)?.value ?? null;
  }

  async set(key: string, value: string, ...options: (string | number)[]): Promise<'OK' | null> {
    this.record('set', [key, value, ...options]);

    let expireAt: number | null = null;
    let nx = false;
    let xx = false;

    for (let index = 0; index < options.length; index++) {
      const option = String(options[index]).toUpperCase();

      if (option === 'EX') {
        expireAt = this.now() + Number(options[++index]);
      } else if (option === 'PX') {
        expireAt = this.now() + Math.ceil(Number(options[++index]) / 1000);
      } else if (option === 'NX') {
        nx = true;
      } else if (option === 'XX') {
        xx = true;
      }
    }

    const exists = this.live(key) !== undefined;

    if ((nx && exists) || (xx && !exists)) {
      return null;
    }

    this.strings.set(key, { value, expireAt });

    return 'OK';
  }

  async del(...keys: string[]): Promise<number> {
    this.record('del', keys);

    let removed = 0;

    for (const key of keys) {
      if (this.strings.delete(key)) {
        removed++;
      }
    }

    return removed;
  }

  async exists(...keys: string[]): Promise<number> {
    this.record('exists', keys);

    return keys.filter((key) => this.live(key) !== undefined).length;
  }

  async ttl(key: string): Promise<number> {
    this.record('ttl', [key]);

    const entry = this.live(key);

    if (!entry) {
      return -2;
    }

    return entry.expireAt === null ? -1 : entry.expireAt - this.now();
  }

  async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<number> {
    this.record('eval', [script, numKeys, ...args]);

    const keys = args.slice(0, numKeys).map(String);
    const argv = args.slice(numKeys);

    if (script === REDIS_SESSION_RELEASE_SCRIPT) {
      return this.emulateRelease(keys, argv);
    }

    throw new Error('FakeRedisClient received an unknown Lua script');
  }

  // --- Internals ---

  /** JavaScript mirror of REDIS_SESSION_RELEASE_SCRIPT: delete only our own lock */
  protected emulateRelease(keys: string[], argv: (string | number)[]): number {
    const [key] = keys;
    const owner = String(argv[0]);

    if (this.live(key)?.value === owner) {
      this.strings.delete(key);

      return 1;
    }

    return 0;
  }

  protected record(command: string, args: any[]): void {
    if (this.failure && (this.failureCommand === null || this.failureCommand === command)) {
      const failure = this.failure;
      this.failure = null;
      this.failureCommand = null;

      throw failure;
    }

    this.calls.push({ command, args });
  }

  /** Live entry or undefined; expired entries are dropped lazily, like Redis */
  protected live(key: string): StringEntry | undefined {
    const entry = this.strings.get(key);

    if (!entry) {
      return undefined;
    }

    if (entry.expireAt !== null && this.now() >= entry.expireAt) {
      this.strings.delete(key);

      return undefined;
    }

    return entry;
  }

  protected now(): number {
    return Math.floor(Date.now() / 1000) + this.clockOffset;
  }
}
