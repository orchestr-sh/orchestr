import type { Application } from '@/Foundation/Application';
/**
 * ConcurrencyManager
 *
 * Resolves concurrency drivers by name and forwards the Driver contract,
 * mirroring Laravel's Illuminate\Concurrency\ConcurrencyManager (a
 * MultipleInstanceManager over `config('concurrency.default')`).
 *
 * Built-in drivers:
 *
 * - `process` (default, like Laravel 13): each task in a supervised Node
 *   child process; real cross-process parallelism.
 * - `worker`: each task in a worker_threads worker; real cross-thread
 *   parallelism with native structured clone transfer.
 * - `sync`: sequential in the parent; deterministic parity for tests and
 *   captured-closure tasks that cannot be serialized.
 *
 * `extend()` registers custom drivers without touching this class (OCP), and
 * `defer()` returns the registered DeferredCallback so callers can name it.
 * Deferred groups execute on the driver that deferred them, once the active
 * HTTP request or console command terminates.
 *
 * @example
 * ```typescript
 * const [users, orders] = await manager.run([
 *   () => countUsers(),
 *   () => countOrders(),
 * ], 30);
 *
 * manager.defer({ audit: () => writeAuditLog() });
 * ```
 */
import { Env } from '@/Foundation/Env/Env';
import type { ConcurrencyDriver, ConcurrencyResult, ConcurrencyTaskList, ConcurrencyTimeout } from './Contracts/Driver';
import { DeferredCallback } from './DeferredCallback';
import { DeferredCallbackRegistry } from './DeferredCallbackRegistry';
import { ProcessDriver } from './Drivers/ProcessDriver';
import { SyncDriver } from './Drivers/SyncDriver';
import { WorkerDriver } from './Drivers/WorkerDriver';
import { ConcurrencyException } from './Exceptions/ConcurrencyException';

/**
 * Configuration the manager reads from `config('concurrency.*')` with these
 * defaults (Laravel: config/concurrency.php `'default' => env('CONCURRENCY_DRIVER', 'process')`).
 */
export const CONCURRENCY_DEFAULTS = {
  default: 'process',
} as const;

/**
 * Everything a driver factory receives: the shared deferred registry, the
 * application base path module tasks resolve against, and the app (nullable
 * for the standalone/facade-fallback manager).
 */
export interface ConcurrencyDriverContext {
  app: Application | null;
  registry: DeferredCallbackRegistry;
  basePath: string;
}

export type ConcurrencyDriverFactory = (context: ConcurrencyDriverContext) => ConcurrencyDriver;

export class ConcurrencyManager {
  /** Instantiated drivers, resolved lazily per name. */
  protected drivers = new Map<string, ConcurrencyDriver>();

  /** Custom driver factories registered through extend(). */
  protected customDrivers = new Map<string, ConcurrencyDriverFactory>();

  /** Shared deferred-callback registry ('concurrency.deferred' binding). */
  public readonly registry: DeferredCallbackRegistry;

  constructor(
    protected readonly container: Application | null = null,
    registry?: DeferredCallbackRegistry
  ) {
    this.registry = registry ?? new DeferredCallbackRegistry();
  }

  /**
   * Resolve a driver by name, defaulting to the configured driver.
   * Laravel: ConcurrencyManager::driver()
   */
  driver(name?: string): ConcurrencyDriver {
    const driverName = name ?? this.getDefaultDriver();

    const cached = this.drivers.get(driverName);

    if (cached) {
      return cached;
    }

    const created = this.createDriver(driverName);
    this.drivers.set(driverName, created);

    return created;
  }

  /**
   * The default driver name: `concurrency.default` config, then the
   * CONCURRENCY_DRIVER environment variable, then 'process' - Laravel 13's
   * resolution order for `config/concurrency.php`.
   */
  getDefaultDriver(): string {
    const fromConfig = this.configValue('concurrency.default');

    if (typeof fromConfig === 'string' && fromConfig !== '') {
      return fromConfig;
    }

    const fromEnv = Env.get('CONCURRENCY_DRIVER');

    if (typeof fromEnv === 'string' && fromEnv !== '') {
      return fromEnv;
    }

    return CONCURRENCY_DEFAULTS.default;
  }

  /**
   * Override the default driver name (config write-through).
   * Laravel: ConcurrencyManager::setDefaultInstance()
   */
  setDefaultDriver(name: string): void {
    if (this.container !== null && this.container.bound('config')) {
      this.container.make<{ set(key: string, value: unknown): void }>('config').set('concurrency.default', name);
      return;
    }

    this.fallbackDefault = name;
  }

