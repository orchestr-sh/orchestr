/**
 * Concurrency::defer
 *
 * The deferred contract: work registered during a request must NOT run before
 * the response has been sent, must run exactly once afterwards, must be
 * isolated between concurrent requests, must report failures through the
 * exception infrastructure, and must be awaited by the console/test shutdown
 * paths.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConcurrencyManager } from '@/Concurrency/ConcurrencyManager';
import { ConcurrencyServiceProvider } from '@/Concurrency/ConcurrencyServiceProvider';
import { DeferredCallbackRegistry } from '@/Concurrency/DeferredCallbackRegistry';
import { Command } from '@/Console/Command';
import { ConsoleKernel } from '@/Console/ConsoleKernel';
import { Concurrency } from '@/Facades/Concurrency';
import { Application } from '@/Foundation/Application';
import { Config } from '@/Foundation/Config/Config';
import { Kernel } from '@/Foundation/Http/Kernel';
import { Request } from '@/Routing/Request';
import { Response } from '@/Routing/Response';
import { Router } from '@/Routing/Router';
import { Facade } from '@/Support/Facade';
import { TestCase } from '@/Testing';
import { createRawRequest, captureResponse, fixturesDir, sleep } from './support';

describe('defer over HTTP', () => {
  let app: Application;
  let kernel: Kernel;

  async function boot(routes: (router: Router) => void, concurrency = { default: 'sync' }) {
    app = new Application(process.cwd());
    app.instance('config', new Config({ concurrency }));

    const router = new Router(app);
    app.instance('router', router);

    app.register(ConcurrencyServiceProvider);
    await app.boot();

    kernel = new Kernel(app);
    app.instance('kernel', kernel);

    Facade.setFacadeApplication(app);

    routes(router);
  }

  function dispatch(method: string, url: string) {
    const captured = captureResponse();

    return {
      captured,
      run: async () => {
        await kernel.handle(
          createRawRequest(method, url) as IncomingMessage,
          captured.raw as unknown as ServerResponse
        );
        return captured;
      },
    };
  }

  afterEach(async () => {
    if (app?.bound('concurrency')) {
      await app.make<ConcurrencyManager>('concurrency').dispose();
    }
    Facade.setFacadeApplication(undefined as any);
  });

  it('does not run before the response is sent, runs exactly once after', async () => {
    const events: string[] = [];
    let runs = 0;
    let sawSentResponse: boolean | null = null;

    await boot((router) => {
      router.get('/defer', (_req: Request, res: Response) => {
        Concurrency.defer(() => {
          runs++;
          sawSentResponse = res.finished;
          events.push('task');
        });

        events.push('handler');
        res.send('answered');
      });
    });

    const request = dispatch('GET', '/defer');

    await request.run().then(() => {
      events.push('response-resolved');
    });

    // Deferred work ran after the handler (and after the transport saw end()),
    // before kernel.handle()'s promise completed, exactly once.
    expect(events).toEqual(['handler', 'task', 'response-resolved']);
    expect(runs).toBe(1);
    expect(sawSentResponse).toBe(true);
    expect(request.captured.endedAt()).not.toBeNull();
    expect(request.captured.body()).toContain('answered');
  });

  it('awaits deferred work before handle() resolves and returns results keyed shape', async () => {
    const seen: string[] = [];

    await boot((router) => {
      router.get('/multi', (_req: Request, res: Response) => {
        Concurrency.defer({
          first: async () => {
            await sleep(20);
            seen.push('first');
          },
          second: () => {
            seen.push('second');
          },
        });

        res.send('ok');
      });
    });

    await dispatch('GET', '/multi').run();

    // The sync driver executes deferred work in registration order.
    expect(seen).toEqual(['first', 'second']);
  });

  it('runs deferred work on the driver that deferred it (worker)', async () => {
    await boot((router) => {
      router.get('/noop', (_req: Request, res: Response) => res.send('ok'));
    });

    const manager = app.make<ConcurrencyManager>('concurrency');
    const registry = app.make<DeferredCallbackRegistry>('concurrency.deferred');

    const marker = join(tmpdir(), `orchestr-defer-worker-${randomUUID()}.log`);

    // Register inside a fresh scope (what the kernel does per request) and let
    // the scope's flush run it: the worker must have executed the module task
    // by the time the scope resolves.
    await registry.scope(async () => {
      manager.driver('worker').defer({
        module: `${fixturesDir}/tasks.mjs`,
        export: 'writeMarker',
        arguments: [marker, 'from-worker'],
      });
    });

    expect(readFileSync(marker, 'utf8')).toContain('from-worker');

    rmSync(marker);
  }, 15000);

  it('reports deferred failures through the exception handler without breaking the response', async () => {
    const reported: unknown[] = [];

    await boot((router) => {
      router.get('/boom', (_req: Request, res: Response) => {
        Concurrency.defer(() => {
          throw new Error('deferred exploded');
        });

        res.send('still fine');
      });
    });

    app.instance('exceptions', { report: (error: unknown) => reported.push(error) });

    const captured = await dispatch('GET', '/boom').run();

    expect(captured.body()).toContain('still fine');
    expect(reported).toHaveLength(1);
    expect((reported[0] as Error).message).toContain('deferred exploded');
  });

  it('skips ordinary callbacks on failed responses but runs `always` ones', async () => {
    const ran: string[] = [];

    await boot((router) => {
      router.get('/fails', (_req: Request, _res: Response) => {
        Concurrency.defer(() => {
          ran.push('ordinary');
        });

        Concurrency.defer(
          () => {
            ran.push('always');
          },
          { always: true }
        );

        throw new Error('route exploded');
      });
    });

    const spy = { report: () => undefined };
    app.instance('exceptions', spy);

    const captured = await dispatch('GET', '/fails').run();

    expect(captured.statusCode()).toBeGreaterThanOrEqual(500);
    expect(ran).toEqual(['always']);
  });

  it('isolates deferred work between concurrent requests', async () => {
    const ran: string[] = [];

    await boot((router) => {
      router.get('/slow', async (_req: Request, res: Response) => {
        Concurrency.defer(() => {
          ran.push('slow-task');
        });

        await sleep(150);
        res.send('slow');
      });

      router.get('/fast', (_req: Request, res: Response) => {
        Concurrency.defer(() => {
          ran.push('fast-task');
        });

        res.send('fast');
      });
    });

    const slow = dispatch('GET', '/slow');
    const fast = dispatch('GET', '/fast');

    const slowPromise = slow.run();
    const fastPromise = fast.run();

    await fastPromise;

    // The fast request flushed only its own work; the slow request's task is
    // still parked in its bucket, unseen by the finished one.
    expect(ran).toEqual(['fast-task']);

    await slowPromise;

    expect(ran).toEqual(['fast-task', 'slow-task']);
  });

  it('runs callbacks deferred by deferred callbacks in the same flush', async () => {
    const ran: string[] = [];

    await boot((router) => {
      router.get('/nested', (_req: Request, res: Response) => {
        Concurrency.defer(() => {
          ran.push('outer');
          Concurrency.defer(() => {
            ran.push('inner');
          });
        });

        res.send('ok');
      });
    });

    await dispatch('GET', '/nested').run();

    expect(ran).toEqual(['outer', 'inner']);
  });
});

describe('defer on shutdown paths', () => {
  let app: Application;

  afterEach(async () => {
    Facade.setFacadeApplication(undefined as any);
  });

  it('console commands have their deferred work awaited before handle() resolves', async () => {
    const ran: string[] = [];

    app = new Application(process.cwd());
    app.instance('config', new Config({ concurrency: { default: 'sync' } }));
    app.register(ConcurrencyServiceProvider);
    await app.boot();
    Facade.setFacadeApplication(app);

    class DeferCommand extends Command {
      signature = 'concurrency:defer-test';
      description = 'defers work for the console shutdown assertion';

      async handle(): Promise<void> {
        ran.push('command');
        Concurrency.defer(() => {
          ran.push('deferred-sync');
        });
        Concurrency.defer(async () => {
          await sleep(10);
          ran.push('deferred-async');
        });
      }
    }

    const kernel = new ConsoleKernel(app);
    kernel.register(new DeferCommand());

    await kernel.handle('concurrency:defer-test');

    expect(ran).toEqual(['command', 'deferred-sync', 'deferred-async']);
  });

  it('failed console commands still run `always` callbacks', async () => {
    const ran: string[] = [];

    app = new Application(process.cwd());
    app.instance('config', new Config({ concurrency: { default: 'sync' } }));
    app.register(ConcurrencyServiceProvider);
    await app.boot();
    Facade.setFacadeApplication(app);

    class FailingCommand extends Command {
      signature = 'concurrency:defer-fail';
      description = 'throws after deferring';

      async handle(): Promise<void> {
        Concurrency.defer(() => {
          ran.push('ordinary');
        });
        Concurrency.defer(
          () => {
            ran.push('always');
          },
          { always: true }
        );

        throw new Error('command exploded');
      }
    }

    const kernel = new ConsoleKernel(app);
    kernel.register(new FailingCommand());

    await expect(kernel.handle('concurrency:defer-fail')).rejects.toThrow('command exploded');
    expect(ran).toEqual(['always']);
  });

  it('a TestCase flush drains deferrals made outside any request', async () => {
    const caseInstance = new DeferShutdownCase();

    await caseInstance.setUp();
    await caseInstance.get('/plain');

    expect(caseInstance.outsideRan).toBe(false);

    // Deferred with no active scope: parked until the test shutdown path.
    caseInstance.app.make<ConcurrencyManager>('concurrency').defer(() => {
      caseInstance.outsideRan = true;
    });

    await caseInstance.tearDown();

    expect(caseInstance.outsideRan).toBe(true);
  });
});

/**
 * Minimal TestCase subclass for the shutdown-path assertion above.
 */
class DeferShutdownCase extends TestCase {
  public outsideRan = false;

  protected defineRoutes(router: Router): void {
    router.get('/plain', (_req: Request, res: Response) => res.send('ok'));
  }
}
