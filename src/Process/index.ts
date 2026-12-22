/**
 * Process Module
 *
 * Orchestr's Laravel-shaped synchronous/asynchronous process component
 * (Illuminate\Process) built on `node:child_process`:
 *
 * - Factory / PendingProcess: the fluent `Process.*` builder, run() and start().
 * - InvokedProcess: an async handle with incremental output, signals and timeouts.
 * - ProcessResult: command/exit/output/errorOutput + throw()/throwIf() guards.
 * - Pool / InvokedProcessPool / ProcessPoolResults: concurrent process pools
 *   via `Process.pool(...)` and `Process.concurrently(...)`.
 * - Pipe: connected pipelines via `Process.pipe(...)`, stdout into stdin.
 * - Fakes: `Process.fake(...)` answers commands from FakeProcessResult,
 *   FakeProcessSequence or FakeProcessDescription through FakeInvokedProcess,
 *   records them for the assertRan* suite, and can block stray processes.
 * - Exceptions: ProcessFailedException, ProcessTimedOutException, ProcessStartFailedException.
 */

// Core
export { Factory, defaultFactory } from './Factory';
export type { ProcessAssertion, ProcessTracker, RecordedProcess } from './Factory';
export { PendingProcess } from './PendingProcess';
export type { ProcessCommand, ProcessEnvironment, ProcessInput } from './PendingProcess';
export { InvokedProcess } from './InvokedProcess';
export type { InvokedProcessHandle, InvokedProcessOptions } from './InvokedProcess';
export { ProcessResult } from './ProcessResult';
export type { ProcessResultSnapshot } from './ProcessResult';
export { Pool } from './Pool';
export type { PoolCommands, PoolConfigurer, PoolKey, PoolOutputHandler } from './Pool';
export { InvokedProcessPool } from './InvokedProcessPool';
export { ProcessPoolResults } from './ProcessPoolResults';
export { Pipe } from './Pipe';
export type { PipeCommands, PipeConfigurer, PipeOutputHandler } from './Pipe';
export { ProcessServiceProvider } from './ProcessServiceProvider';

// Faking
export { FakeInvokedProcess } from './FakeInvokedProcess';
export { FakeProcessDescription } from './FakeProcessDescription';
export type { FakeProcessOutputChunk } from './FakeProcessDescription';
export { FakeProcessResult } from './FakeProcessResult';
export type { FakeProcessOutput } from './FakeProcessResult';
export { FakeProcessSequence } from './FakeProcessSequence';
export type { FakeProcessEmptyValue, FakeProcessSequenceItem } from './FakeProcessSequence';
export type { FakeProcessDefinition, FakeProcessHandler, FakeProcessValue } from './FakeProcessHandlers';

// Contracts
export type { ProcessOutputHandler, ProcessOutputStream, ProcessSignal } from './Contracts/InvokedProcess';
export type { ProcessResult as ProcessResultContract, ProcessFailureCallback } from './Contracts/ProcessResult';
export type { InvokedProcess as InvokedProcessContract } from './Contracts/InvokedProcess';

// Exceptions
export { ProcessFailedException } from './Exceptions/ProcessFailedException';
export { ProcessStartFailedException } from './Exceptions/ProcessStartFailedException';
export { ProcessTimedOutException } from './Exceptions/ProcessTimedOutException';
export type { ProcessTimeoutType } from './Exceptions/ProcessTimedOutException';
