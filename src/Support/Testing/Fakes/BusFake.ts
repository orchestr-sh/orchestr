/**
 * BusFake
 *
 * Test double for the command bus. Installed with `Bus.fake()` it records
 * every dispatched command instead of running handlers or pushing jobs, and
 * answers Laravel-style assertions:
 *
 * @example
 * ```typescript
 * const bus = Bus.fake();
 *
 * await Bus.dispatch(new ProcessPodcast(id));
 * await Bus.dispatchSync(new UpdatePodcast(id));
 * Bus.dispatchAfterResponse(new SendReceipt(id));
 * await Bus.dispatchAfterCommit(new AuditLog(entry));
 *
 * bus.assertDispatched(ProcessPodcast);
 * bus.assertDispatchedSync(UpdatePodcast, (command) => command.id === id);
 * bus.assertDispatchedAfterResponse(SendReceipt);
 * bus.assertDispatchedAfterCommit(AuditLog);
 * bus.assertNotDispatched(DeletePodcast);
 * ```
 *
 * Dispatch channels (queued via `dispatch()` of queueable commands,
 * `dispatchToQueue()` and chain heads; sync via `dispatchSync()`,
 * `dispatchNow()` and plain-command `dispatch()`; after-response;
 * after-commit) are recorded separately, so each assertion only sees its own
 * channel while `assertDispatched`/`assertNotDispatched`/
 * `assertNothingDispatched` look at all of them. Chains (`Bus.chain()`) and
 * batches (`Bus.batch()`) record their membership without touching the queue
 * or the database.
 *
 * Commands excluded from faking (via `Bus.fake([only...])`,
 * `Bus.fakeExcept([...])`, or `fake.except([...])`) pass through to the
 * wrapped real dispatcher unchanged.
 *
 * Mirrors Illuminate\Support\Testing\Fakes\BusFake (Laravel 13.48).
 */

import type { Batch } from '@/Bus/Batch';
import type { BusMiddlewarePipe } from '@/Bus/Contracts/BusMiddleware';
import type { CommandHandlerPairs, HandlerTarget } from '@/Bus/Mapper';
import type { PendingBatch } from '@/Bus/PendingBatch';
import type { Application } from '@/Foundation/Application';
import type { Job } from '@/Queue/Job';
import type { PendingChain } from '@/Queue/PendingChain';
import type { QueueManager } from '@/Queue/QueueManager';
import { BatchFactory } from '@/Bus/BatchFactory';
import { isQueueable } from '@/Bus/Contracts/Queueable';
import { InMemoryBatchRepository } from '@/Bus/InMemoryBatchRepository';
import { Facade } from '@/Support/Facade';
import type { FakeMatcher } from './matchers';
import { describeMatcher, matchesRecord } from './matchers';
import { PendingBatchFake } from './PendingBatchFake';
import { PendingChainFake } from './PendingChainFake';

/**
 * The dispatch channel a recorded command travelled: `queued` for
 * `dispatch()` of queueable commands, `dispatchToQueue()` and chain heads;
 * `sync` for in-process dispatches (`dispatchSync()`, `dispatchNow()`, plain
 * `dispatch()`); plus the after-response and after-commit seams.
 */
export type BusDispatchChannel = 'queued' | 'sync' | 'after-response' | 'after-commit';

/**
 * A single recorded command dispatch
 */
export interface DispatchedCommandRecord {
  /** The dispatched command instance (the payload assertions inspect) */
  command: any;

  /** Class name (or `displayName()`) recorded at dispatch time */
  name: string;

  /** Channel the dispatch travelled */
  channel: BusDispatchChannel;

  /** Whether the real bus would route this command through the queue */
  queued: boolean;

  /** Jobs chained behind the head command (empty unless dispatched via a chain) */
  chain: object[];

  /** Timestamp of the recorded dispatch */
  dispatchedAt: number;
}

