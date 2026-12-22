/**
 * InvokedProcess
 *
 * A live handle around a spawned `node:child_process` child, shaped after
 * Illuminate\Process\InvokedProcess. Everything the component needs from a
 * running process lives here: stream capture (full and incremental), the
 * real-time output handlers, the total/idle timeout watchdogs, signals,
 * and the wait/waitUntil promises. Once the child closes, every listener,
 * timer and stream it touched is released - on success, failure, signal
 * and timeout alike.
 *
 * Since there is no Symfony Process underneath, timeout enforcement moves
 * from PHP's synchronous wait loop into Node timers: an expired budget
 * terminates the child (SIGTERM, then SIGKILL as insurance) and the
 * pending wait rejects with a ProcessTimedOutException carrying the
 * captured result.
 */

import type { ChildProcess } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import type {
  InvokedProcess as InvokedProcessContract,
  ProcessOutputHandler,
  ProcessOutputStream,
  ProcessSignal,
} from './Contracts/InvokedProcess';
import type { ProcessTimeoutType } from './Exceptions/ProcessTimedOutException';
import type { ProcessTracker } from './Factory';
import { ProcessStartFailedException } from './Exceptions/ProcessStartFailedException';
import { ProcessTimedOutException } from './Exceptions/ProcessTimedOutException';
import { ProcessResult } from './ProcessResult';

/**
 * How often the idle-timeout watchdog wakes up to compare the silence
 * window against its budget (Symfony checks on every loop tick; a timer
 * is the event-loop-native equivalent).
 */
const IDLE_CHECK_INTERVAL_MS = 25;

/**
 * Grace given to a SIGTERM'd child before the kill is escalated to
 * SIGKILL, so a stubborn process cannot outlive its timeout.
 */
const FORCE_KILL_GRACE_MS = 100;

export interface InvokedProcessOptions {
  /** Command line for display / results, escaped Laravel-style */
  command: string;

  /** Total runtime budget in seconds, null for forever */
  timeout: number | null;

  /** Silence budget in seconds, null when unused */
  idleTimeout: number | null;

  /** Whether output is disabled (quietly) */
  quiet: boolean;

  /** Stringified stdin payload, null when nothing is piped in */
  input: string | null;

  /** Real-time output handlers registered up front */
  handlers?: ProcessOutputHandler[];

  /** The factory tracking this process for dispose() */
  tracker?: ProcessTracker;
}

/**
 * What a started process exposes to the pool and the factory: Laravel's
 * contract plus the promise seams Node needs. FakeInvokedProcess
 * implements it as well, so pools, pipes and assertions drive faked and
 * real children through one type.
 */
export interface InvokedProcessHandle extends InvokedProcessContract {
  /** Settles when the OS accepted the spawn (a fake is scripted already) */
  readonly startup: Promise<void>;

  /** Settles when the process finished and released its resources */
  readonly settlement: Promise<void>;

  /** Stop the process if it is still running */
  stop(timeout?: number, signal?: ProcessSignal): Promise<number | null>;
}

export class InvokedProcess implements InvokedProcessHandle {
  /**
   * Resolve once the child has been spawned by the OS; reject with a
   * ProcessStartFailedException when spawning itself fails.
   */
  readonly startup: Promise<void>;

  /**
   * Resolve once the child closed and all its resources were released.
   */
  readonly settlement: Promise<void>;

  protected resolveStartup: () => void = () => {};

  protected rejectStartup: (error: Error) => void = () => {};

  protected resolveSettlement: () => void = () => {};

  protected readonly commandLine: string;

  protected readonly timeoutSeconds: number | null;

  protected readonly idleTimeoutSeconds: number | null;

  protected readonly quiet: boolean;

  protected stdoutBuffer = '';

  protected stderrBuffer = '';

  protected incrementalOutOffset = 0;

  protected incrementalErrOffset = 0;

  protected readonly startedAt: number = Date.now();

  protected lastOutputAt: number = this.startedAt;

  protected handlers: ProcessOutputHandler[] = [];

  protected spawned = false;

  protected terminated = false;

  protected closed = false;

