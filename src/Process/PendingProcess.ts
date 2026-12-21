/**
 * PendingProcess
 *
 * The fluent configuration object Laravel hands out from every `Process`
 * entry point. Collect a working directory, stdin, environment, timeouts,
 * quiet/tty flags and real-time output handlers, then invoke the process
 * with `run` (await the result) or `start` (get an InvokedProcess back).
 *
 * Mirrors Illuminate\Process\PendingProcess, but drives `node:child_process`
 * instead of Symfony's Process:
 *
 *  - Array commands spawn directly (shell: false) so user input is never
 *    parsed by a shell.
 *  - String commands are an explicit opt-in to shell execution and run via
 *    `sh -c` / `cmd /c`; nothing is interpolated into the string internally.
 *  - `false`/`null` environment values remove an inherited variable, matching
 *    Laravel's documented "provide the variable with a value of false".
 *  - Total and idle timeouts are enforced with timers that terminate the
 *    child and reject the pending wait with a ProcessTimedOutException.
 *
 * Since JS gives properties and methods a single namespace, the Laravel
 * public `$command` / `$path` / ... fields are reached through the
 * getCommand()/getPath()/... inspectors rather than as bare properties.
 */

import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { spawn } from 'node:child_process';
import type { ProcessOutputHandler } from './Contracts/InvokedProcess';
import type { ProcessResult as ProcessResultContract } from './Contracts/ProcessResult';
import type { Factory } from './Factory';
import { InvokedProcess } from './InvokedProcess';

export type ProcessCommand = string | string[];

/** Standard input payload; scalars are stringified, as Laravel does */
export type ProcessInput = string | number | boolean | null;

/**
 * Environment overrides. A `false` or `null` value removes an inherited
 * variable instead of setting it.
 */
export type ProcessEnvironment = Record<string, string | number | false | null>;

export class PendingProcess {
  protected pendingCommand: ProcessCommand | null = null;

  protected pendingPath: string | null = null;

  /** Total runtime budget in seconds; Laravel's default is 60. */
  protected timeoutSeconds: number | null = 60;

  protected idleTimeoutSeconds: number | null = null;

  protected pendingEnvironment: ProcessEnvironment = {};

  protected pendingInput: ProcessInput = null;

  protected quiet = false;

  protected ttyMode = false;

  protected spawnExtras: SpawnOptions = {};

  protected outputHandlers: ProcessOutputHandler[] = [];

  constructor(protected readonly factory: Factory) {}

  /**
   * Specify the command that will invoke the process.
   */
  command(command: ProcessCommand): this {
    this.pendingCommand = command;

    return this;
  }

  /**
   * Specify the working directory of the process.
   */
  path(path: string): this {
    this.pendingPath = path;

    return this;
  }

  /**
   * Specify the maximum number of seconds the process may run.
   *
   * A value of `null` (or `forever()`) disables the limit; `0` is treated
   * as "no limit" just like Symfony does.
   */
  timeout(seconds: number | null): this {
    this.timeoutSeconds = this.validateTimeout(seconds);

    return this;
  }

  /**
   * Specify the maximum number of seconds a process may go without output.
   */
  idleTimeout(seconds: number | null): this {
    this.idleTimeoutSeconds = this.validateTimeout(seconds);

    return this;
  }

  /**
   * Indicate that the process may run forever without timing out.
   */
  forever(): this {
    this.timeoutSeconds = null;

    return this;
  }

  /**
   * Set the additional environment variables for the process.
   *
   * Like Laravel the map replaces the previously configured one, and it
   * layers over the inherited environment when the child spawns; a
   * `false`/`null` value removes an inherited variable.
   */
  env(environment: ProcessEnvironment): this {
    this.pendingEnvironment = environment;

    return this;
  }

  /**
   * Set the standard input that should be provided when invoking the process.
   */
  input(input: ProcessInput): this {
    this.pendingInput = input;

    return this;
  }

  /**
   * Disable output for the process (capture nothing into the result).
   */
  quietly(): this {
    this.quiet = true;

    return this;
  }

  /**
   * Enable TTY mode, connecting the child's streams to the parent's.
   *
   * Node has no first-class TTY mode, so this is implemented by inheriting
   * the parent's stdio (the closest faithful behaviour); output cannot be
   * captured in this mode, matching Laravel's TTY semantics.
   */
  tty(tty: boolean = true): this {
    this.ttyMode = tty;

    return this;
  }

  /**
   * Set extra options handed to `child_process.spawn`.
   */
  options(options: SpawnOptions): this {
    this.spawnExtras = { ...this.spawnExtras, ...options };

    return this;
  }

  /**
   * Register a real-time output handler invoked for every stdout/stderr
   * chunk, exactly like the closure Laravel passes to run()/start().
   */
  output(handler: ProcessOutputHandler): this {
    this.outputHandlers.push(handler);

    return this;
  }

  /**
   * Determine whether TTY mode is supported on this platform.
   *
   * Laravel's Process::isTtySupported() requires /dev/tty and a writable
   * stdout; we approximate it by excluding Windows, the one platform where
   * TTY is explicitly unsupported.
   */
  supportsTty(): boolean {
    return process.platform !== 'win32';
  }

  /**
   * Inspect the configured command (Laravel's public `$command` property).
   */
  getCommand(): ProcessCommand | null {
    return this.pendingCommand;
  }