/**
 * The dispatcher surface the fake delegates to for non-faked commands.
 * Laravel: Illuminate\Contracts\Bus\QueueingDispatcher plus the after-commit
 * and after-response toggles orchestr's Dispatcher exposes.
 */
export interface FakedDispatcher {
  dispatch(command: object): Promise<any>;
  dispatchSync(command: object, handler?: HandlerTarget): Promise<any>;
  dispatchNow(command: object, handler?: HandlerTarget): Promise<any>;
  dispatchToQueue(command: object): Promise<string>;
  dispatchAfterResponse(command: object, handler?: HandlerTarget): void;
  dispatchAfterCommit(command: object, handler?: HandlerTarget): Promise<any>;
  hasCommandHandler(command: object): boolean;
  getCommandHandler(command: object): object | null;
  pipeThrough(pipes: BusMiddlewarePipe[]): unknown;
  map(map: CommandHandlerPairs): unknown;
  chain(jobs: Job[]): PendingChain;
  batch(jobs: Job[]): PendingBatch;
  withDispatchingAfterResponses(): unknown;
  withoutDispatchingAfterResponses(): unknown;
}

/** Predicate narrowing a recorded command's payload */
type CommandPredicate = (command: any) => boolean;

export class BusFake implements FakedDispatcher {
  /**
   * Commands the real bus would route to the queue: `dispatch()` of queueable
   * commands, `dispatchToQueue()`, and chain heads, in dispatch order
   * (Laravel: BusFake::$commands)
   */
  protected commands: DispatchedCommandRecord[] = [];

  /**
   * Commands the real bus runs in this process: `dispatchSync()`,
   * `dispatchNow()`, and plain-command `dispatch()` (the fake mirrors the real
   * routing decision).
   * Laravel: BusFake::$commandsSync
   */
  protected commandsSync: DispatchedCommandRecord[] = [];

  /**
   * Commands parked with `dispatchAfterResponse()`
   * Laravel: BusFake::$commandsAfterResponse
   */
  protected commandsAfterResponse: DispatchedCommandRecord[] = [];

  /**
   * Commands parked with `dispatchAfterCommit()`
   */
  protected commandsAfterCommit: DispatchedCommandRecord[] = [];

  /**
   * Pending batches recorded by `batch(...)->dispatch()`
   * Laravel: BusFake::$batches
   */
  protected batches: PendingBatchFake[] = [];

  /**
   * In-memory stand-in for the batch repository: fake batch ids => Batch
   * records. Nothing is written to a database.
   * Laravel: BusFake::$batchRepository (BatchRepositoryFake)
   */
  protected storedBatches: Map<string, Batch> = new Map();

  /**
   * The fake batch storage: full Batch objects over an in-memory repository,
   * built without touching `queue.batching`.
   */
  protected batchRepository?: InMemoryBatchRepository;

  /**
   * Commands that should be faked (empty = fake everything)
   * Laravel: BusFake::$jobsToFake
   */
  protected fakedCommands: FakeMatcher[] = [];

  /**
   * Commands that should reach the real dispatcher instead of being faked
   * Laravel: BusFake::$jobsToDispatch
   */
  protected exceptedCommands: FakeMatcher[] = [];

  constructor(
    /** The real dispatcher dispatches are recorded against (Laravel: $dispatcher) */
    public readonly dispatcher: FakedDispatcher,
    /** The container the `bus` binding lives in; enables `restore()` */
    protected container?: Application
  ) {}

  // ==================== Conditional faking ====================

  /**
   * Only fake the listed commands (class, name or predicate). An empty list
   * fakes everything.
   */
  setFakedCommands(commands: FakeMatcher[]): void {
    this.fakedCommands = [...commands];
  }

  /**
   * Fake everything except the listed commands.
   */
  setExceptedCommands(commands: FakeMatcher[]): void {
    this.exceptedCommands = [...commands];
  }

