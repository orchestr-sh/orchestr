/**
 * MissingModelException
 *
 * Thrown by the worker when a job payload carries a model reference whose row
 * was missing (deleted, or never persisted) at dispatch time and the job class
 * does NOT declare `@DeleteWhenMissingModels`. With the decorator the job is
 * deleted quietly instead; without it the job fails with this exception.
 * Mirrors the failure side of Laravel's Illuminate\Queue SerializesModels
 * missing-model handling.
 */
export class MissingModelException extends Error {
  constructor(
    public readonly model: string,
    public readonly key: unknown
  ) {
    super(
      `Model [${model}] ${key === null || key === undefined ? 'has no primary key' : `with key [${String(key)}]`} was missing when the job payload was created.`
    );
    this.name = 'MissingModelException';
    Object.setPrototypeOf(this, MissingModelException.prototype);
  }
}
