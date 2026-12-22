/**
 * dispatchAfterResponse tests
 *
 * The command bus parks after-response work in the true deferred-callback
 * seam ('concurrency.deferred') introduced for deferred concurrency: the
 * command runs strictly after the response completed, exactly once, even when
 * the response failed (Laravel runs dispatchAfterResponse callbacks from
 * terminate() regardless of status). Without the seam registered the historic
 * after-the-current-tick behaviour is preserved.
 */

import { TestQueueDriver } from '@tests/Queue/support/TestQueueDriver';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Dispatcher } from '@/Bus/Dispatcher';
import { DeferredCallbackRegistry } from '@/Concurrency/DeferredCallbackRegistry';
import { Application } from '@/Foundation/Application';
import { Job } from '@/Queue/Job';
import { QueueManager } from '@/Queue/QueueManager';
import { Facade } from '@/Support/Facade';

class AuditCommand {
  public ran = false;

  handle(): void {
    this.ran = true;
  }
}

class FailingCommand {
  handle(): void {
    throw new Error('after-response boom');
  }
}

class TrackedJob extends Job {
  public static ran = false;

  async handle(): Promise<void> {
    TrackedJob.ran = true;
  }
}

describe('Bus dispatchAfterResponse', () => {
  let app: Application;
  let manager: QueueManager;
  let driver: TestQueueDriver;
  let registry: DeferredCallbackRegistry;
  let dispatcher: Dispatcher;

  beforeEach(() => {
    TrackedJob.ran = false;

    app = new Application('/test');
    Facade.setFacadeApplication(app);
    driver = new TestQueueDriver();
    manager = new QueueManager({ default: 'test', connections: { test: { driver: 'test', queue: 'default' } } }, app);
    manager.registerDriver('test', () => driver);
    app.instance('queue', manager);

    registry = new DeferredCallbackRegistry();
    app.instance('concurrency.deferred', registry);
    dispatcher = new Dispatcher(app);
  });

  afterEach(() => {
    Facade.clearResolvedInstances();
    Facade.setFacadeApplication(undefined as any);
  });

  it('does not run the command while the response is still in flight', async () => {
    const command = new AuditCommand();

    await registry.scope(async () => {
      dispatcher.dispatchAfterResponse(command);

      expect(command.ran).toBe(false);
      expect(registry.pending()).toHaveLength(1);
    });

    expect(command.ran).toBe(true);
  });

  it('runs the command only after the response completed', async () => {
    const order: string[] = [];
    class OrderedCommand {
      handle(): void {
        order.push('command');
      }
    }

    await registry.scope(async () => {
      dispatcher.dispatchAfterResponse(new OrderedCommand());
      order.push('response');
    });

    expect(order).toEqual(['response', 'command']);
  });

  it('runs even when the request failed (always-marked callbacks)', async () => {
    const command = new AuditCommand();

    await expect(
      registry.scope(() => {
        dispatcher.dispatchAfterResponse(command);
        throw new Error('handler exploded');
      })
    ).rejects.toThrow('handler exploded');

    expect(command.ran).toBe(true);
  });

  it('waits for an explicit flush when deferred outside any scope', async () => {
    const command = new AuditCommand();
    dispatcher.dispatchAfterResponse(command);

    expect(command.ran).toBe(false);
    expect(registry.pending()).toHaveLength(1);

    await registry.flush();

    expect(command.ran).toBe(true);
  });

  it('reports failures through the registry reporter instead of throwing', async () => {
    const reported: unknown[] = [];
    registry.setReporter((error) => reported.push(error));

    await registry.scope(async () => {
      dispatcher.dispatchAfterResponse(new FailingCommand());
    });

    expect(reported).toHaveLength(1);
    expect((reported[0] as Error).message).toBe('after-response boom');
  });

  it('runs handlers mapped for after-response commands', async () => {
    class ShipOrder {
      constructor(public id: number) {}
    }
    const shipped: number[] = [];
    class ShipOrderHandler {
      handle(command: ShipOrder): void {
        shipped.push(command.id);
      }
    }
    dispatcher.map([[ShipOrder, ShipOrderHandler]]);

    await registry.scope(async () => {
      dispatcher.dispatchAfterResponse(new ShipOrder(5));
    });

    expect(shipped).toEqual([5]);
  });

  it('executes without waiting when dispatching after responses is disabled', async () => {
    const command = new AuditCommand();
    dispatcher.withoutDispatchingAfterResponses();

    dispatcher.dispatchAfterResponse(command);

    expect(registry.pending()).toHaveLength(0);
    await vi.waitFor(() => expect(command.ran).toBe(true));
  });

  it('falls back to after-the-current-tick without the deferred registry', async () => {
    const bareApp = new Application('/test');
    bareApp.instance('queue', manager);
    const bareDispatcher = new Dispatcher(bareApp);
    const command = new AuditCommand();

    bareDispatcher.dispatchAfterResponse(command);

    expect(command.ran).toBe(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(command.ran).toBe(true);
  });

  it('Job::dispatchAfterResponse parks in the deferred registry too', async () => {
    await registry.scope(async () => {
      TrackedJob.dispatchAfterResponse();

      expect(TrackedJob.ran).toBe(false);
    });

    expect(TrackedJob.ran).toBe(true);
  });
});