  /**
   * Specify commands that should be dispatched for real instead of faked.
   * Laravel: BusFake::except()
   */
  except(commands: FakeMatcher[]): this {
    this.exceptedCommands = [...this.exceptedCommands, ...commands];

    return this;
  }

  /**
   * Whether the command is intercepted by the fake or passed through
   * Laravel: BusFake::shouldFakeJob()
   */
  protected shouldFake(command: object): boolean {
    if (this.exceptedCommands.length > 0) {
      return !this.exceptedCommands.some((matcher) => matchesRecord(command, matcher));
    }

    if (this.fakedCommands.length === 0) {
      return true;
    }

    return this.fakedCommands.some((matcher) => matchesRecord(command, matcher));
  }

  /**
   * Put the real dispatcher back on the `bus` binding (and on the facade).
   * Only possible when the fake was installed with a container reference.
   */
  restore(): void {
    if (!this.container) {
      throw new Error(
        'This BusFake was created without a container and cannot restore itself. Use Bus.fake()/Bus.restoreFake().'
      );
    }

    this.container.instance('bus', this.dispatcher as unknown as object);
    Facade.clearResolvedInstance('bus');
  }

  // ==================== Dispatcher surface ====================

  /**
   * Dispatch a command: recorded on the queued channel when the real bus
   * would push it (jobs / `queued = true`), on the sync channel when it would
   * run the handler in this process. Neither happens - handlers never run and
   * nothing is pushed.
   *
   * @returns The job uuid for queueable commands, undefined otherwise
   */
  async dispatch(command: object): Promise<any> {
    if (!this.shouldFake(command)) {
      return this.dispatcher.dispatch(command);
    }

    return this.recordDispatch(command);
  }

  /**
   * Record a `dispatch()` under the real bus's routing decision, shared with
   * chain-head recording.
   */
  protected recordDispatch(command: object, chain: Job[] = []): any {
    const queued = isQueueable(command);

    if (queued) {
      this.pushRecord(this.commands, 'queued', command, { queued: true, chain });
    } else {
      this.pushRecord(this.commandsSync, 'sync', command, { queued: false });
    }

    return queued ? (command as Job).uuid : undefined;
  }

  /**
   * Dispatch a command synchronously: recorded on the sync channel, the
   * handler (or the sync queue push) never runs.
   */
  async dispatchSync(command: object, handler?: HandlerTarget): Promise<any> {
    if (!this.shouldFake(command)) {
      return this.dispatcher.dispatchSync(command, handler);
    }

    this.pushRecord(this.commandsSync, 'sync', command, { queued: false });

    return undefined;
  }

  /**
   * Dispatch a command in-process without the synchronous queue: recorded on
   * the same sync channel as `dispatchSync()` (both entry points run the
   * handler in the current process), never executed.
   */
  async dispatchNow(command: object, handler?: HandlerTarget): Promise<any> {
    if (!this.shouldFake(command)) {
      return this.dispatcher.dispatchNow(command, handler);
    }

    this.pushRecord(this.commandsSync, 'sync', command, { queued: false });

    return undefined;
  }

  /**
   * Dispatch a command behind a queue: always recorded as a queued dispatch,
   * nothing is pushed onto a driver.
   *
   * @returns The job uuid when available, otherwise an empty string
   */
  async dispatchToQueue(command: object): Promise<string> {
    if (!this.shouldFake(command)) {
      return this.dispatcher.dispatchToQueue(command);
    }

    this.pushRecord(this.commands, 'queued', command, { queued: true });

    return (command as Job).uuid ?? '';
  }

  /**
   * Dispatch a command after the response: recorded on the after-response
   * channel; no deferred callback is registered and nothing is scheduled.
   */
  dispatchAfterResponse(command: object, handler?: HandlerTarget): void {
    if (!this.shouldFake(command)) {
      this.dispatcher.dispatchAfterResponse(command, handler);
      return;
    }

    this.pushRecord(this.commandsAfterResponse, 'after-response', command, { queued: false });
  }

