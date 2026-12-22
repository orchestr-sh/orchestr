import { QueueAttributes } from './QueueAttributes';

/**
 * WithoutRelations Decorator
 *
 * Declares that models inside the job payload serialize without their loaded
 * relationships - the decorator equivalent of Laravel 13's
 * `Illuminate\Queue\Attributes\WithoutRelations`.
 *
 * The model's own serializer (`toObject()`) produces the payload; the keys of
 * `getRelations()` are dropped from its output, so hidden/cast handling stays
 * intact and only relation data disappears. It composes with
 * `@DeleteWhenMissingModels`: the reference's attributes get the same
 * relation-free shape.
 *
 * @example
 * ```typescript
 * @WithoutRelations()
 * class AuditJob extends Job {
 *   constructor(public user: Ensemble) {
 *     super();
 *   }
 *
 *   async handle(): Promise<void> {}
 * }
 *
 * const user = new User({ id: 1, name: 'Ada' }, true);
 * user.setRelations({ posts: [post] });
 *
 * await AuditJob.dispatch(user); // payload data carries { id, name } only
 * ```
 */
export function WithoutRelations(without: boolean = true): ClassDecorator {
  if (typeof without !== 'boolean') {
    throw new Error('@WithoutRelations expects a boolean.');
  }

  return QueueAttributes.define('withoutRelations', without);
}
