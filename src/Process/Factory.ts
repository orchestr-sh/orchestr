/**
 * Factory - the entry point of the Process component.
 *
 * Mirrors Illuminate\Process\Factory: every fluent entry point
 * (`Process.path(...)`, `Process.timeout(...)`, `Process.command(...)`,
 * ...) mints a fresh PendingProcess, while `run`/`start` invoke one
 * immediately. The factory also tracks invoked processes so `dispose()`
 * can stop anything still running - the Node analogue of Symfony's
 * kill-on-destruct behaviour, which has no engine equivalent here.
 *
 * Faking is the testing half of the component: `fake()` installs command
 * patterns answered by `result()`, `describe()` or `sequence()` payloads
 * without ever spawning a child, every faked invocation is recorded for
 * `assertRan`/`assertRanTimes`/`assertDidntRun`/`assertRanInOrder`, and
 * `preventStrayProcesses()` turns an unmatched command into an error
 * instead of real execution. `stopFaking()` restores real execution, and
 * the test case calls it on teardown so fakes never leak between tests.
 *
 * Pools and pipes (`pool`, `concurrently`, `pipe`) fan out over the same
 * PendingProcess builder, so they are faked and recorded through it too.
 *
 * @example
 * ```typescript
 * Process.fake({ 'git *': Process.result('nothing to commit') });
 * Process.preventStrayProcesses();
 *
 * const result = await Process.run('git status');
 * result.output(); // 'nothing to commit\n'
 *
 * Process.assertRan('git status');
 * ```
 */

import type { ProcessOutputHandler } from './Contracts/InvokedProcess';
import type { ProcessResult as ProcessResultContract } from './Contracts/ProcessResult';
import type { FakeProcessDefinition, FakeProcessHandler, FakeProcessHandlerEntry } from './FakeProcessHandlers';
import type { FakeProcessOutput } from './FakeProcessResult';
import type { FakeProcessSequenceItem } from './FakeProcessSequence';
import type { InvokedProcess, InvokedProcessHandle } from './InvokedProcess';
import type { ProcessCommand, ProcessEnvironment, ProcessInput } from './PendingProcess';
import type { PipeCommands, PipeConfigurer, PipeOutputHandler } from './Pipe';
import type { PoolCommands, PoolConfigurer, PoolOutputHandler } from './Pool';
import type { ProcessPoolResults } from './ProcessPoolResults';
import { FakeProcessDescription } from './FakeProcessDescription';
import {
  commandMatches,
  fakeDefinitionSequences,
  mergeFakeHandlers,
  normalizeFakeHandlers,
} from './FakeProcessHandlers';
import { FakeProcessResult } from './FakeProcessResult';
import { FakeProcessSequence } from './FakeProcessSequence';
import { PendingProcess } from './PendingProcess';
import { Pipe } from './Pipe';
import { Pool } from './Pool';

/**
 * One faked invocation: the pending process that ran and the result it
 * reported - Laravel's `$recorded` pair.
 */
export type RecordedProcess = [PendingProcess, ProcessResultContract];

/**
 * What the assertions accept: a command string, an argument array, or a
 * predicate handed the pending process and its result.
 */
export type ProcessAssertion = ProcessCommand | ((pending: PendingProcess, result: ProcessResultContract) => unknown);

/**
 * The minimal surface InvokedProcess needs from its factory (tracking);
 * kept structural so PendingProcess/tests can pass any Factory.
 */
export interface ProcessTracker {
  track(invoked: InvokedProcess): void;

  release(invoked: InvokedProcess): void;
}

export class Factory implements ProcessTracker {
  /**
   * Invoked processes that have not settled yet, keyed by identity
   */
  protected running: Set<InvokedProcess> = new Set();

  /**
   * Whether invoked processes are being recorded for assertions
   */
  protected recording = false;

  /**
   * The recorded (pending process, result) pairs, in invocation order
   */
  protected recordedPairs: RecordedProcess[] = [];

  /**
   * The registered fake handlers, in registration order
   */
  protected fakeHandlers: FakeProcessHandlerEntry[] = [];

  /**
   * Whether an unmatched process throws instead of really running
   */
  protected preventStray = false;

