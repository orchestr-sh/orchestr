/**
 * Pool
 *
 * Laravel's concurrent process pool. Mirrors Illuminate\Process\Pool:
 * commands can arrive as a plain list (numeric result keys), a named
 * record, or a configurer callback that mixes `as('name')` entries with
 * fluent `$pool->command(...)` registrations. Every entry inherits the
 * full PendingProcess option surface, `start()` spawns the whole pool
 * concurrently, and `run()`/`wait()` hand back ProcessPoolResults keyed
 * by the original numeric/string keys.
 *
 * Node adaptations (PHP leans on destructors; we cannot):
 *  - a child that fails to spawn gets every already-spawned sibling
 *    stopped and awaited before the error propagates from `start()`;
 *  - empty pools, duplicate keys and command-less entries fail
 *    deterministically before any process is spawned.
 */

import type { ProcessOutputHandler, ProcessOutputStream } from './Contracts/InvokedProcess';
import type { Factory } from './Factory';
import type { InvokedProcessHandle } from './InvokedProcess';
import type { ProcessEnvironment, ProcessInput, ProcessCommand } from './PendingProcess';
import type { ProcessPoolResults } from './ProcessPoolResults';
import { InvokedProcessPool } from './InvokedProcessPool';
import { PendingProcess } from './PendingProcess';

/** Numeric positions and `as()` names both key pool entries and results */
export type PoolKey = string | number;

/** A pool defined by command list or named record */
export type PoolCommands = ProcessCommand[] | Record<string, ProcessCommand>;

/** A pool defined by callback, like Laravel's `Process::pool(fn (Pool $pool) => ...)` */
export type PoolConfigurer = (pool: Pool) => void;

/**
 * Pool-wide output listener. Follows Laravel's `($type, $buffer, $key)`
 * signature, the key identifying which pooled process produced the chunk.
 */
export type PoolOutputHandler = (type: ProcessOutputStream, output: string, key: PoolKey) => unknown;

interface PoolEntry {
  key: PoolKey;
  process: PendingProcess;
}

export class Pool {
  /**
   * The callback that resolves the pending processes.
   */
  protected readonly callback: PoolConfigurer | null;

  /**
   * The pending processes waiting to be started, in declaration order.
   */
  protected pendingEntries: PoolEntry[] = [];

  /**
   * Registered keys (stringified) so numeric indexes and names collide the
   * same way array keys do in PHP.
   */
  protected readonly usedKeys = new Set<string>();

  /**
   * Index handed to the next unnamed process, mirroring `$pool[] = ...`.
   */
  protected nextIndex = 0;

  /**
   * Whether the configurer callback has already contributed its commands.
   */
  protected configured = false;

  /**
   * Whether start() has been called, so a retry never double-spawns.
   */
  protected started = false;

  constructor(
    protected readonly factory: Factory,
    commands: PoolCommands | PoolConfigurer
  ) {
    if (typeof commands === 'function') {
      this.callback = commands;
    } else {
      this.callback = null;
      this.registerCommands(commands);

      if (this.pendingEntries.length === 0) {
        throw new Error('The process pool must contain at least one process.');
      }
    }
  }

  /**
   * Add a process to the pool with a key.
   */
  as(key: string): PendingProcess {
    if (typeof key !== 'string' || key.trim() === '') {
      throw new Error('The process pool key must be a non-empty string.');
    }

    if (this.usedKeys.has(String(key))) {
      throw new Error(`The process pool key "${key}" is already in use.`);
    }

    this.usedKeys.add(String(key));

    const process = this.factory.newPendingProcess();

    this.pendingEntries.push({ key, process });

    return process;
  }

  /**
   * Add a process to the pool with the given command.
   */
  command(command: ProcessCommand): PendingProcess {
    return this.register(this.factory.command(command));
  }

  /**
   * Start defining a process in the pool with a working directory.
   */
  path(path: string): PendingProcess {
    return this.register(this.factory.path(path));
  }

  /**
   * Start defining a process in the pool with a total timeout in seconds.
   */
  timeout(seconds: number | null): PendingProcess {
    return this.register(this.factory.timeout(seconds));
  }