  private fallbackDefault: string | null = null;

  /**
   * Register a custom concurrency driver.
   * Laravel: ConcurrencyManager::extend()
   */
  extend(name: string, factory: ConcurrencyDriverFactory): this {
    this.customDrivers.set(name, factory);
    this.drivers.delete(name);

    return this;
  }

  /**
   * Run the tasks on the given (or default) driver; results keep the caller's
   * shape - positional array for array input, same-key record for keyed
   * input.
   */
  async run(tasks: ConcurrencyTaskList, timeout?: ConcurrencyTimeout): Promise<ConcurrencyResult> {
    return this.driver().run(tasks, timeout);
  }

  /**
   * Defer the tasks to run (concurrently on the active driver) after the
   * response/command terminates. Returns the registered callback.
   * Laravel: Concurrency::defer()
   */
  defer(tasks: ConcurrencyTaskList, options: { name?: string; always?: boolean } = {}): DeferredCallback {
    return this.driver().defer(tasks, options);
  }

  /**
   * Drain any pending deferred callbacks in the active scope (console/test
   * shutdown paths call this to await deferred work before exiting).
   */
  flushDeferred(): Promise<void> {
    return this.registry.flush();
  }

  /**
   * Terminate all in-flight workers/children across every created driver.
   */
  async dispose(): Promise<void> {
    await Promise.all([...this.drivers.values()].map((driver) => driver.dispose()));
  }

  /**
   * Synchronous variant for process 'exit' hooks.
   */
  disposeSync(): void {
    for (const driver of this.drivers.values()) {
      const withSync = driver as ConcurrencyDriver & { disposeSync?: () => void };

      withSync.disposeSync?.();
    }
  }

  /**
   * Total live execution resources across drivers (leak-check seam).
   */
  activeCount(): number {
    let total = 0;

    for (const driver of this.drivers.values()) {
      const withCount = driver as ConcurrencyDriver & { activeCount?: () => number };

      total += withCount.activeCount?.() ?? 0;
    }

    return total;
  }

  /**
   * Build a driver instance: custom factories first, then the built-in
   * process/worker/sync trio.
   */
  protected createDriver(name: string): ConcurrencyDriver {
    const context = this.context();
    const custom = this.customDrivers.get(name);

    if (custom) {
      return custom(context);
    }

    switch (name) {
      case 'sync':
        return new SyncDriver(context.registry, context.basePath);
      case 'process':
        return new ProcessDriver(context.registry, context.basePath, {
          nodePath: this.processNodePath(),
        });
      case 'worker':
        return new WorkerDriver(context.registry, context.basePath);
      default:
        throw new ConcurrencyException(
          `Concurrency driver [${name}] is not defined. Available drivers: process, worker, sync` +
            (this.customDrivers.size > 0 ? `, ${Array.from(this.customDrivers.keys()).join(', ')}` : '') +
            '.'
        );
    }
  }

  /**
   * Optional Node executable for process-driver children
   * (`concurrency.process.node_path`).
   */
  protected processNodePath(): string | undefined {
    const value = this.configValue('concurrency.process.node_path');

    return typeof value === 'string' && value !== '' ? value : undefined;
  }

  protected context(): ConcurrencyDriverContext {
    return {
      app: this.container,
      registry: this.registry,
      basePath: this.basePath(),
    };
  }

  /**
   * The base path module tasks resolve against and children run in.
   */
  protected basePath(): string {
    if (this.container !== null) {
      return this.container.getBasePath();
    }

    return process.cwd();
  }

  /**
   * Read a dot-notation config value from the container, when a config
   * repository is bound.
   */
  protected configValue(key: string): unknown {
    if (this.container === null || !this.container.bound('config')) {
      return this.fallbackDefault !== null && key === 'concurrency.default' ? this.fallbackDefault : undefined;
    }

    return this.container.make<{ get(key: string, defaultValue?: unknown): unknown }>('config').get(key);
  }
}

/**
 * The process-wide default manager the Concurrency facade falls back to when
 * no application provides a `concurrency` binding (standalone scripts,
 * framework-internal use) - mirroring the Process component's defaultFactory.
 */
let standalone: ConcurrencyManager | null = null;

export function defaultConcurrencyManager(): ConcurrencyManager {
  standalone ??= new ConcurrencyManager(null);

  return standalone;
}