  /**
   * Create a new pending process associated with this factory.
   *
   * The fake table travels with it, which is where faking hooks into
   * every entry point - including pools and pipes.
   */
  newPendingProcess(): PendingProcess {
    return new PendingProcess(this).withFakeHandlers(this.fakeHandlers);
  }

  /**
   * Specify the command for a new pending process.
   */
  command(command: ProcessCommand): PendingProcess {
    return this.newPendingProcess().command(command);
  }

  /**
   * Specify the working directory for a new pending process.
   */
  path(path: string): PendingProcess {
    return this.newPendingProcess().path(path);
  }

  /**
   * Specify the total timeout (seconds) for a new pending process.
   */
  timeout(seconds: number | null): PendingProcess {
    return this.newPendingProcess().timeout(seconds);
  }

  /**
   * Specify the idle timeout (seconds) for a new pending process.
   */
  idleTimeout(seconds: number | null): PendingProcess {
    return this.newPendingProcess().idleTimeout(seconds);
  }

  /**
   * Start a pending process that runs forever without timing out.
   */
  forever(): PendingProcess {
    return this.newPendingProcess().forever();
  }

  /**
   * Seed the environment for a new pending process.
   */
  env(environment: ProcessEnvironment): PendingProcess {
    return this.newPendingProcess().env(environment);
  }

  /**
   * Provide standard input for a new pending process.
   */
  input(input: ProcessInput): PendingProcess {
    return this.newPendingProcess().input(input);
  }

  /**
   * Start a pending process with output disabled.
   */
  quietly(): PendingProcess {
    return this.newPendingProcess().quietly();
  }

  /**
   * Start a pending process with TTY mode enabled.
   */
  tty(tty: boolean = true): PendingProcess {
    return this.newPendingProcess().tty(tty);
  }

  /**
   * Attach extra child_process.spawn options to a new pending process.
   */
  options(options: Record<string, any>): PendingProcess {
    return this.newPendingProcess().options(options);
  }

  /**
   * Register a real-time output handler on a new pending process.
   */
  output(handler: ProcessOutputHandler): PendingProcess {
    return this.newPendingProcess().output(handler);
  }

  /**
   * Whether TTY mode works on this platform.
   */
  supportsTty(): boolean {
    return this.newPendingProcess().supportsTty();
  }

  /**
   * Run a process and wait for its result.
   */
  async run(command?: ProcessCommand, output?: ProcessOutputHandler): Promise<ProcessResultContract> {
    return this.newPendingProcess().run(command, output);
  }

  /**
   * Start a process in the background.
   *
   * Returns a real InvokedProcess, or a FakeInvokedProcess while the
   * command is faked - both through the same handle contract.
   */
  async start(command?: ProcessCommand, output?: ProcessOutputHandler): Promise<InvokedProcessHandle> {
    return this.newPendingProcess().start(command, output);
  }

  /**
   * Start defining a pool of processes.
   *
   * Accepts a command list, a named record, or a configurer callback, as
   * Laravel's `Process::pool(...)` does; the entries start concurrently.
   */
  pool(commands: PoolCommands | PoolConfigurer): Pool {
    return new Pool(this, commands);
  }

  /**
   * Run a pool of processes and wait for them to finish executing.
   *
   * Results keep the keys the commands were declared with, and a failing
   * or timing-out command leaves no sibling running.
   */
  async concurrently(commands: PoolCommands | PoolConfigurer, output?: PoolOutputHandler): Promise<ProcessPoolResults> {
    return (await this.pool(commands).start(output)).wait();
  }

  /**
   * Run a series of piped processes, feeding each command's stdout into
   * the next command's stdin, and resolve with the final result.
   */
  async pipe(commands: PipeCommands | PipeConfigurer, output?: PipeOutputHandler): Promise<ProcessResultContract> {
    return new Pipe(this, commands).run(output);
  }

  // ==================== Faking ====================

  /**
   * Create a fake process result for use as a fake answer.
   *
   * Output may be a string or a list of lines; both normalise to text that
   * ends in exactly one newline, like a real stream.
   *
   * Laravel: Factory::result()
   */
  result(output: FakeProcessOutput = '', errorOutput: FakeProcessOutput = '', exitCode = 0): FakeProcessResult {
    return new FakeProcessResult('', exitCode, output, errorOutput);
  }

