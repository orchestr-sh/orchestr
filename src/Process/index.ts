/**
 * Process Module
 *
 * Orchestr's Laravel-shaped synchronous/asynchronous process component
 * (Illuminate\Process) built on `node:child_process`:
 *
 * - Factory / PendingProcess: the fluent `Process.*` builder, run() and start().
 * - InvokedProcess: an async handle with incremental output, signals and timeouts.
 * - ProcessResult: command/exit/output/errorOutput + throw()/throwIf() guards.
 * - Exceptions: ProcessFailedException, ProcessTimedOutException, ProcessStartFailedException.
 *
 * Pools/pipes and process fakes are separate tickets (051/052).
 */

// Core
export { Factory, defaultFactory } from './Factory';
export type { ProcessTracker } from './Factory';
export { PendingProcess } from './PendingProcess';
export type { ProcessCommand, ProcessEnvironment, ProcessInput } from './PendingProcess';
export { InvokedProcess } from './InvokedProcess';
export type { InvokedProcessOptions } from './InvokedProcess';
export { ProcessResult } from './ProcessResult';
export type { ProcessResultSnapshot } from './ProcessResult';
export { ProcessServiceProvider } from './ProcessServiceProvider';

// Contracts
export type { ProcessOutputHandler, ProcessOutputStream, ProcessSignal } from './Contracts/InvokedProcess';
export type { ProcessResult as ProcessResultContract, ProcessFailureCallback } from './Contracts/ProcessResult';
export type { InvokedProcess as InvokedProcessContract } from './Contracts/InvokedProcess';

// Exceptions
export { ProcessFailedException } from './Exceptions/ProcessFailedException';
export { ProcessStartFailedException } from './Exceptions/ProcessStartFailedException';
export { ProcessTimedOutException } from './Exceptions/ProcessTimedOutException';
export type { ProcessTimeoutType } from './Exceptions/ProcessTimedOutException';
