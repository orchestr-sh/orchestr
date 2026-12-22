/**
 * ConcurrencyException
 *
 * Base error for every failure the Concurrency component raises, mirroring
 * Laravel's convention of one component-scoped exception family so callers
 * can `instanceof`-check the whole surface at once.
 * Laravel: no direct equivalent (Laravel throws plain Exception/RuntimeException
 * from the drivers); Orchestr keeps them typed for a deterministic contract.
 */
export class ConcurrencyException extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'ConcurrencyException';
    if (options?.cause !== undefined) {
      this.cause = options.cause;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