  /**
   * Begin describing a fake process lifecycle: staged output, running
   * iterations, signals and a final exit code, without a child.
   *
   * Laravel: Factory::describe()
   */
  describe(): FakeProcessDescription {
    return new FakeProcessDescription();
  }

  /**
   * Begin describing a fake process sequence: each matching invocation
   * takes the next result or description.
   *
   * Laravel: Factory::sequence()
   */
  sequence(processes: FakeProcessSequenceItem[] = []): FakeProcessSequence {
    return new FakeProcessSequence(processes);
  }

  /**
   * Indicate that processes should be faked.
   *
   * Without arguments every command answers with an empty successful
   * result; a callback becomes the catch-all; a map registers one fake per
   * command pattern (wildcards included), with the most specific pattern
   * answering a command. Patterns already registered that are not mentioned
   * stay in place, and recording restarts from an empty log so each test
   * asserts on its own invocations.
   *
   * Laravel: Factory::fake()
   */
  fake(definition?: FakeProcessDefinition | FakeProcessHandler | null): this {
    this.recording = true;
    this.recordedPairs = [];

    if (definition === null || definition === undefined || typeof definition === 'function') {
      this.fakeHandlers = normalizeFakeHandlers(definition);

      return this;
    }

    for (const sequence of fakeDefinitionSequences(definition)) {
      sequence.reset();
    }

    this.fakeHandlers = mergeFakeHandlers(this.fakeHandlers, normalizeFakeHandlers(definition));

    return this;
  }

  /**
   * Whether the factory answers processes from its fake table.
   */
  isFaking(): boolean {
    return this.fakeHandlers.length > 0;
  }

  /**
   * Drop the fake table, the stray guard, recording and the recorded pairs:
   * the factory behaves exactly like a fresh one again.
   *
   * Laravel relies on a fresh container per test; the default factory here
   * is process-wide, so faking needs an explicit reset (the TestCase calls
   * this on teardown). Use flushRecorded() to keep the log but start a new
   * recording round.
   */
  stopFaking(): this {
    this.fakeHandlers = [];
    this.recordedPairs = [];
    this.recording = false;
    this.preventStray = false;

    return this;
  }

  /**
   * Indicate that an exception should be thrown if any process is not
   * faked, raised before a child would be spawned.
   *
   * Laravel: Factory::preventStrayProcesses()
   */
  preventStrayProcesses(prevent = true): this {
    this.preventStray = prevent;

    return this;
  }

  /**
   * Determine if stray processes are being prevented.
   *
   * Laravel: Factory::preventingStrayProcesses()
   */
  preventingStrayProcesses(): boolean {
    return this.preventStray;
  }

  /**
   * Whether processes are being recorded, Laravel: Factory::isRecording()
   */
  isRecording(): boolean {
    return this.recording;
  }

  /**
   * Record a faked process when recording is on.
   *
   * Laravel: Factory::recordIfRecording()
   *
   * @internal
   */
  recordIfRecording(process: PendingProcess, result: ProcessResultContract): this {
    if (this.isRecording()) {
      this.record(process, result);
    }

    return this;
  }

  /**
   * Record one invoked process and the result it reported.
   *
   * Laravel: Factory::record()
   *
   * @internal
   */
  record(process: PendingProcess, result: ProcessResultContract): this {
    this.recordedPairs.push([process, result]);

    return this;
  }

  /**
   * The recorded (pending process, result) pairs, in invocation order.
   *
   * Laravel reaches for the public `$recorded` property; JS gives
   * properties and methods one namespace, so it is an accessor here.
   */
  recorded(): RecordedProcess[] {
    return [...this.recordedPairs];
  }

  /**
   * Forget every recorded invocation.
   */
  flushRecorded(): this {
    this.recordedPairs = [];

    return this;
  }

  // ==================== Assertions ====================