  /**
   * Dispatch a command after the active transaction commits: recorded on the
   * after-commit channel. Queueable commands get their `afterCommit` marker
   * stamped, as the real dispatcher does; no transaction callback is
   * registered and nothing is pushed.
   *
   * @returns The job uuid for queueable commands, undefined otherwise
   */
  async dispatchAfterCommit(command: object, handler?: HandlerTarget): Promise<any> {
    if (!this.shouldFake(command)) {
      return this.dispatcher.dispatchAfterCommit(command, handler);
    }

    const queued = isQueueable(command);

    if (queued) {
      (command as Job).afterCommit = true;
    }

    this.pushRecord(this.commandsAfterCommit, 'after-commit', command, { queued });

    return queued ? (command as Job).uuid : undefined;
  }

  /**
   * Record a chained dispatch from PendingChainFake: the head lands on the
   * queued channel together with the instances that follow it, so
   * `assertChained()` can verify order without a queue push.
   *
   * @returns The job uuid for faked heads, the real dispatch result otherwise
   */
  async recordChain(head: Job, chain: Job[]): Promise<string> {
    if (!this.shouldFake(head)) {
      return this.dispatcher.dispatch(head) as Promise<string>;
    }

    return this.recordDispatch(head, chain) as string;
  }

  /**
   * Record a pending batch from PendingBatchFake: stores a Batch through the
   * fake's in-memory repository (no database row), stamps its id onto the
   * jobs and returns it.
   * Laravel: BusFake::recordPendingBatch()
   */
  recordPendingBatch(pending: PendingBatchFake): Batch {
    this.batches.push(pending);

    // The repository factory keeps the fake's container (which may be absent)
    // so any Batch surface that consults the application behaves consistently.
    const repository = (this.batchRepository ??= new InMemoryBatchRepository(new BatchFactory(this.container ?? null)));
    const batch = repository.storeSync(pending, pending.recordedJobs().length);

    for (const job of pending.recordedJobs()) {
      (job as any)._batchId = batch.id;
      (job as any).batchId = batch.id;
    }

    this.storedBatches.set(batch.id, batch);

    return batch;
  }

  /**
   * Look up a recorded fake batch by id (served from memory only).
   * Laravel: BusFake::findBatch()
   */
  findBatch(batchId: string): Batch | null {
    return this.storedBatches.get(batchId) ?? null;
  }

  /**
   * Create a fake pending chain that records instead of pushing.
   * Laravel: BusFake::chain()
   */
  chain(jobs: Job[]): PendingChainFake {
    return new PendingChainFake(this, jobs);
  }

  /**
   * Create a fake pending batch that records instead of persisting/pushing.
   * Laravel: BusFake::batch()
   */
  batch(jobs: Job[]): PendingBatchFake {
    return new PendingBatchFake(this, jobs);
  }

  /**
   * Middleware and handler mapping configure the wrapped dispatcher, exactly
   * as the real bus would. Laravel: BusFake::pipeThrough()/map()
   */
  pipeThrough(pipes: BusMiddlewarePipe[]): this {
    this.dispatcher.pipeThrough(pipes);

    return this;
  }

  map(map: CommandHandlerPairs): this {
    this.dispatcher.map(map);

    return this;
  }

  hasCommandHandler(command: object): boolean {
    return this.dispatcher.hasCommandHandler(command);
  }

  getCommandHandler(command: object): object | null {
    return this.dispatcher.getCommandHandler(command);
  }

  withDispatchingAfterResponses(): this {
    this.dispatcher.withDispatchingAfterResponses();

    return this;
  }

  withoutDispatchingAfterResponses(): this {
    this.dispatcher.withoutDispatchingAfterResponses();

    return this;
  }

  // ==================== Inspection ====================

