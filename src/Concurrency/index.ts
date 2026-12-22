/**
 * Concurrency Module
 *
 * Orchestr's Laravel-shaped concurrency component (Illuminate\Concurrency)
 * with explicit Node execution semantics:
 *
 * - ConcurrencyManager: `run(tasks, timeout?)` and `defer(tasks)` over
 *   pluggable drivers; `extend()` adds custom drivers (OCP).
 * - Drivers: `process` (supervised `node -e` children), `worker`
 *   (worker_threads, native structured clone), and `sync` (sequential parent
 *   execution for deterministic test parity).
 * - Tasks: self-contained functions serialized in a deterministic wire
 *   format, or `{ module, export, arguments }` descriptors for code with
 *   dependencies. Captured lexical state fails explicitly with
 *   TaskSerializationException instead of reading wrong globals.
 * - Results keep the caller's shape: positional for arrays, same keys for
 *   keyed records; failures arrive as TaskFailedException (key + stack
 *   context), TaskTimedOutException, or TaskSerializationException.
 * - Deferred work: DeferredCallbackRegistry scopes `defer(...)` per request
 *   via AsyncLocalStorage, runs it strictly after the response has been sent
 *   (exactly once), reports failures through the exception handler, and is
 *   awaited by the console/test shutdown paths.
 */

// Core
export { ConcurrencyManager, CONCURRENCY_DEFAULTS, defaultConcurrencyManager } from './ConcurrencyManager';
export type { ConcurrencyDriverContext, ConcurrencyDriverFactory } from './ConcurrencyManager';
export { ConcurrencyServiceProvider, forgetConcurrencyManager } from './ConcurrencyServiceProvider';

// Tasks
export {
  isModuleTask,
  serializeFunctionTask,
  serializeModuleTask,
  serializeTask,
  shapeResults,
  taskEntries,
  TASK_GLOBALS,
} from './Tasks';
export type {
  ConcurrencyModuleTask,
  ConcurrencyTask,
  ConcurrencyTaskFunction,
  SerializedFunctionTask,
  SerializedModuleTask,
  SerializedTask,
} from './Tasks';

// Contracts
export type { ConcurrencyDriver, ConcurrencyResult, ConcurrencyTaskList, ConcurrencyTimeout } from './Contracts/Driver';
export type { ConcurrencyTaskKey } from './Exceptions/TaskFailedException';
export type { DeferredCallbackRegistryContract } from './Contracts/DeferredCallbackRegistry';

// Deferral
export { DeferredCallback } from './DeferredCallback';
export { DeferredCallbackRegistry } from './DeferredCallbackRegistry';
export type { DeferredFailureReporter } from './DeferredCallbackRegistry';

// Drivers
export { ProcessDriver } from './Drivers/ProcessDriver';
export type { ProcessDriverOptions } from './Drivers/ProcessDriver';
export { SyncDriver } from './Drivers/SyncDriver';
export { WorkerDriver } from './Drivers/WorkerDriver';

// Wire format internals (exposed for drivers/tests; not everyday API)
export { CHILD_ENTRY_SCRIPT, ENVELOPE_MARKER, WORKER_ENTRY_SCRIPT } from './EntryPoints';
export { decodeValue, parseEnvelope, reviveRemoteError } from './StructuredValue';
export type { RemoteTaskError, TaskEnvelope } from './StructuredValue';

// Exceptions
export { ConcurrencyException } from './Exceptions/ConcurrencyException';
export { TaskFailedException } from './Exceptions/TaskFailedException';
export { TaskSerializationException } from './Exceptions/TaskSerializationException';
export type { TaskSerializationProblem } from './Exceptions/TaskSerializationException';
export { TaskTimedOutException } from './Exceptions/TaskTimedOutException';
