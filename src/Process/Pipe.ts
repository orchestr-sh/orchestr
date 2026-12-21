/**
 * Pipe
 *
 * Laravel's connected process pipeline. Mirrors Illuminate\Process\Pipe:
 * each process runs to completion and its stdout is handed to the next
 * process as stdin (spawned through PendingProcess/InvokedProcess, so the
 * stream is written and closed exactly once per child). A failed process
 * short-circuits the chain - its result is returned and nothing further is
 * spawned - while start failures and timeouts propagate unchanged.
 *
 * Like Pool, pipes accept a command list, a named record, or a configurer
 * callback, and empty or duplicate-key configurations fail deterministically
 * before any process is spawned.
 */

import type { ProcessOutputHandler, ProcessOutputStream } from './Contracts/InvokedProcess';
import type { ProcessResult as ProcessResultContract } from './Contracts/ProcessResult';
import type { Factory } from './Factory';
import type { ProcessCommand, ProcessEnvironment, ProcessInput } from './PendingProcess';
import type { PoolKey } from './Pool';
import { PendingProcess } from './PendingProcess';

/** A pipe defined by command list or named record */
export type PipeCommands = ProcessCommand[] | Record<string, ProcessCommand>;

/** A pipe defined by callback, like Laravel's `Process::pipe(fn (Pipe $pipe) => ...)` */
export type PipeConfigurer = (pipe: Pipe) => void;

/**
 * Pipe-wide output listener with the same `($type, $buffer, $key)` shape
 * as the pool's, the key identifying which piped process produced it.
 */
export type PipeOutputHandler = (type: ProcessOutputStream, output: string, key: PoolKey) => unknown;

interface PipeEntry {
  key: PoolKey;
  process: PendingProcess;
}

export class Pipe {
  /**
   * The callback that resolves the pending processes.
   */
  protected readonly callback: PipeConfigurer | null;

  /**
   * The pending processes waiting to run, in pipeline order.
   */
  protected pendingEntries: PipeEntry[] = [];

  /**
   * Registered keys so names and numeric indexes collide like PHP array keys.
   */
  protected readonly usedKeys = new Set<string>();

  /**
   * Index handed to the next unnamed process, mirroring `$pipe[] = ...`.
   */
  protected nextIndex = 0;

  /**
   * Whether the configurer callback has already contributed its commands.
   */
  protected configured = false;

  constructor(
    protected readonly factory: Factory,
    commands: PipeCommands | PipeConfigurer
  ) {
    if (typeof commands === 'function') {
      this.callback = commands;
    } else {
      this.callback = null;
      this.registerCommands(commands);

      if (this.pendingEntries.length === 0) {
        throw new Error('The process pipe must contain at least one process.');
      }
    }
  }

  /**
   * Add a process to the pipe with a key.
   */
  as(key: string): PendingProcess {
    if (typeof key !== 'string' || key.trim() === '') {
      throw new Error('The process pipe key must be a non-empty string.');
    }

    if (this.usedKeys.has(String(key))) {
      throw new Error(`The process pipe key "${key}" is already in use.`);
    }

    this.usedKeys.add(String(key));

    const process = this.factory.newPendingProcess();

    this.pendingEntries.push({ key, process });

    return process;
  }

  /**
   * Add a process to the pipe with the given command.
   */
  command(command: ProcessCommand): PendingProcess {
    return this.register(this.factory.command(command));
  }

  /**
   * Start defining a process in the pipe with a working directory.
   */
  path(path: string): PendingProcess {
    return this.register(this.factory.path(path));
  }

  /**
   * Start defining a process in the pipe with a total timeout in seconds.
   */
  timeout(seconds: number | null): PendingProcess {
    return this.register(this.factory.timeout(seconds));
  }

  /**
   * Start defining a process in the pipe with an idle timeout in seconds.
   */
  idleTimeout(seconds: number | null): PendingProcess {
    return this.register(this.factory.idleTimeout(seconds));
  }

  /**
   * Start defining a process in the pipe that runs without timing out.
   */
  forever(): PendingProcess {
    return this.register(this.factory.forever());
  }

  /**
   * Start defining a process in the pipe with the given environment.
   */
  env(environment: ProcessEnvironment): PendingProcess {
    return this.register(this.factory.env(environment));
  }

  /**
   * Start defining a process in the pipe with the given standard input.
   */
  input(input: ProcessInput): PendingProcess {
    return this.register(this.factory.input(input));
  }

  /**
   * Start defining a process in the pipe with output disabled.
   */
  quietly(): PendingProcess {
    return this.register(this.factory.quietly());
  }

  /**
   * Start defining a process in the pipe with TTY mode enabled.
   */
  tty(tty: boolean = true): PendingProcess {
    return this.register(this.factory.tty(tty));
  }

  /**
   * Start defining a process in the pipe with extra spawn options.
   */
  options(options: Record<string, any>): PendingProcess {
    return this.register(this.factory.options(options));
  }

  /**
   * Start defining a process in the pipe with a real-time output handler.
   */
  output(handler: ProcessOutputHandler): PendingProcess {
    return this.register(this.factory.output(handler));
  }

  /**
   * Run the processes in the pipe and resolve with the final result.
   *
   * Each child receives the previous child's stdout as its stdin; the
   * chain stops at the first failed process and returns that result.
   *
   * @throws {Error} when the pipe is empty, has duplicate keys or an entry without a command
   */
  async run(output?: PipeOutputHandler): Promise<ProcessResultContract> {
    if (!this.configured) {
      this.configured = true;

      this.callback?.(this);
    }

    if (this.pendingEntries.length === 0) {
      throw new Error('The process pipe must contain at least one process.');
    }

    // Validate before spawning anything, so configuration mistakes are
    // deterministic and never leave a child running.
    for (const { process } of this.pendingEntries) {
      const command = process.getCommand();

      if (command === null || command === '' || (Array.isArray(command) && command.length === 0)) {
        throw new Error('A process command is required to invoke the process.');
      }
    }

    const entries = this.pendingEntries.splice(0);
    let previous: ProcessResultContract | null = null;

    for (const { key, process } of entries) {
      if (previous !== null && previous.failed()) {
        // Laravel returns the failed result and never invokes the rest.
        return previous;
      }

      if (previous !== null) {
        // Connect this child's stdin to the previous child's stdout; the
        // InvokedProcess writes the payload and closes the stream.
        process.input(previous.output());
      }

      previous = await process.run(undefined, output ? (type, buffer) => output(type, buffer, key) : undefined);
    }

    if (previous === null) {
      throw new Error('The process pipe must contain at least one process.');
    }

    return previous;
  }

  /**
   * Register an unnamed pending process under the next numeric index.
   */
  protected register(process: PendingProcess): PendingProcess {
    const key = this.nextIndex++;

    this.usedKeys.add(String(key));
    this.pendingEntries.push({ key, process });

    return process;
  }

  /**
   * Seed the pipe from a command list or named record.
   */
  protected registerCommands(commands: PipeCommands): void {
    if (Array.isArray(commands)) {
      for (const command of commands) {
        this.command(command);
      }

      return;
    }

    for (const [key, command] of Object.entries(commands)) {
      this.as(key).command(command);
    }
  }
}
