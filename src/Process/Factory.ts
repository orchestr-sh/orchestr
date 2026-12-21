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
 * Faking (`fake`, `result`, `describe`, `sequence`, assertions,
 * `preventStrayProcesses`) lives in a separate ticket; the recording seams
 * below are the only hooks reserved for it. Pools and pipes (`pool`,
 * `concurrently`, `pipe`) fan out over the same PendingProcess builder.
 *
 * @example
 * ```typescript
 * const result = await Process.run(['ls', '-la']);
 *
 * const invoked = await Process.timeout(120).start(['bash', 'import.sh']);
 * const final = await invoked.wait();
 * ```
 */

import type { ProcessOutputHandler } from './Contracts/InvokedProcess';
import type { ProcessResult as ProcessResultContract } from './Contracts/ProcessResult';
import type { InvokedProcess } from './InvokedProcess';
import type { ProcessCommand, ProcessEnvironment, ProcessInput } from './PendingProcess';
import type { PipeCommands, PipeConfigurer, PipeOutputHandler } from './Pipe';
import type { PoolCommands, PoolConfigurer, PoolOutputHandler } from './Pool';
import type { ProcessPoolResults } from './ProcessPoolResults';
import { PendingProcess } from './PendingProcess';
import { Pipe } from './Pipe';
import { Pool } from './Pool';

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
   * Create a new pending process associated with this factory.
   */
  newPendingProcess(): PendingProcess {
    return new PendingProcess(this);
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
   */
  async start(command?: ProcessCommand, output?: ProcessOutputHandler): Promise<InvokedProcess> {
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
