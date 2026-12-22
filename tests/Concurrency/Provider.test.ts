/**
 * Concurrency - container integration
 *
 * ConcurrencyServiceProvider binds the manager and the deferred registry; the
 * facade resolves them when an application provides a binding and falls back
 * to the process-wide default manager otherwise. Driver resolution honours
 * config/env, extend() adds custom drivers, and dispose() guarantees no child
 * or worker outlives the run.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConcurrencyDriver } from '@/Concurrency/Contracts/Driver';
import { ConcurrencyManager } from '@/Concurrency/ConcurrencyManager';
import { ConcurrencyServiceProvider } from '@/Concurrency/ConcurrencyServiceProvider';
import { DeferredCallbackRegistry } from '@/Concurrency/DeferredCallbackRegistry';
import { ConcurrencyException } from '@/Concurrency/Exceptions/ConcurrencyException';
import { Concurrency } from '@/Facades/Concurrency';
import { Application } from '@/Foundation/Application';
import { Config } from '@/Foundation/Config/Config';
import { Facade } from '@/Support/Facade';
import { concurrencyApp } from './support';

describe('ConcurrencyServiceProvider + facade', () => {
  let app: Application;

  beforeEach(async () => {
    app = await concurrencyApp({ default: 'sync' });
    Facade.setFacadeApplication(app);
  });

  afterEach(async () => {
    await app.make<ConcurrencyManager>('concurrency').dispose();
    Facade.setFacadeApplication(undefined as any);
    delete process.env.CONCURRENCY_DRIVER;
  });

  it('binds a singleton manager and shared deferred registry', () => {
    expect(app.bound('concurrency')).toBe(true);
    expect(app.bound('concurrency.deferred')).toBe(true);
    expect(app.make('concurrency')).toBe(app.make('concurrency'));

    const manager = app.make<ConcurrencyManager>('concurrency');
    const registry = app.make<DeferredCallbackRegistry>('concurrency.deferred');

    expect(manager.registry).toBe(registry);
    expect(registry).toBeInstanceOf(DeferredCallbackRegistry);
  });

  it('the facade runs against the bound manager', async () => {
    expect(await Concurrency.run({ a: () => 1, b: () => 2 })).toEqual({ a: 1, b: 2 });
    expect(Concurrency.driver()).toBe(app.make<ConcurrencyManager>('concurrency').driver());
  });

  it('the facade falls back to the default manager without an application', async () => {
    Facade.setFacadeApplication(undefined as any);

    const results = await Concurrency.driver('sync').run([() => 'standalone']);
    expect(results).toEqual(['standalone']);
  });

  it('resolves the default driver from config, then env, then process', async () => {
    const manager = app.make<ConcurrencyManager>('concurrency');
    expect(manager.getDefaultDriver()).toBe('sync');

    app.make<Config>('config').set('concurrency.default', 'worker');
    expect(manager.getDefaultDriver()).toBe('worker');

    const bare = new ConcurrencyManager(null);
    process.env.CONCURRENCY_DRIVER = 'sync';
    expect(bare.getDefaultDriver()).toBe('sync');
    delete process.env.CONCURRENCY_DRIVER;
    expect(bare.getDefaultDriver()).toBe('process'); // Laravel 13 default
  });

  it('rejects unknown drivers naming the available ones', () => {
    const manager = app.make<ConcurrencyManager>('concurrency');

    expect(() => manager.driver('amphp')).toThrowError(ConcurrencyException);
    expect(() => manager.driver('amphp')).toThrow(/Available drivers: process, worker, sync/);
  });

  it('supports custom drivers through extend()', async () => {
    const manager = app.make<ConcurrencyManager>('concurrency');
    const calls: string[] = [];

    class RecordingDriver implements ConcurrencyDriver {
      async run(tasks: any) {
        calls.push('recording-run');
        return (await manager.driver('sync').run(tasks)) as any;
      }
      defer(_tasks: any, options?: any) {
        calls.push('recording-defer');
        return manager.driver('sync').defer(_tasks, options);
      }
      async dispose() {
        calls.push('recording-dispose');
      }
    }

    manager.extend('recording', () => new RecordingDriver());

    expect(await manager.driver('recording').run(() => 'value')).toEqual(['value']);
    expect(calls).toEqual(['recording-run']);

    await manager.dispose();
    expect(calls).toEqual(['recording-run', 'recording-dispose']);
  });

  it('dispose() leaves no active resources and the driver stays usable', async () => {
    const manager = app.make<ConcurrencyManager>('concurrency');

    manager.driver('worker');
    manager.driver('process');

    await manager.run([() => 'x'], 5); // default sync driver

    await manager.dispose();

    expect(manager.activeCount()).toBe(0);
    expect(await manager.run(() => 'again')).toEqual(['again']);
  });

  it('provides() lists the container keys', () => {
    const provider = new ConcurrencyServiceProvider(app);
    expect(provider.provides()).toEqual(['concurrency', 'concurrency.deferred']);
  });
});
