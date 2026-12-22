/**
 * Bus Module
 *
 * A Laravel-compatible command bus: dispatch commands to handlers (sync or
 * queued), map command classes to handler classes, pipe commands through
 * bus middleware, and defer work to the after-response / after-commit seams.
 */

// Core
export { Dispatcher, createDispatcher } from './Dispatcher';
export type { BusQueueConnection } from './Dispatcher';
export { Mapper } from './Mapper';
export type { CommandTarget, HandlerTarget, CommandHandlerPair, CommandHandlerPairs } from './Mapper';
export { Pipeline } from './Pipeline';
export { BusServiceProvider } from './BusServiceProvider';

// Contracts
export type { Dispatchable, Queueable } from './Contracts/Queueable';
export { isQueueable } from './Contracts/Queueable';
export type { Batchable, BatchReference } from './Contracts/Batchable';
export { isBatchable } from './Contracts/Batchable';
export type { SelfHandling } from './Contracts/SelfHandling';
export { isSelfHandling } from './Contracts/SelfHandling';
export type {
  BusMiddleware,
  BusMiddlewareInvokable,
  BusMiddlewareNext,
  BusMiddlewarePipe,
} from './Contracts/BusMiddleware';
export type { DispatcherContract } from './Contracts/Dispatcher';
export type { QueueingDispatcherContract } from './Contracts/QueueingDispatcher';
