/**
 * DynamoDbLock
 *
 * Atomic lock backed by a DynamoDB store. Acquisition rides the store's
 * conditional put (attribute_not_exists OR expires_at < now), so a free -
 * or expired - lock is claimed in one request and two processes can never
 * hold the same one. Release refreshes-or-checks ownership first and only
 * then deletes, mirroring Laravel's Illuminate\Cache\DynamoDbLock; locks
 * with a non-positive TTL get the driver's one-day default exactly like the
 * framework's implementation.
 *
 * Mirrors Laravel's Illuminate\Cache\DynamoDbLock.
 */

import type { AtomicLockStore } from '@/Cache/Contracts/LockProvider';
import { Lock } from './Lock';

export class DynamoDbLock extends Lock {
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
