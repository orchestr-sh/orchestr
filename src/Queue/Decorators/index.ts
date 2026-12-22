/**
 * Queue Job Decorators
 *
 * TypeScript decorator equivalents of Laravel 13's `Illuminate\Queue\Attributes/*`
 * classes. Each decorator stores class metadata through `reflect-metadata`;
 * `QueueAttributes` is the single reader that turns that metadata (plus
 * explicit instance properties) into the effective queue behavior used by
 * dispatch routing, payload creation, uniqueness, model serialization, and the
 * worker's attempt/timeout decisions.
 */

export { QueueAttributes } from './QueueAttributes';
export type {
  QueueDecoratorValues,
  QueueDecoratorName,
  ResolvedQueueAttributes,
  MissingModelReference,
} from './QueueAttributes';

export { Connection } from './Connection';
export { Queue } from './Queue';
export { Delay } from './Delay';
export { Tries } from './Tries';
export { Backoff } from './Backoff';
export { Timeout } from './Timeout';
export { RetryFor } from './RetryFor';
export { FailOnTimeout } from './FailOnTimeout';
export { MaxExceptions } from './MaxExceptions';
export { UniqueFor } from './UniqueFor';
export { DeleteWhenMissingModels } from './DeleteWhenMissingModels';
export { WithoutRelations } from './WithoutRelations';
