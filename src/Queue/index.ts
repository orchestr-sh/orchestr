/**
 * Queue Module
 *
 * A complete Laravel-compatible queue system for TypeScript.
 */

// Core
export { Job } from './Job';
export type { JobClass } from './Job';
export { QueueManager } from './QueueManager';
export type { QueueConfig, QueueConnectionConfig, QueueFailedConfig, QueueBatchingConfig } from './QueueManager';
export { QueueRoutes } from './QueueRoutes';
export type { QueueRouteOptions, JobRouteTarget } from './QueueRoutes';
export { QueueServiceProvider } from './QueueServiceProvider';
export { PendingDispatch } from './PendingDispatch';
export { PendingChain } from './PendingChain';
export { JobPayload } from './JobPayload';
export type { JobPayloadData, JobRouteSnapshot } from './JobPayload';

// Contracts
export type { QueueableJob } from './Contracts/QueueableJob';
export type { QueueDriver, QueueDriverJob, TransactionAwareConnection } from './Contracts/QueueDriver';
export type { ShouldBeUnique, ShouldBeUniqueUntilProcessing } from './Contracts/ShouldBeUnique';
export { isShouldBeUnique, isShouldBeUniqueUntilProcessing } from './Contracts/ShouldBeUnique';

// Drivers
export { SyncDriver } from './Drivers/SyncDriver';
export { DatabaseDriver } from './Drivers/DatabaseDriver';
export { NullDriver } from './Drivers/NullDriver';
export { RedisDriver, REDIS_POP_SCRIPT, REDIS_RELEASE_SCRIPT } from './Drivers/RedisDriver';
export {
  SqsQueue,
  createSqsClient,
  SQS_MAX_DELAY_SECONDS,
  SQS_MAX_PAYLOAD_BYTES,
  SQS_MAX_RETENTION_SECONDS,
  SQS_MAX_VISIBILITY_TIMEOUT_SECONDS,
} from './Drivers/SqsQueue';
export type { RedisClient } from './Drivers/RedisDriver';
export type {
  SqsClientFactory,
  SqsClientLike,
  SqsMessageLike,
  SqsQueueAttributes,
  SqsReceiveMessageInput,
  SqsSendMessageInput,
} from './Drivers/SqsQueue';

// Workers
export { Worker } from './Workers/Worker';
export type { WorkerOptions } from './Workers/WorkerOptions';
export { DEFAULT_WORKER_OPTIONS } from './Workers/WorkerOptions';

// Exceptions
export { TimeoutExceededException } from './Exceptions/TimeoutExceededException';
export { MissingModelException } from './Exceptions/MissingModelException';
export { MissingSqsDependencyException, SQS_PACKAGE } from './Exceptions/MissingSqsDependencyException';
export { QueueCredentialsException } from './Exceptions/QueueCredentialsException';
export { QueueDoesNotExistException } from './Exceptions/QueueDoesNotExistException';
export { QueueThrottledException } from './Exceptions/QueueThrottledException';
export { SqsLimitExceededException } from './Exceptions/SqsLimitExceededException';
export type { SqsLimitName } from './Exceptions/SqsLimitExceededException';
export { SqsQueueException } from './Exceptions/SqsQueueException';

// Uniqueness
export { UniqueLock } from './UniqueLock';
export type { UniqueLockToken } from './UniqueLock';

// Middleware
export type { JobMiddleware } from './Middleware/JobMiddleware';
export { RateLimited } from './Middleware/RateLimited';
export { WithoutOverlapping } from './Middleware/WithoutOverlapping';
export { ThrottlesExceptions } from './Middleware/ThrottlesExceptions';

// Failed Jobs
export type { FailedJobProvider, FailedJobRecord } from './Failed/FailedJobProvider';
export { DatabaseFailedJobProvider } from './Failed/DatabaseFailedJobProvider';

// Batching
export { Batch } from './Batching/Batch';
export { PendingBatch } from './Batching/PendingBatch';

// Events
export { JobQueued } from './Events/JobQueued';
export { JobProcessing } from './Events/JobProcessing';
export { JobProcessed } from './Events/JobProcessed';
export { JobFailed } from './Events/JobFailed';
export { JobExceptionOccurred } from './Events/JobExceptionOccurred';
export { JobRetryRequested } from './Events/JobRetryRequested';
export { WorkerStopping } from './Events/WorkerStopping';

// Concerns
export { applyJobDispatchable } from './Concerns/Dispatchable';

// Decorators (Laravel 13 queue attribute equivalents)
export { QueueAttributes } from './Decorators/QueueAttributes';
export type {
  QueueDecoratorValues,
  QueueDecoratorName,
  ResolvedQueueAttributes,
  MissingModelReference,
} from './Decorators/QueueAttributes';
export { Connection } from './Decorators/Connection';
export { Queue } from './Decorators/Queue';
export { Delay } from './Decorators/Delay';
export { Tries } from './Decorators/Tries';
export { Backoff } from './Decorators/Backoff';
export { Timeout } from './Decorators/Timeout';
export { RetryFor } from './Decorators/RetryFor';
export { FailOnTimeout } from './Decorators/FailOnTimeout';
export { MaxExceptions } from './Decorators/MaxExceptions';
export { UniqueFor } from './Decorators/UniqueFor';
export { DeleteWhenMissingModels } from './Decorators/DeleteWhenMissingModels';
export { WithoutRelations } from './Decorators/WithoutRelations';