  /**
   * All recorded commands across every channel, dispatch order within a
   * channel, optionally filtered by matcher and payload predicate.
   */
  dispatched(command?: FakeMatcher, callback?: CommandPredicate): DispatchedCommandRecord[] {
    return this.filterRecords(this.allRecords(), command, callback);
  }

  /**
   * Commands recorded on the queued channel (`dispatch()`,
   * `dispatchToQueue()`, chain heads).
   */
  dispatchedQueued(command?: FakeMatcher, callback?: CommandPredicate): DispatchedCommandRecord[] {
    return this.filterRecords(this.commands, command, callback);
  }

  /**
   * Commands recorded on the sync channel: `dispatchSync()`, `dispatchNow()`
   * and plain-command `dispatch()` (which the real bus runs in-process).
   * Laravel: BusFake::dispatchedSync()
   */
  dispatchedSync(command?: FakeMatcher, callback?: CommandPredicate): DispatchedCommandRecord[] {
    return this.filterRecords(this.commandsSync, command, callback);
  }

  /**
   * Commands recorded on the after-response channel.
   * Laravel: BusFake::dispatchedAfterResponse()
   */
  dispatchedAfterResponse(command?: FakeMatcher, callback?: CommandPredicate): DispatchedCommandRecord[] {
    return this.filterRecords(this.commandsAfterResponse, command, callback);
  }

  /**
   * Commands recorded on the after-commit channel.
   */
  dispatchedAfterCommit(command?: FakeMatcher, callback?: CommandPredicate): DispatchedCommandRecord[] {
    return this.filterRecords(this.commandsAfterCommit, command, callback);
  }

  /**
   * Recorded pending batches, optionally filtered by predicate.
   * Laravel: BusFake::batched()
   */
  batched(callback?: (batch: PendingBatchFake) => boolean): PendingBatchFake[] {
    return callback ? this.batches.filter(callback) : [...this.batches];
  }

  /**
   * The pending batches recorded by `batch(...)->dispatch()`.
   * Laravel: BusFake::dispatchedBatches()
   */
  dispatchedBatches(): PendingBatchFake[] {
    return [...this.batches];
  }

  /**
   * Jobs inside recorded batches, in batch order, optionally filtered by a
   * matcher and payload predicate.
   * Laravel: BusFake::batchedJobs()
   */
  batchedJobs(job?: FakeMatcher, callback?: CommandPredicate): Job[] {
    const jobs = this.batches.flatMap((batch) => batch.recordedJobs());

    return this.filterJobs(jobs, job, callback);
  }

  /**
   * Clear every recording (channels, chains and batches). Faking itself -
   * the binding and the conditional-fake configuration - stays in place.
   */
  reset(): void {
    this.commands = [];
    this.commandsSync = [];
    this.commandsAfterResponse = [];
    this.commandsAfterCommit = [];
    this.batches = [];
    this.storedBatches.clear();
    this.batchRepository = undefined;
  }

  // ==================== Assertions ====================

  /**
   * Shared positive-assertion reporting: passes when any record matched,
   * distinguishes "never dispatched on this channel" from "dispatched, but no
   * payload satisfied the callback" (same message shape as QueueFake and
   * EventFake).
   */
  protected assertRecorded(
    matching: DispatchedCommandRecord[],
    nameMatches: DispatchedCommandRecord[],
    command: FakeMatcher,
    phrase: string
  ): void {
    if (matching.length > 0) {
      return;
    }

    const label = describeMatcher(command);

    if (nameMatches.length > 0) {
      throw new Error(
        `The expected [${label}] command was ${phrase} ${nameMatches.length} time(s) ` +
          'but none matched the provided callback.'
      );
    }

    throw new Error(`The expected [${label}] command was not ${phrase}.\n${this.dispatchSummary()}`);
  }

  /**
   * Assert a command was dispatched on any channel.
   * Laravel: BusFake::assertDispatched()
   */
  assertDispatched(command: FakeMatcher, callback?: CommandPredicate): void {
    this.assertRecorded(this.dispatched(command, callback), this.dispatched(command), command, 'dispatched');
  }

