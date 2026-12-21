/**
 * Process - container integration
 *
 * ProcessServiceProvider binds the `process` key; the facade resolves it
 * when an application provides one and falls back to the process-wide
 * default factory otherwise (so scripts/tests run without booting). The
 * factory's dispose() guarantees no child outlives the suite.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Process } from '@/Facades/Process';
import { Application } from '@/Foundation/Application';
import { Factory } from '@/Process/Factory';
import { defaultFactory } from '@/Process/Factory';
import { PendingProcess } from '@/Process/PendingProcess';
import { ProcessServiceProvider } from '@/Process/ProcessServiceProvider';
import { Facade } from '@/Support/Facade';
import { nodeScript, sleep } from './support';

describe('ProcessServiceProvider + facade', () => {
  let app: Application;

  beforeEach(() => {
    app = new Application();
    app.register(ProcessServiceProvider);
    Facade.setFacadeApplication(app);
  });

  afterEach(() => {
    app.make<Factory>('process').dispose();
    Facade.setFacadeApplication(undefined as any);
  });

  it('binds a singleton factory under the process key', () => {
    expect(app.bound('process')).toBe(true);
    expect(app.make('process')).toBeInstanceOf(Factory);
    expect(app.make('process')).toBe(app.make('process'));
  });

  it('the facade runs against the bound factory', async () => {
    const factory = app.make<Factory>('process');

    const result = await factory.run(nodeScript('console.log("bound");'));

    expect(result.output()).toBe('bound\n');

    // Facade fluent entry points mint pending processes from the same factory.
    expect(Process.path('/tmp')).toBeInstanceOf(PendingProcess);
  });

  it('tracks running processes and dispose() stops them (no orphans)', async () => {
    const factory = app.make<Factory>('process');

    const invoked = await factory.start(nodeScript('setInterval(() => {}, 600000);'));

    await sleep(60);
    expect((factory as any).running.size).toBe(1);
    expect(invoked.running()).toBe(true);

    factory.dispose();
    await invoked.wait().catch(() => {});

    expect(invoked.running()).toBe(false);
    expect((factory as any).running.size).toBe(0);
  });

  it('without an application the facade uses the process-wide default factory', async () => {
    Facade.setFacadeApplication(undefined as any);

    const result = await Process.run(nodeScript('console.log("standalone");'));

    expect(result.output()).toBe('standalone\n');
    expect(Process.newPendingProcess()).toBeInstanceOf(PendingProcess);

    defaultFactory().dispose();
  });
});