  /**
   * Inspect the configured working directory (Laravel's public `$path`).
   */
  getPath(): string | null {
    return this.pendingPath;
  }

  /**
   * Inspect the total runtime budget in seconds (Laravel's `$timeout`).
   */
  getTimeout(): number | null {
    return this.timeoutSeconds;
  }

  /**
   * Inspect the idle budget in seconds (Laravel's `$idleTimeout`).
   */
  getIdleTimeout(): number | null {
    return this.idleTimeoutSeconds;
  }

  /**
   * Inspect the configured environment overrides (Laravel's `$environment`).
   */
  getEnvironment(): ProcessEnvironment {
    return this.pendingEnvironment;
  }

  /**
   * Inspect the pending standard input (Laravel's `$input`).
   */
  getInput(): ProcessInput {
    return this.pendingInput;
  }

  /**
   * Whether output capture is disabled (Laravel's `$quietly`).
   */
  isQuiet(): boolean {
    return this.quiet;
  }

  /**
   * Whether TTY mode is enabled (Laravel's `$tty`).
   */
  isTty(): boolean {
    return this.ttyMode;
  }

  /**
   * Inspect the extra spawn options (Laravel's `$options`).
   */
  getOptions(): SpawnOptions {
    return this.spawnExtras;
  }

  /**
   * Run the process and await its result.
   *
   * @throws {ProcessTimedOutException} when the child exceeds its total or idle timeout
   */
  async run(command?: ProcessCommand, output?: ProcessOutputHandler): Promise<ProcessResultContract> {
    const invoked = await this.start(command, output);

    return invoked.wait();
  }

  /**
   * Start the process in the background, returning an InvokedProcess.
   */
  async start(command?: ProcessCommand, output?: ProcessOutputHandler): Promise<InvokedProcess> {
    if (command !== undefined && command !== null) {
      this.pendingCommand = command;
    }

    const resolved = this.pendingCommand;

    if (resolved === null || resolved === '' || (Array.isArray(resolved) && resolved.length === 0)) {
      throw new Error('A process command is required to invoke the process.');
    }

    if (this.ttyMode && !this.supportsTty()) {
      throw new Error('TTY mode is not supported on Windows platform.');
    }

    if (this.quiet && this.idleTimeoutSeconds !== null) {
      // Symfony forbids an idle timeout while output is disabled (it needs
      // the output stream to know when the process last spoke).
      throw new Error('Idle timeout cannot be set while the output is disabled.');
    }

    const child = this.toChildProcess(resolved);

    const handlers = output ? [...this.outputHandlers, output] : [...this.outputHandlers];

    const invoked = new InvokedProcess(child, {
      command: this.commandLineFor(resolved),
      timeout: this.timeoutSeconds,
      idleTimeout: this.idleTimeoutSeconds,
      quiet: this.quiet || this.ttyMode,
      input: this.pendingInput === null ? null : String(this.pendingInput),
      handlers,
      tracker: this.factory,
    });

    // Surface spawn failures (missing executable, bad cwd) as a rejected
    // promise rather than an unhandled 'error' event.
    await invoked.startup;

    return invoked;
  }

  /**
   * Spawn the underlying Node child for the configured command.
   */
  protected toChildProcess(command: ProcessCommand): ChildProcess {
    const options: SpawnOptions = {
      ...(this.pendingPath ? { cwd: this.pendingPath } : {}),
      env: this.buildEnvironment(),
      shell: typeof command === 'string',
      ...this.spawnExtras,
    };

    // TTY mode inherits the parent's streams instead of piping.
    if (this.ttyMode) {
      options.stdio = 'inherit';
    }

    if (Array.isArray(command)) {
      const [file, ...args] = command;

      return spawn(file, args, options);
    }

    return spawn(command, options);
  }

  /**
   * Compose the child environment: a copy of the parent's with overrides
   * applied and requested variables deleted. Passing a full env object to
   * spawn means removed keys are genuinely absent from the child.
   */
  protected buildEnvironment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };

    for (const [key, value] of Object.entries(this.pendingEnvironment)) {
      if (value === false || value === null) {
        delete env[key];
      } else {
        env[key] = String(value);
      }
    }

    return env;
  }

  /**
   * The command line shown on results and exceptions. Arrays are rendered
   * with Symfony's shell-style argument quoting so the string stays faithful
   * (it is display-only and never executed); strings are shown verbatim.
   */
  protected commandLineFor(command: ProcessCommand): string {
    if (typeof command === 'string') {
      return command;
    }

    return command.map((part) => escapeArgument(String(part))).join(' ');
  }

  protected validateTimeout(seconds: number | null): number | null {
    if (seconds === null) {
      return null;
    }

    if (seconds < 0) {
      throw new Error('The timeout value must be a valid positive integer or float number.');
    }

    return seconds === 0 ? null : seconds;
  }
}

/**
 * Unix shell argument quoting (single quotes, embedded quotes re-wrapped),
 * mirroring Symfony Process::escapeArgument. Used only to render a readable
 * command line for results and error messages.
 */
function escapeArgument(argument: string): string {
  if (argument === '') {
    return "''";
  }

  return `'${argument.replace(/'/g, `'\\''`)}'`;
}