  /**
   * Start defining a process in the pool with an idle timeout in seconds.
   */
  idleTimeout(seconds: number | null): PendingProcess {
    return this.register(this.factory.idleTimeout(seconds));
  }

  /**
   * Start defining a process in the pool that runs without timing out.
   */
  forever(): PendingProcess {
    return this.register(this.factory.forever());
  }

  /**
   * Start defining a process in the pool with the given environment.
   */
  env(environment: ProcessEnvironment): PendingProcess {
    return this.register(this.factory.env(environment));
  }

  /**
   * Start defining a process in the pool with the given standard input.
   */
  input(input: ProcessInput): PendingProcess {
    return this.register(this.factory.input(input));
  }

  /**
   * Start defining a process in the pool with output disabled.
   */
  quietly(): PendingProcess {
    return this.register(this.factory.quietly());
  }

  /**
   * Start defining a process in the pool with TTY mode enabled.
   */
  tty(tty: boolean = true): PendingProcess {
    return this.register(this.factory.tty(tty));
  }

  /**
   * Start defining a process in the pool with extra spawn options.
   */
  options(options: Record<string, any>): PendingProcess {
    return this.register(this.factory.options(options));
  }

  /**
   * Start defining a process in the pool with a real-time output handler.
   */
  output(handler: ProcessOutputHandler): PendingProcess {
    return this.register(this.factory.output(handler));
  }

  /**
   * Start all of the processes in the pool.
   *
   * Every command is invoked before any startup is awaited, so the
   * children genuinely run side by side (faked commands settle straight
   * away through the same seam). If one fails to start, all
   * already-invoked siblings are stopped before the error propagates.
   *
   * @throws {Error} when the pool is empty, has duplicate keys or an entry without a command
   */
  async start(output?: PoolOutputHandler): Promise<InvokedProcessPool> {
    if (!this.configured) {
      this.configured = true;

      this.callback?.(this);
    }

    if (this.started) {
      throw new Error('The process pool has already been started.');
    }

    if (this.pendingEntries.length === 0) {
      throw new Error('The process pool must contain at least one process.');
    }

    // Validate the whole declaration before spawning anything, so a
    // configuration mistake is deterministic and leaves no children behind.
    for (const { process } of this.pendingEntries) {
      if (!(process instanceof PendingProcess)) {
        throw new Error('Process pool must only contain pending processes.');
      }

      const command = process.getCommand();

      if (command === null || command === '' || (Array.isArray(command) && command.length === 0)) {
        throw new Error('A process command is required to invoke the process.');
      }
    }

    this.started = true;

    const entries = this.pendingEntries.splice(0);
    const spawned: InvokedProcessHandle[] = [];

    const attempts = entries.map(({ key, process }) =>
      process
        // Bind the pool-wide listener to the declared key, Laravel's
        // `output($type, $buffer, $key)` wrapping.
        .start(undefined, output ? (type, buffer) => output(type, buffer, key) : undefined)
        .then((invoked) => {
          spawned.push(invoked);

          return invoked;
        })
    );

    // allSettled (not all) so no late spawn can slip past the cleanup below.
    const outcomes = await Promise.allSettled(attempts);
    const failure = outcomes.find((outcome) => outcome.status === 'rejected');

    if (failure) {
      await Promise.all(spawned.map((invoked) => (invoked.running() ? invoked.stop() : invoked.settlement)));

      throw (failure as PromiseRejectedResult).reason;
    }

    // outcomes share the entries order, keeping declared keys aligned.
    return new InvokedProcessPool(
      entries.map(
        (entry, index) => [entry.key, (outcomes[index] as PromiseFulfilledResult<InvokedProcessHandle>).value] as const
      )
    );
  }

  /**
   * Start and wait for the processes to finish.
   */
  async run(): Promise<ProcessPoolResults> {
    return (await this.start()).wait();
  }

  /**
   * Start and wait for the processes to finish.
   */
  async wait(): Promise<ProcessPoolResults> {
    return this.run();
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
   * Seed the pool from a command list or named record.
   */
  protected registerCommands(commands: PoolCommands): void {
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