  /**
   * Assert that a process was recorded matching the command or truth test.
   *
   * Laravel: Factory::assertRan()
   */
  assertRan(matcher: ProcessAssertion): this {
    if (this.matched(matcher).length === 0) {
      throw new Error(`An expected process was not invoked.\nRecorded: ${describeRecorded(this.recordedPairs)}`);
    }

    return this;
  }

  /**
   * Assert that a process was recorded the given number of times.
   *
   * Laravel: Factory::assertRanTimes()
   */
  assertRanTimes(matcher: ProcessAssertion, times = 1): this {
    const count = this.matched(matcher).length;

    if (count !== times) {
      throw new Error(`An expected process ran ${count} times instead of ${times} times.`);
    }

    return this;
  }

  /**
   * Assert that the given processes were recorded, in this exact order and
   * count.
   *
   * Laravel: Factory::assertRanInOrder()
   */
  assertRanInOrder(matchers: ProcessAssertion[]): this {
    if (this.recordedPairs.length !== matchers.length) {
      throw new Error(
        `An expected process was not invoked. Recorded [${this.recordedPairs.length}] processes instead of [${matchers.length}].`
      );
    }

    matchers.forEach((matcher, index) => {
      const [process, result] = this.recordedPairs[index];

      if (!matchesAssertion(matcher, process, result)) {
        throw new Error(`An expected process (#${index + 1}) was not invoked.`);
      }
    });

    return this;
  }

  /**
   * Assert that a process was not recorded matching the command or test.
   *
   * Laravel: Factory::assertNotRan()
   */
  assertNotRan(matcher: ProcessAssertion): this {
    if (this.matched(matcher).length > 0) {
      throw new Error('An unexpected process was invoked.');
    }

    return this;
  }

  /**
   * Alias of assertNotRan, Laravel: Factory::assertDidntRun()
   */
  assertDidntRun(matcher: ProcessAssertion): this {
    return this.assertNotRan(matcher);
  }

  /**
   * Assert that no process was recorded at all.
   *
   * Laravel: Factory::assertNothingRan()
   */
  assertNothingRan(): this {
    if (this.recordedPairs.length > 0) {
      throw new Error(`An unexpected process was invoked: ${describeRecorded(this.recordedPairs)}.`);
    }

    return this;
  }

  /**
   * Recorded pairs answering an assertion matcher.
   */
  matched(matcher: ProcessAssertion): RecordedProcess[] {
    return this.recordedPairs.filter(([process, result]) => matchesAssertion(matcher, process, result));
  }

  /**
   * Record a started process so dispose() can reach it.
   *
   * @internal
   */
  track(invoked: InvokedProcess): void {
    this.running.add(invoked);
  }

  /**
   * Forget a process once it has settled.
   *
   * @internal
   */
  release(invoked: InvokedProcess): void {
    this.running.delete(invoked);
  }

  /**
   * Stop every tracked process that is still running.
   *
   * Node has no process destructors to lean on (Symfony's PHP component
   * kills children on __destruct), so applications and test suites call
   * this on shutdown to guarantee no orphaned children outlive them.
   */
  dispose(): void {
    for (const invoked of [...this.running]) {
      if (invoked.running()) {
        invoked.signal('SIGKILL');
      } else {
        this.release(invoked);
      }
    }
  }
}

/**
 * Whether a recorded pair answers an assertion matcher: predicates get the
 * pending process and its result, command matchers compare verbatim.
 */
function matchesAssertion(matcher: ProcessAssertion, process: PendingProcess, result: ProcessResultContract): boolean {
  return typeof matcher === 'function' ? !!matcher(process, result) : commandMatches(matcher, process);
}

/**
 * Assertion failure context: the commands that actually ran.
 */
function describeRecorded(pairs: RecordedProcess[]): string {
  if (pairs.length === 0) {
    return 'no processes';
  }

  return pairs.map(([, result]) => result.command()).join(', ');
}

/**
 * The process-wide default factory, used by the `Process` facade when no
 * application registered one - the same standalone escape hatch the HTTP
 * client facade offers.
 */
let defaultInstance: Factory | null = null;

export function defaultFactory(): Factory {
  if (!defaultInstance) {
    defaultInstance = new Factory();
  }

  return defaultInstance;
}