  /**
   * Assert a command was dispatched exactly this many times, across all
   * channels. Laravel: BusFake::assertDispatchedTimes()
   */
  assertDispatchedTimes(command: FakeMatcher, times: number = 1): void {
    const count = this.dispatched(command).length;

    if (count !== times) {
      throw new Error(
        `The expected [${describeMatcher(command)}] command was dispatched ${count} time(s) instead of ${times}.`
      );
    }
  }

  /**
   * Assert a command was NOT dispatched on any channel.
   * Laravel: BusFake::assertNotDispatched()
   */
  assertNotDispatched(command: FakeMatcher, callback?: CommandPredicate): void {
    const matching = this.dispatched(command, callback);

    if (matching.length > 0) {
      throw new Error(
        `The unexpected [${describeMatcher(command)}] command was dispatched ` +
          `${matching.length} time(s) across channels: ${this.recordSummary(matching)}.`
      );
    }
  }

  /**
   * Assert nothing at all was dispatched on any channel.
   * Laravel: BusFake::assertNothingDispatched()
   */
  assertNothingDispatched(): void {
    const records = this.allRecords();

    if (records.length > 0) {
      throw new Error(
        `The following commands were dispatched unexpectedly:\n- ${this.recordSummary(records, '\n- ')}\n`
      );
    }
  }

  /**
   * Assert a command was dispatched on the sync channel (`dispatchSync()`,
   * `dispatchNow()`, or an in-process plain-command `dispatch()`).
   * Laravel: BusFake::assertDispatchedSync()
   */
  assertDispatchedSync(command: FakeMatcher, callback?: CommandPredicate): void {
    this.assertRecorded(
      this.dispatchedSync(command, callback),
      this.dispatchedSync(command),
      command,
      'dispatched synchronously'
    );
  }

  /**
   * Assert a command was NOT dispatched synchronously (other channels may
   * still hold dispatches of it).
   * Laravel: BusFake::assertNotDispatchedSync()
   */
  assertNotDispatchedSync(command: FakeMatcher, callback?: CommandPredicate): void {
    const matching = this.dispatchedSync(command, callback);

    if (matching.length > 0) {
      throw new Error(
        `The unexpected [${describeMatcher(command)}] command was dispatched synchronously ${matching.length} time(s).`
      );
    }
  }

  /**
   * Assert a command was queued: recorded on the queued channel with the
   * real bus's queue routing decision (`dispatch()` of a queueable command,
   * `dispatchToQueue()`, or a chain head).
   */
  assertDispatchedToQueue(command: FakeMatcher, callback?: CommandPredicate): void {
    const queuedRecords = this.dispatchedQueued(command).filter((record) => record.queued);

    this.assertRecorded(
      queuedRecords.filter((record) => callback === undefined || Boolean(callback(record.command))),
      queuedRecords,
      command,
      'dispatched to the queue'
    );
  }

  /**
   * Assert a command was never queued (it may have been dispatched on
   * another channel).
   */
  assertNotDispatchedToQueue(command: FakeMatcher, callback?: CommandPredicate): void {
    const matching = this.dispatchedQueued(command, callback).filter((record) => record.queued);

    if (matching.length > 0) {
      throw new Error(
        `The unexpected [${describeMatcher(command)}] command was dispatched to the queue ${matching.length} time(s).`
      );
    }
  }

  /**
   * Assert a command was parked for after-response dispatch.
   * Laravel: BusFake::assertDispatchedAfterResponse()
   */
  assertDispatchedAfterResponse(command: FakeMatcher, callback?: CommandPredicate): void {
    this.assertRecorded(
      this.dispatchedAfterResponse(command, callback),
      this.dispatchedAfterResponse(command),
      command,
      'dispatched after sending the response'
    );
  }

