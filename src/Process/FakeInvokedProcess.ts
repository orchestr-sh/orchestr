/**
 * FakeInvokedProcess
 *
 * The background handle a faked `start()` returns. It plays out a
 * FakeProcessDescription without a child process: `running()` answers for
 * the described number of iterations, releasing one staged line of output
 * per call, `output()`/`latestOutput()` read those same staged lines in
 * full and incrementally, `signal()` records what it was given, and
 * `wait()` / `waitUntil()` / `stop()` settle the fake immediately. Mirrors
 * Illuminate\Process\FakeInvokedProcess.
 *
 * Three deliberate differences from a real InvokedProcess:
 *  - `ensureNotTimedOut()` never fires: a fake has no runtime to exceed;
 *  - empty streams read back as `''` rather than Laravel's stray "\n";
 *  - the fake is not tracked by the factory, so `dispose()` only ever
 *    reaches real children.
 */

import { constants as osConstants } from 'node:os';
import type { ProcessOutputStream, ProcessOutputHandler, ProcessSignal } from './Contracts/InvokedProcess';
import type { ProcessResult as ProcessResultContract } from './Contracts/ProcessResult';
import type { InvokedProcessHandle } from './InvokedProcess';
import { FakeProcessDescription } from './FakeProcessDescription';
import { FakeProcessResult } from './FakeProcessResult';

export class FakeInvokedProcess implements InvokedProcessHandle {
  /**
   * A fake is always past "spawned", so startup is already settled
   */
  readonly startup: Promise<void> = Promise.resolve();

  /**
   * Resolves once the fake has no more lifecycle to play out
   */
  readonly settlement: Promise<void>;

  /**
   * The signals that have been received
   */
  protected receivedSignalList: ProcessSignal[] = [];

  /**
   * The number of times the process should still report that it is
   * "running"; null until the first running() call copies the budget.
   */
  protected remainingRunIterations: number | null = null;

  /**
   * Whether stop() has been called
   */
  protected stopped = false;

  /**
   * Whether the fake has finished its lifecycle
   */
  protected settled = false;

  /**
   * The real-time handler receiving the staged lines
   */
  protected outputHandler: ProcessOutputHandler | null = null;

  /**
   * The next unread standard output chunk
   */
  protected nextOutputIndex = 0;

  /**
   * The next unread error output chunk
   */
  protected nextErrorOutputIndex = 0;

  protected resolveSettlement: () => void = () => {};

  constructor(
    protected readonly commandLine: string,
    protected readonly description: FakeProcessDescription
  ) {
    this.settlement = new Promise<void>((resolve) => {
      this.resolveSettlement = resolve;
    });

    // A description with no running budget has already finished; leaving its
    // settlement pending would make pool cleanup wait forever.
    if (description.getRunIterations() <= 0) {
      this.finish();
    }
  }

  /**
   * Get the process id while the fake still runs, Symfony's getPid()
   */
  id(): number | null {
    this.invokeOutputHandlerWithNextLineOfOutput();

    return this.isLive() ? this.description.getProcessId() : null;
  }

  /**
   * Get the command line for the process
   */
  command(): string {
    return this.commandLine;
  }

  /**
   * Record a signal sent to the process
   */
  signal(signal: ProcessSignal): this {
    this.invokeOutputHandlerWithNextLineOfOutput();

    this.receivedSignalList.push(normalizeSignal(signal));

    return this;
  }

  /**
   * Determine if the fake received the given signal (name or number)
   */
  hasReceivedSignal(signal: ProcessSignal): boolean {
    return this.receivedSignalList.includes(normalizeSignal(signal));
  }

  /**
   * Every signal the fake received, in order
   */
  signals(): ProcessSignal[] {
    return [...this.receivedSignalList];
  }

  /**
   * Determine if the process is still running.
   *
   * Each call releases at most one staged output line through the handler.
   * Once the running budget is spent the remaining lines are flushed and
   * the fake settles.
   */
  running(): boolean {
    if (this.stopped) {
      return false;
    }

    this.invokeOutputHandlerWithNextLineOfOutput();

    this.remainingRunIterations ??= this.description.getRunIterations();

    if (this.remainingRunIterations === 0) {
      while (!this.stopped && this.invokeOutputHandlerWithNextLineOfOutput()) {
        // Flush everything the description still owes the handler.
      }

      this.finish();

      return false;
    }

    this.remainingRunIterations -= 1;

    return true;
  }

  /**
   * Get the standard output for the process
   */
  output(): string {
    this.latestOutput();

    return this.collectEmitted('out');
  }

  /**
   * Get the error output for the process
   */
  errorOutput(): string {
    this.latestErrorOutput();

    return this.collectEmitted('err');
  }

  /**
   * Get the latest standard output - the next staged line, once
   */
  latestOutput(): string {
    const chunks = this.description.getOutput();

    for (let i = this.nextOutputIndex; i < chunks.length; i++) {
      this.nextOutputIndex = i + 1;

      if (chunks[i].type === 'out') {
        return chunks[i].buffer;
      }
    }

    return '';
  }

  /**
   * Get the latest error output - the next staged line, once
   */
  latestErrorOutput(): string {
    const chunks = this.description.getOutput();

    for (let i = this.nextErrorOutputIndex; i < chunks.length; i++) {
      this.nextErrorOutputIndex = i + 1;

      if (chunks[i].type === 'err') {
        return chunks[i].buffer;
      }
    }

    return '';
  }

