/**
 * In-memory Memcached client test double for the cache store
 *
 * Implements the MemcachedClient contract against a Map, speaking the
 * memcached protocol's expiration rules (0 = never, values above 30 days
 * are absolute UNIX timestamps) and reporting libmemcached-style result
 * codes, so MemcachedStore runs its full contract without the optional
 * memjs package or a live server.
 *
 * Test hooks: `results.<command>` forces specific replies (shifted per
 * call) and `rejections.<command>` makes calls reject like a dead server.
 * Every command is recorded in `calls` for prefix/argument assertions.
 */

import {
  MEMCACHED_MESSAGES,
  MEMCACHED_RES_FAILURE,
  MEMCACHED_RES_NOTFOUND,
  MEMCACHED_RES_NOTSTORED,
  MEMCACHED_RES_SUCCESS,
  MEMCACHED_ABSOLUTE_EXPIRATION_THRESHOLD,
  type MemcachedClient,
  type MemcachedResult,
} from '@/Cache/Stores/MemcachedStore';

interface Entry {
  value: string;
  /** Absolute expiry in unix seconds, or null when the key lives forever */
  expireAt: number | null;
}

const success = <T>(value: T, message: string = MEMCACHED_MESSAGES.SUCCESS): MemcachedResult<T> => ({
  value,
  code: MEMCACHED_RES_SUCCESS,
  message,
});

const notStored = (): MemcachedResult<boolean> => ({
  value: false,
  code: MEMCACHED_RES_NOTSTORED,
  message: MEMCACHED_MESSAGES.NOT_STORED,
});

const notFound = <T = any>(): MemcachedResult<T> => ({
  value: null,
  code: MEMCACHED_RES_NOTFOUND,
  message: MEMCACHED_MESSAGES.NOT_FOUND,
});

export class FakeMemcachedClient implements MemcachedClient {
  strings: Map<string, Entry> = new Map();

  /** Every command the store issued, in order */
  calls: Array<{ command: string; args: (string | number | string[])[] }> = [];

  /** Queued forced results per command (shifted before the real work) */
  results: Record<string, Array<MemcachedResult<any>>> = {};

  /** Queued errors per command; the promise rejects like a dead server */
  rejections: Record<string, Error[]> = {};

  closed: boolean = false;

  // --- Commands ---

  async get(key: string): Promise<MemcachedResult> {
    this.record('get', key);
    this.rejectIfForced('get');

    const forced = this.shiftResult('get');
    if (forced) {
      return forced;
    }

    const entry = this.entry(key);

    return entry ? success(entry.value) : notFound();
  }

  async getMulti(keys: string[]): Promise<MemcachedResult<Record<string, unknown>>> {
    this.record('getMulti', keys);
    this.rejectIfForced('getMulti');

    const forced = this.shiftResult('getMulti');
    if (forced) {
      return forced;
    }

    const values: Record<string, unknown> = {};

    for (const key of keys) {
      values[key] = this.entry(key)?.value ?? null;
    }

    return success(values);
  }

  async set(key: string, value: string, expiration: number): Promise<MemcachedResult<boolean>> {
    this.record('set', key, value, expiration);
    this.rejectIfForced('set');

    const forced = this.shiftResult('set');
    if (forced) {
      return forced;
    }

    this.strings.set(key, { value, expireAt: this.expireAtFor(expiration) });

    return success(true, MEMCACHED_MESSAGES.STORED);
  }

  async add(key: string, value: string, expiration: number): Promise<MemcachedResult<boolean>> {
    this.record('add', key, value, expiration);
    this.rejectIfForced('add');

    const forced = this.shiftResult('add');
    if (forced) {
      return forced;
    }

    if (this.entry(key)) {
      return notStored();
    }

    this.strings.set(key, { value, expireAt: this.expireAtFor(expiration) });

    return success(true, MEMCACHED_MESSAGES.STORED);
  }

  async del(key: string): Promise<MemcachedResult<boolean>> {
    this.record('del', key);
    this.rejectIfForced('del');

    const forced = this.shiftResult('del');
    if (forced) {
      return forced;
    }

    if (!this.entry(key)) {
      return notFound();
    }

    this.strings.delete(key);

    return success(true, MEMCACHED_MESSAGES.DELETED);
  }

  async increment(key: string, offset: number): Promise<MemcachedResult<number>> {
    this.record('increment', key, offset);
    this.rejectIfForced('increment');

    const forced = this.shiftResult('increment');
    if (forced) {
      return forced;
    }

    return this.count(key, offset);
  }

  async decrement(key: string, offset: number): Promise<MemcachedResult<number>> {
    this.record('decrement', key, offset);
    this.rejectIfForced('decrement');

    const forced = this.shiftResult('decrement');
    if (forced) {
      return forced;
    }

    return this.count(key, -offset);
  }

  async flush(): Promise<MemcachedResult<boolean>> {
    this.record('flush');
    this.rejectIfForced('flush');

    const forced = this.shiftResult('flush');
    if (forced) {
      return forced;
    }

    this.strings.clear();

    return success(true);
  }

  async touch(key: string, expiration: number): Promise<MemcachedResult<boolean>> {
    this.record('touch', key, expiration);
    this.rejectIfForced('touch');

    const entry = this.entry(key);

    if (!entry) {
      return notFound();
    }

    entry.expireAt = this.expireAtFor(expiration);

    return success(true, 'TOUCHED');
  }

  async disconnect(): Promise<void> {
    this.closed = true;
  }

  // --- Test helpers ---

  /** Absolute expiry stored for a key (null = forever, undefined = absent) */
  expireAtOf(key: string): number | null | undefined {
    return this.strings.get(key)?.expireAt;
  }

  /** Raw stored payload for a key */
  rawValueOf(key: string): string | undefined {
    return this.strings.get(key)?.value;
  }

  protected now(): number {
    return Math.floor(Date.now() / 1000);
  }

  /**
   * memcached protocol expiration interpretation: 0 never expires, values
   * above the 30-day threshold are absolute UNIX timestamps, the rest are
   * relative seconds.
   */
  protected expireAtFor(expiration: number): number | null {
    if (expiration <= 0) {
      return null;
    }

    return expiration > MEMCACHED_ABSOLUTE_EXPIRATION_THRESHOLD ? expiration : this.now() + expiration;
  }

  /** Live entry or undefined; deletes (and reports) expired keys lazily */
  protected entry(key: string): Entry | undefined {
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

  /**
   * Unsigned counter arithmetic like the server performs: only bare digit
   * payloads count, decrement floors at zero, missing keys report NOT_FOUND.
   */
  protected count(key: string, delta: number): MemcachedResult<number> {
    const entry = this.entry(key);

    if (!entry) {
      return notFound();
    }

    if (!/^\d+$/.test(entry.value)) {
      return { value: null, code: MEMCACHED_RES_FAILURE, message: MEMCACHED_MESSAGES.NOT_NUMERIC };
    }

    const next = Math.max(0, Number(entry.value) + delta);
    entry.value = String(next);

    return success(next);
  }

  protected record(command: string, ...args: (string | number | string[])[]): void {
    this.calls.push({ command, args });
  }

  protected shiftResult(command: string): MemcachedResult<any> | undefined {
    const queue = this.results[command];

    return queue?.shift();
  }

  protected rejectIfForced(command: string): void {
    const error = this.rejections[command]?.shift();

    if (error) {
      throw error;
    }
  }
}