  /**
   * Assert a command was NOT parked for after-response dispatch.
   * Laravel: BusFake::assertNotDispatchedAfterResponse()
   */
  assertNotDispatchedAfterResponse(command: FakeMatcher, callback?: CommandPredicate): void {
    const matching = this.dispatchedAfterResponse(command, callback);

    if (matching.length > 0) {
      throw new Error(
        `The unexpected [${describeMatcher(command)}] command was dispatched after sending the response ` +
          `${matching.length} time(s).`
      );
    }
  }

  /**
   * Assert a command was parked for after-commit dispatch.
   */
  assertDispatchedAfterCommit(command: FakeMatcher, callback?: CommandPredicate): void {
    this.assertRecorded(
      this.dispatchedAfterCommit(command, callback),
      this.dispatchedAfterCommit(command),
      command,
      'dispatched after commit'
    );
  }

  /**
   * Assert a command was NOT parked for after-commit dispatch.
   */
  assertNotDispatchedAfterCommit(command: FakeMatcher, callback?: CommandPredicate): void {
    const matching = this.dispatchedAfterCommit(command, callback);

    if (matching.length > 0) {
      throw new Error(
        `The unexpected [${describeMatcher(command)}] command was dispatched after commit ${matching.length} time(s).`
      );
    }
  }

  /**
   * Assert a chain of commands was dispatched, in order. The first entry is
   * the head matcher, the remaining entries describe the chained jobs
   * (classes, names or predicates) exactly as the chain was built.
   * Laravel: BusFake::assertChained()
   */
  assertChained(expectedChain: FakeMatcher[]): void {
    if (expectedChain.length === 0) {
      throw new Error('assertChained expects at least the head of the expected chain.');
    }

    const [head, ...tail] = expectedChain;
    const records = this.dispatched(head);

    if (records.length === 0) {
      throw new Error(`The expected [${describeMatcher(head)}] command was not dispatched.\n${this.dispatchSummary()}`);
    }

    const matched = records.some(
      (record) =>
        record.chain.length === tail.length &&
        tail.every((entry, index) => matchesRecord(record.chain[index] as object, entry))
    );

    if (!matched) {
      throw new Error(`The expected chain was not dispatched.\nChained commands: ${this.chainSummary()}`);
    }
  }

  /**
   * Assert a batch was dispatched. An array of job matchers must match a
   * recorded batch exactly (count, order, classes/payloads); a predicate
   * receives the recorded PendingBatchFake for free-form checks.
   * Laravel: BusFake::assertBatched()
   */
  assertBatched(matcher: FakeMatcher[] | ((batch: PendingBatchFake) => boolean)): void {
    const matching =
      typeof matcher === 'function'
        ? this.batched(matcher)
        : this.batched((batch) => this.batchHasJobs(batch, matcher));

    if (matching.length === 0) {
      const wanted =
        typeof matcher === 'function'
          ? 'the expected batch'
          : `[${matcher.map((job) => describeMatcher(job)).join(', ')}]`;

      throw new Error(`The expected batch ${wanted} was not dispatched.\nBatches: ${this.batchSummary()}`);
    }
  }

  /**
   * Assert a job was included in a dispatched batch (Laravel 13). The second
   * argument narrows by payload predicate or asserts an exact batched count
   * when numeric. Laravel: BusFake::assertBatchedJob()
   */
  assertBatchedJob(job: FakeMatcher, callback?: CommandPredicate | number): void {
    if (typeof callback === 'number') {
      const count = this.batchedJobs(job).length;

      if (count !== callback) {
        throw new Error(
          `The expected [${describeMatcher(job)}] job was batched ${count} time(s) instead of ${callback}.`
        );
      }

      return;
    }

    if (this.batchedJobs(job, callback).length === 0) {
      throw new Error(`The expected [${describeMatcher(job)}] job was not batched.\nBatches: ${this.batchSummary()}`);
    }
  }