  /**
   * A fake never exceeds a timeout, so there is nothing to enforce
   */
  ensureNotTimedOut(): void {
    //
  }

  /**
   * Wait for the process to finish
   *
   * A handler receives every remaining staged line first, which is what
   * Laravel's synchronous loop does before returning the result.
   */
  async wait(handler?: ProcessOutputHandler): Promise<ProcessResultContract> {
    if (handler) {
      this.outputHandler = handler;
    }

    if (this.outputHandler) {
      while (this.invokeOutputHandlerWithNextLineOfOutput()) {
        //
      }
    }

    const result = this.predictProcessResult();

    this.finish();

    return result;
  }

  /**
   * Stop waiting as soon as the handler returns a truthy value
   */
  async waitUntil(handler?: ProcessOutputHandler): Promise<ProcessResultContract> {
    let shouldStop = false;

    if (handler) {
      this.outputHandler = (type, buffer) => {
        shouldStop = !!handler(type, buffer);
      };
    }

    if (this.outputHandler) {
      while (this.running() && !shouldStop) {
        // Ticks only matter while the description still owes a line: a
        // handler cannot signal on an empty tick, and JS must not spin on
        // iterations that can no longer change the outcome.
        if (!this.hasPendingOutput()) {
          break;
        }
      }
    }

    const result = this.predictProcessResult();

    this.finish();

    return result;
  }

  /**
   * Stop the process. A real child reports 128 + signal; the fake answers
   * with its described exit code, like Laravel does.
   */
  async stop(_timeout = 10, signal?: ProcessSignal): Promise<number | null> {
    if (signal !== undefined) {
      this.receivedSignalList.push(normalizeSignal(signal));
    }

    this.stopped = true;

    const exitCode = this.description.getExitCode();

    this.finish();

    return exitCode;
  }

  /**
   * Get the ultimate process result this fake reports
   */
  predictProcessResult(): FakeProcessResult {
    return this.description.toProcessResult(this.commandLine, this);
  }

  /**
   * Install the real-time output handler (PendingProcess wires the
   * run()/start() callback plus any output() registrations in here).
   */
  withOutputHandler(handler?: ProcessOutputHandler | null): this {
    this.outputHandler = handler ?? null;

    return this;
  }

  // ==================== Internals ====================

  /**
   * Deliver the next staged line to the handler and report whether one
   * was written - Laravel's invokeOutputHandlerWithNextLineOfOutput().
   */
  protected invokeOutputHandlerWithNextLineOfOutput(): boolean {
    const handler = this.outputHandler;

    if (!handler || this.stopped) {
      return false;
    }

    const chunks = this.description.getOutput();
    const index = this.nextPendingIndex();

    if (index === -1) {
      return false;
    }

    const chunk = chunks[index];

    if (chunk.type === 'out') {
      this.nextOutputIndex = index + 1;
    } else {
      this.nextErrorOutputIndex = index + 1;
    }

    handler(chunk.type, chunk.buffer);

    return true;
  }

  /**
   * The next chunk the handler has not received yet, or -1 when the
   * staged output is exhausted.
   *
   * Laravel tracks separate out/err pointers and starts scanning at the
   * smaller of the two, so interleaved lines stay in description order.
   */
  protected nextPendingIndex(): number {
    if (!this.outputHandler || this.stopped) {
      return -1;
    }

    const chunks = this.description.getOutput();
    const startingPoint = Math.min(this.nextOutputIndex, this.nextErrorOutputIndex);

    for (let i = startingPoint; i < chunks.length; i++) {
      if (chunks[i].type === 'out' && i >= this.nextOutputIndex) {
        return i;
      }

      if (chunks[i].type === 'err' && i >= this.nextErrorOutputIndex) {
        return i;
      }
    }

    return -1;
  }

  /**
   * Whether the handler still has a staged line to receive
   */
  protected hasPendingOutput(): boolean {
    return this.nextPendingIndex() !== -1;
  }

  /**
   * Everything of the given stream the fake has released so far
   */
  protected collectEmitted(type: ProcessOutputStream): string {
    const limit = type === 'out' ? this.nextOutputIndex : this.nextErrorOutputIndex;

    const collected = this.description
      .getOutput()
      .slice(0, limit)
      .filter((chunk) => chunk.type === type)
      .map((chunk) => chunk.buffer)
      .join('');

    return collected === '' ? collected : collected.replace(/\n+$/, '') + '\n';
  }

  /**
   * Mark the lifecycle as played out and release anyone awaiting it
   */
  protected finish(): void {
    if (this.settled) {
      return;
    }

    this.settled = true;
    this.remainingRunIterations = 0;

    this.resolveSettlement();
  }

  /**
   * Whether the fake still behaves like a live child (no side effects,
   * unlike running()).
   */
  protected isLive(): boolean {
    return !this.stopped && !this.settled;
  }
}

/**
 * Signals arrive as POSIX numbers or Node names; normalising to the name
 * makes hasReceivedSignal('SIGTERM') and hasReceivedSignal(15) agree.
 */
function normalizeSignal(signal: ProcessSignal): ProcessSignal {
  if (typeof signal !== 'number') {
    return signal;
  }

  const entry = Object.entries(osConstants.signals).find(([, number]) => number === signal);

  return entry ? (entry[0] as NodeJS.Signals) : signal;
}