  protected exitCode: number | null = null;

  protected termSignal: NodeJS.Signals | null = null;

  protected timedOutVia: ProcessTimeoutType | null = null;

  protected totalTimer: NodeJS.Timeout | null = null;

  protected idleTimer: NodeJS.Timeout | null = null;

  protected killTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly child: ChildProcess,
    protected readonly options: InvokedProcessOptions
  ) {
    this.commandLine = options.command;
    this.timeoutSeconds = options.timeout;
    this.idleTimeoutSeconds = options.idleTimeout;
    this.quiet = options.quiet;

    if (options.handlers) {
      this.handlers.push(...options.handlers);
    }

    this.startup = new Promise<void>((resolve, reject) => {
      this.resolveStartup = resolve;
      this.rejectStartup = reject;
    });

    this.settlement = new Promise<void>((resolve) => {
      this.resolveSettlement = resolve;
    });

    this.armTimeouts();

    child.once('spawn', this.onSpawn);
    child.on('error', this.onError);
    child.on('exit', this.onExit);
    child.on('close', this.onClose);

    child.stdout?.on('data', this.onStdoutData);
    child.stderr?.on('data', this.onStderrData);

    // Piped input is written once and closed - an unread stdin would
    // otherwise raise an unhandled EPIPE when the child walks away early.
    if (child.stdin) {
      child.stdin.on('error', () => {});

      if (options.input !== null) {
        child.stdin.write(options.input);
      }

      child.stdin.end();
    }

    options.tracker?.track(this);
  }

  /**
   * Get the process ID while the process is still running, like
   * Symfony's getPid(): null after termination.
   */
  id(): number | null {
    return this.running() ? (this.child.pid ?? null) : null;
  }

  /**
   * Get the command line for the process.
   */
  command(): string {
    return this.commandLine;
  }

  /**
   * Determine if the process is still running.
   */
  running(): boolean {
    return this.spawned && !this.terminated;
  }

  /**
   * Send a signal to the process.
   *
   * Throws for a process that is no longer running, matching Symfony's
   * "Cannot send signal on a non running process." guard.
   */
  signal(signal: ProcessSignal): this {
    if (!this.running()) {
      throw new Error('Cannot send signal on a non running process.');
    }

    this.child.kill(signal);

    return this;
  }

  /**
   * Stop the process if it is still running: SIGTERM first, the chosen
   * backup signal once the grace window closes. Resolves with the final
   * exit code, null when the process never produced one.
   */
  async stop(timeout = 10, signal: ProcessSignal = 9): Promise<number | null> {
    if (this.running()) {
      this.child.kill('SIGTERM');

      if (!(await this.hasSettledWithin(timeout * 1000))) {
        this.child.kill(signal);
        await this.settlement;
      }
    } else {
      await this.settlement;
    }

    return this.snapshotExitCode();
  }

  /**
   * Get the standard output captured so far.
   */
  output(): string {
    this.ensureOutputEnabled();

    return this.stdoutBuffer;
  }

  /**
   * Get the latest standard output - everything stdout since this method
   * was last called (Symfony's getIncrementalOutput()).
   */
  latestOutput(): string {
    this.ensureOutputEnabled();

    const latest = this.stdoutBuffer.slice(this.incrementalOutOffset);
    this.incrementalOutOffset = this.stdoutBuffer.length;

    return latest;
  }

  /**
   * Get the error output captured so far.
   */
  errorOutput(): string {
    this.ensureOutputEnabled();

    return this.stderrBuffer;
  }

  /**
   * Get the latest error output, incrementally like latestOutput().
   */
  latestErrorOutput(): string {
    this.ensureOutputEnabled();

    const latest = this.stderrBuffer.slice(this.incrementalErrOffset);
    this.incrementalErrOffset = this.stderrBuffer.length;

    return latest;
  }

  /**
   * Ensure that the process has not timed out.
   *
   * Called from a caller's polling loop (Laravel's documented async
   * pattern), this terminates the child and throws when either budget has
   * lapsed; a timeout recorded by the internal watchdogs throws right away.
   */
  ensureNotTimedOut(): void {
    if (this.timedOutVia) {
      throw this.buildTimeoutException(this.timedOutVia);
    }

    if (!this.running()) {
      return;
    }

    const now = Date.now();

    if (this.timeoutSeconds !== null && this.timeoutSeconds * 1000 < now - this.startedAt) {
      this.stopForTimeout('general');
      throw this.buildTimeoutException('general');
    }

    if (this.idleTimeoutSeconds !== null && this.idleTimeoutSeconds * 1000 < now - this.lastOutputAt) {
      this.stopForTimeout('idle');
      throw this.buildTimeoutException('idle');
    }
  }

  /**
   * Wait for the process to finish and take a snapshot of the result.
   *
   * A stream handler may be passed to gather output in real time while
   * waiting, exactly like Laravel's `wait(fn ($type, $output) => ...)`.
   *
   * @throws {ProcessTimedOutException} when the process was killed for exceeding its timeout
   */
  async wait(handler?: ProcessOutputHandler): Promise<ProcessResult> {
    if (handler) {
      this.addHandler(handler);
    }

    await this.settlement;

    if (this.timedOutVia) {
      throw this.buildTimeoutException(this.timedOutVia);
    }

    return this.toResult();
  }

  /**
   * Stop waiting as soon as the given handler returns a truthy value.
   *
   * The process keeps running when the wait stops early; the returned
   * result is the snapshot taken at that moment (failed, no exit code
   * yet). Without a truthy signal this behaves like wait().
   *
   * @throws {ProcessTimedOutException} when the wait ends on a timed-out process
   */
  async waitUntil(handler?: ProcessOutputHandler): Promise<ProcessResult> {
    if (!handler) {
      return this.wait();
    }

    let resolveReady: () => void = () => {};

    const ready = new Promise<'ready'>((resolve) => {
      resolveReady = () => resolve('ready');
    });

    const probe: ProcessOutputHandler = (type, output) => {
      if (handler(type, output)) {
        resolveReady();
      }
    };

    this.addHandler(probe);

    const outcome = await Promise.race([ready, this.settlement.then(() => 'settled' as const)]);

    this.removeHandler(probe);

    if (outcome === 'settled' && this.timedOutVia) {
      throw this.buildTimeoutException(this.timedOutVia);
    }

    return this.toResult();
  }

  /**
   * Take the immutable result snapshot for this process's current state.
   */
  toResult(): ProcessResult {
    return new ProcessResult({
      command: this.commandLine,
      exitCode: this.snapshotExitCode(),
      output: this.quiet ? '' : this.stdoutBuffer,
      errorOutput: this.quiet ? '' : this.stderrBuffer,
      process: this as InvokedProcessContract,
    });
  }

  /**
   * Register an additional real-time output handler (pool tickets reuse
   * this once pipes fan one callback out to many processes).
   */
  addHandler(handler: ProcessOutputHandler): void {
    this.handlers.push(handler);
  }

  /**
   * Detach a previously registered output handler.
   */
  removeHandler(handler: ProcessOutputHandler): void {
    const index = this.handlers.indexOf(handler);

    if (index !== -1) {
      this.handlers.splice(index, 1);
    }
  }

  // ==================== Lifecycle ====================

  protected onSpawn = (): void => {
    this.spawned = true;
    this.resolveStartup();
  };

  protected onError = (error: Error): void => {
    if (!this.spawned) {
      // A child that never spawned will not emit 'close', so release the
      // tracking/timers here before surfacing the startup failure.
      this.finalize();
      this.rejectStartup(new ProcessStartFailedException(this.commandLine, error));
      return;
    }

    // Post-spawn stream errors surface on the error stream, matching how
    // a write failure against a live pipe shows up in the captured output.
    this.receive('err', `${error.message}\n`);
  };

  protected onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    this.recordTermination(code, signal);
  };

  protected onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    this.recordTermination(code, signal);
    this.finalize();
  };

  protected onStdoutData = (chunk: Buffer | string): void => {
    this.receive('out', chunk.toString());
  };

  protected onStderrData = (chunk: Buffer | string): void => {
    this.receive('err', chunk.toString());
  };

  protected recordTermination(code: number | null, signal: NodeJS.Signals | null): void {
    this.terminated = true;

    if (code !== null) {
      this.exitCode = code;
    }

    if (signal !== null) {
      this.termSignal = signal;
    }
  }

  protected receive(type: ProcessOutputStream, text: string): void {
    this.lastOutputAt = Date.now();

    if (!this.quiet) {
      if (type === 'out') {
        this.stdoutBuffer += text;
      } else {
        this.stderrBuffer += text;
      }
    }

    for (const handler of [...this.handlers]) {
      handler(type, text);
    }
  }

  protected armTimeouts(): void {
    if (this.timeoutSeconds !== null) {
      this.totalTimer = setTimeout(() => this.stopForTimeout('general'), this.timeoutSeconds * 1000);
    }

    if (this.idleTimeoutSeconds !== null) {
      this.idleTimer = setInterval(() => {
        if (
          this.running() &&
          this.idleTimeoutSeconds !== null &&
          this.idleTimeoutSeconds * 1000 < Date.now() - this.lastOutputAt
        ) {
          this.stopForTimeout('idle');
        }
      }, IDLE_CHECK_INTERVAL_MS);
    }
  }

  /**
   * Record which budget expired and terminate the child; the close event
   * settles waiters, which then see the flag.
   */
  protected stopForTimeout(timeoutType: ProcessTimeoutType): void {
    if (this.timedOutVia) {
      return;
    }

    this.timedOutVia = timeoutType;

    if (this.closed) {
      return;
    }

    this.child.kill('SIGTERM');

    this.killTimer = setTimeout(() => {
      if (!this.terminated) {
        this.child.kill('SIGKILL');
      }
    }, FORCE_KILL_GRACE_MS);
  }

  /**
   * The exit code following the Unix convention Symfony applies: a child
   * killed by signal N reports 128 + N (143 for SIGTERM, 137 for
   * SIGKILL, ...), null while the process has not produced one.
   */
  protected snapshotExitCode(): number | null {
    if (!this.terminated && !this.closed) {
      return null;
    }

    if (this.exitCode !== null) {
      return this.exitCode;
    }

    if (this.termSignal === null) {
      return null;
    }

    const number = signalToNumber(this.termSignal);

    return number === null ? null : 128 + number;
  }

  protected buildTimeoutException(timeoutType: ProcessTimeoutType): ProcessTimedOutException {
    const seconds = timeoutType === 'idle' ? this.idleTimeoutSeconds : this.timeoutSeconds;

    return new ProcessTimedOutException(timeoutType, seconds ?? 0, this.toResult());
  }

  protected ensureOutputEnabled(): void {
    if (this.quiet) {
      throw new Error('Output has been disabled.');
    }
  }

  protected hasSettledWithin(ms: number): Promise<boolean> {
    if (this.closed) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), Math.max(0, ms));

      void this.settlement.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /**
   * Release everything the invocation held onto: watchdog timers, stream
   * and child listeners, and the stdin pipe. Runs exactly once per child.
   */
  protected finalize(): void {
    if (this.closed) {
      return;
    }

    this.closed = true;
    this.terminated = true;

    if (this.totalTimer) {
      clearTimeout(this.totalTimer);
      this.totalTimer = null;
    }

    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }

    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = null;
    }

    this.child.off('spawn', this.onSpawn);
    this.child.off('error', this.onError);
    this.child.off('exit', this.onExit);
    this.child.off('close', this.onClose);

    this.child.stdout?.off('data', this.onStdoutData);
    this.child.stderr?.off('data', this.onStderrData);

    if (this.child.stdin) {
      this.child.stdin.removeAllListeners('error');
      this.child.stdin.destroy();
    }

    this.handlers = [];

    this.options.tracker?.release(this);

    this.resolveSettlement();
  }
}

function signalToNumber(signal: NodeJS.Signals): number | null {
  const number = (osConstants.signals as Record<string, number | undefined>)[signal];

  return number === undefined ? null : number;
}