  /**
   * Assert the number of batches that have been dispatched.
   * Laravel: BusFake::assertBatchCount()
   */
  assertBatchCount(count: number): void {
    if (this.batches.length !== count) {
      throw new Error(
        `Only [${this.batches.length}] batches were dispatched instead of [${count}].\nBatches: ${this.batchSummary()}`
      );
    }
  }

  /**
   * Assert no batches were dispatched.
   * Laravel: BusFake::assertNothingBatched()
   */
  assertNothingBatched(): void {
    if (this.batches.length > 0) {
      const names = this.batches.flatMap((batch) => batch.recordedJobs().map((job) => job.displayName()));

      throw new Error(`The following batched jobs were dispatched unexpectedly:\n- ${names.join('\n- ')}\n`);
    }
  }

  /**
   * Assert nothing was dispatched and no batch was placed.
   * Laravel: BusFake::assertNothingPlaced()
   */
  assertNothingPlaced(): void {
    this.assertNothingDispatched();
    this.assertNothingBatched();
  }

  // ==================== Internals ====================

  protected pushRecord(
    list: DispatchedCommandRecord[],
    channel: BusDispatchChannel,
    command: object,
    extras: Partial<Pick<DispatchedCommandRecord, 'queued' | 'chain'>> = {}
  ): void {
    list.push({
      command,
      name: this.commandName(command),
      channel,
      queued: extras.queued ?? false,
      chain: extras.chain ?? [],
      dispatchedAt: Date.now(),
    });
  }

  protected commandName(command: object): string {
    return (command as any).displayName?.() ?? command.constructor?.name ?? Object.prototype.toString.call(command);
  }

  protected allRecords(): DispatchedCommandRecord[] {
    return [...this.commands, ...this.commandsSync, ...this.commandsAfterResponse, ...this.commandsAfterCommit];
  }

  protected filterRecords(
    records: readonly DispatchedCommandRecord[],
    command?: FakeMatcher,
    callback?: CommandPredicate
  ): DispatchedCommandRecord[] {
    return records.filter(
      (record) =>
        (command === undefined || matchesRecord(record.command, command)) &&
        (callback === undefined || Boolean(callback(record.command)))
    );
  }

  protected filterJobs(jobs: readonly Job[], job?: FakeMatcher, callback?: CommandPredicate): Job[] {
    return jobs.filter(
      (candidate) =>
        (job === undefined || matchesRecord(candidate, job)) && (callback === undefined || Boolean(callback(candidate)))
    );
  }

  protected batchHasJobs(batch: PendingBatchFake, expectedJobs: FakeMatcher[]): boolean {
    const jobs = batch.recordedJobs();

    return (
      jobs.length === expectedJobs.length && expectedJobs.every((entry, index) => matchesRecord(jobs[index], entry))
    );
  }

  protected dispatchSummary(): string {
    const records = this.allRecords();

    if (records.length === 0) {
      return 'No commands were dispatched.';
    }

    return `Dispatched commands: ${this.recordSummary(records)}`;
  }

  protected recordSummary(records: readonly DispatchedCommandRecord[], separator = ', '): string {
    return records.map((record) => `${record.name} (${record.channel})`).join(separator);
  }

  protected chainSummary(): string {
    const chains = this.commands.filter((record) => record.chain.length > 0);

    if (chains.length === 0) {
      return 'none were chained';
    }

    return chains
      .map((record) => `${record.name} -> [${record.chain.map((job) => this.commandName(job)).join(', ')}]`)
      .join('; ');
  }

  protected batchSummary(): string {
    if (this.batches.length === 0) {
      return 'none were dispatched';
    }

    return this.batches
      .map(
        (batch, index) =>
          `#${index + 1} [${batch.recordedName() || 'unnamed'}]: ${batch
            .recordedJobs()
            .map((job) => job.constructor.name)
            .join(', ')}`
      )
      .join('; ');
  }
}
