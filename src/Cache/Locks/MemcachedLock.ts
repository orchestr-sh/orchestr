/**
 * MemcachedLock
 *
 * Atomic lock backed by a memcached store's add/get/del primitives.
 * Acquisition is a single ADD command - memcached only stores it when the
 * key is absent, so two processes can never claim the same lock - and
 * release re-checks the stored owner before deleting, mirroring Laravel's
 * Illuminate\Cache\MemcachedLock.
 *
 * Mirrors Laravel's Illuminate\Cache\MemcachedLock.
 */

import type { AtomicLockStore } from '@/Cache/Contracts/LockProvider';
import { Lock } from './Lock';

export class MemcachedLock extends Lock {
  constructor(
    protected store: AtomicLockStore,
    name: string,
    seconds: number = 0,
    owner?: string
  ) {
    super(name, seconds, owner);
  }

  /**
   * Acquire the lock at the driver level (atomically)
   */
  protected async acquire(): Promise<boolean> {
    return this.store.acquireLock(this.name, this.seconds, this.ownerValue);
  }

  /**
   * Release the lock, but only when still owned by this process
   */
  async release(): Promise<boolean> {
    return this.store.releaseLock(this.name, this.ownerValue);
  }

  /**
   * Release the lock regardless of ownership
   */
  async forceRelease(): Promise<boolean> {
    return this.store.forceReleaseLock(this.name);
  }

  /**
   * Get the current owner of the lock from the store
   */
  protected async getCurrentOwner(): Promise<string | null> {
    return this.store.getLockOwner(this.name);
  }
}
