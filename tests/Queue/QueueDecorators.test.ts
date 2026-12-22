/**
 * Queue job decorators (Laravel 13 attribute equivalents)
 *
 * The decorators under src/Queue/Decorators/ store class metadata that the
 * single QueueAttributes reader turns into effective queue behavior. This
 * suite covers:
 *
 * - every decorator stores and resolves metadata (with class inheritance and
 *   most-specific-first subclass overrides),
 * - explicit instance properties and pending-dispatch fluent settings win over
 *   decorator defaults (decorators in turn win over Queue.route rules),
 * - @Connection/@Queue/@Delay route dispatches exactly like equivalent
 *   instance properties without any constructor code,
 * - payloads carry resolved values and never leak functions or decorator
 *   metadata,
 * - the worker's real decisions (retries, backoff delays, retry-until,
 *   maxExceptions, fail-on-timeout) honour @Tries/@Backoff/@RetryFor/
 *   @Timeout/@FailOnTimeout/@MaxExceptions,
 * - @UniqueFor takes a real expiring cache lock (also for jobs that do not
 *   implement ShouldBeUnique),
 * - @WithoutRelations/@DeleteWhenMissingModels shape model serialization and
 *   the worker's missing-model handling (delete vs fail).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShouldBeUnique } from '@/Queue/Contracts/ShouldBeUnique';
import type { FailedJobProvider } from '@/Queue/Failed/FailedJobProvider';
import { CacheManager } from '@/Cache/CacheManager';
import { ArrayStore } from '@/Cache/Stores/ArrayStore';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { Dispatcher as EventDispatcher } from '@/Events/Dispatcher';
import { Event } from '@/Events/Event';
import { clearListenerRegistry } from '@/Events/ListenerRegistry';
import { Application } from '@/Foundation/Application';
import { Backoff } from '@/Queue/Decorators/Backoff';
import { Connection } from '@/Queue/Decorators/Connection';
import { Delay } from '@/Queue/Decorators/Delay';
import { DeleteWhenMissingModels } from '@/Queue/Decorators/DeleteWhenMissingModels';
import { FailOnTimeout } from '@/Queue/Decorators/FailOnTimeout';
import { MaxExceptions } from '@/Queue/Decorators/MaxExceptions';
import { Queue } from '@/Queue/Decorators/Queue';
import { QueueAttributes } from '@/Queue/Decorators/QueueAttributes';
import { RetryFor } from '@/Queue/Decorators/RetryFor';
import { Timeout } from '@/Queue/Decorators/Timeout';
import { Tries } from '@/Queue/Decorators/Tries';
import { UniqueFor } from '@/Queue/Decorators/UniqueFor';
import { WithoutRelations } from '@/Queue/Decorators/WithoutRelations';
import { Job } from '@/Queue/Job';
import { JobPayload } from '@/Queue/JobPayload';
import { QueueManager } from '@/Queue/QueueManager';
import { QueueRoutes } from '@/Queue/QueueRoutes';
import { UniqueLock } from '@/Queue/UniqueLock';
import { Worker } from '@/Queue/Workers/Worker';
import { Facade } from '@/Support/Facade';
import { TestQueueDriver } from './support/TestQueueDriver';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Routes like `@Connection('redis') @Queue('imports')` - the ticket's example */
@Connection('secondary')
@Queue('imports')
class ImportJob extends Job {
  async handle(): Promise<void> {}
}

@Tries(4)
@Backoff([10, 20])
@Timeout(45)
@RetryFor(600)
@MaxExceptions(2)
class TunedJob extends Job {
  async handle(): Promise<void> {
    throw new Error('boom');
  }
}

/** Inherits every decorator from TunedJob */
class InheritedJob extends TunedJob {}

/** Overrides just the decorator it restates */
@Tries(9)
class OverridingJob extends TunedJob {}

/** Explicit instance properties must beat the decorators */
@Tries(2)
@Timeout(5)
@Backoff(1)
class ExplicitJob extends Job {
  public tries = 7;
  public timeout = 90;
  public backoff = 55;

  async handle(): Promise<void> {}
}

@Delay(120)
class ScheduledJob extends Job {
  async handle(): Promise<void> {}
}

@Timeout(0.05)
@FailOnTimeout(false)
@Tries(5)
@Backoff(3)
class RetryOnTimeoutJob extends Job {
  async handle(): Promise<void> {
    // Non-cooperative: blows the 50ms deadline
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

@Timeout(0.05)
@FailOnTimeout()
@Tries(5)
class FailOnTimeoutJob extends Job {
  static failedWith: Error | null = null;

  async handle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  async failed(error: Error): Promise<void> {
    FailOnTimeoutJob.failedWith = error;
  }
}

@Tries(5)
@Backoff(0)
@MaxExceptions(1)
class ExceptionBoundedJob extends Job {
  async handle(): Promise<void> {
    throw new Error('api down');
  }
}

@Tries(5)
@Backoff(0)
class ExceptionUnboundedJob extends Job {
  async handle(): Promise<void> {
    throw new Error('api down');
  }
}

@RetryFor(3600)
@Tries(5)
@Backoff(0)
class PatientJob extends Job {
  async handle(): Promise<void> {
    throw new Error('transient');
  }
}

@RetryFor(0)
@Tries(5)
@Backoff(0)
class ExpiredJob extends Job {
  async handle(): Promise<void> {
    throw new Error('transient');
  }
}

/** Unique purely through the decorator - no ShouldBeUnique interface */
@UniqueFor(30)
class AttributeUniqueJob extends Job {
  static runs = 0;

  async handle(): Promise<void> {
    AttributeUniqueJob.runs++;
  }
}

/** Interface uniqueness, with the decorator supplying the TTL fallback */
@UniqueFor(45)
class IndexedJob extends Job implements ShouldBeUnique {
  uniqueId(): string {
    return 'index-1';
  }

  async handle(): Promise<void> {}
}

class Order extends Ensemble {
  constructor(id: number | null = 1) {
    super(id === null ? { total: 10 } : { id, total: 10 }, true);
    this.exists = id !== null;
  }
}

@DeleteWhenMissingModels()
class ReceiptJob extends Job {
  static ranWith: any = null;

  constructor(public order: any) {
    super();
  }

  async handle(): Promise<void> {
    ReceiptJob.ranWith = this.order;
  }
}

/** Same shape, no decorator: the payload stays exactly as before */
class PlainReceiptJob extends Job {
  static ranWith: any = null;

  constructor(public order: any) {
    super();
  }

  async handle(): Promise<void> {
    PlainReceiptJob.ranWith = this.order;
  }
}

class User extends Ensemble {
  constructor() {
    super({ id: 1, name: 'Ada', password: 'secret' }, true);
    this.exists = true;
  }
}

class Post extends Ensemble {
  constructor(id: number) {
    super({ id }, true);
    this.exists = true;
  }
}

@WithoutRelations()
class AuditJob extends Job {
  constructor(public user: any) {
    super();
  }

  async handle(): Promise<void> {}
}

class ChattyAuditJob extends AuditJob {}

@WithoutRelations()
@DeleteWhenMissingModels()
class RelatedReceiptJob extends Job {
  constructor(public user: any) {
    super();
  }

  async handle(): Promise<void> {}
}

function createFailerStub(): FailedJobProvider & { log: ReturnType<typeof vi.fn> } {
  return {
    log: vi.fn(async () => 'failed-1'),
    all: vi.fn(async () => []),
    find: vi.fn(async () => null),
    forget: vi.fn(async () => true),
    flush: vi.fn(async () => undefined),
    count: vi.fn(async () => 0),
  };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let app: Application;
let manager: QueueManager;
let primary: TestQueueDriver;
let secondary: TestQueueDriver;
let failer: FailedJobProvider & { log: ReturnType<typeof vi.fn> };
let worker: Worker;

function storedOn(driver: TestQueueDriver) {
  return driver.jobs.map((job) => ({ id: job.id, queue: job.queue, payload: driver.payloadOf(job.id)! }));
}

beforeEach(() => {
  ReceiptJob.ranWith = null;
  PlainReceiptJob.ranWith = null;
  FailOnTimeoutJob.failedWith = null;
  AttributeUniqueJob.runs = 0;

  app = new Application('/test-queue-decorators');
  Facade.setFacadeApplication(app);

  primary = new TestQueueDriver();
  secondary = new TestQueueDriver();

  manager = new QueueManager(
    {
      default: 'primary',
      connections: {
        primary: { driver: 'test' },
        secondary: { driver: 'test2' },
      },
    },
    app
  );

  manager.registerDriver('test', () => primary);
  manager.registerDriver('test2', () => secondary);

  failer = createFailerStub();
  app.instance('queue.failer', failer);
  app.instance('queue', manager);

  for (const jobClass of [
    ImportJob,
    InheritedJob,
    OverridingJob,
    ExplicitJob,
    ScheduledJob,
    RetryOnTimeoutJob,
    FailOnTimeoutJob,
    ExceptionBoundedJob,
    ExceptionUnboundedJob,
    PatientJob,
    ExpiredJob,
    AttributeUniqueJob,
    IndexedJob,
    ReceiptJob,
    PlainReceiptJob,
    AuditJob,
    ChattyAuditJob,
    RelatedReceiptJob,
  ]) {
    manager.registerJob(jobClass.name, jobClass as any);
  }

  worker = new Worker(manager, app);
});

afterEach(() => {
  QueueRoutes.flush();
  clearListenerRegistry();
  Facade.clearResolvedInstances();
  Facade.setFacadeApplication(undefined as any);
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------

describe('QueueAttributes reader', () => {
  it('stores every decorator as inheritable class metadata', () => {
    expect(QueueAttributes.values(TunedJob)).toEqual({
      tries: 4,
      backoff: [10, 20],
      timeout: 45,
      retryFor: 600,
      maxExceptions: 2,
      failOnTimeout: undefined,
      deleteWhenMissingModels: undefined,
      withoutRelations: undefined,
    } as never);

    expect(QueueAttributes.values(ImportJob)).toMatchObject({ connection: 'secondary', queue: 'imports' });
    expect(QueueAttributes.values(ScheduledJob)).toMatchObject({ delay: 120 });
    expect(QueueAttributes.values(RetryOnTimeoutJob)).toMatchObject({ failOnTimeout: false });
    expect(QueueAttributes.values(AttributeUniqueJob)).toMatchObject({ uniqueFor: 30 });
    expect(QueueAttributes.values(ReceiptJob)).toMatchObject({ deleteWhenMissingModels: true });
    expect(QueueAttributes.values(AuditJob)).toMatchObject({ withoutRelations: true });
  });

  it('inherits decorators down the class chain and lets the subclass override', () => {
    // InheritedJob declares nothing: every TunedJob decorator applies.
    expect(QueueAttributes.declared(InheritedJob, 'tries')).toBe(4);
    expect(QueueAttributes.declared(InheritedJob, 'backoff')).toEqual([10, 20]);
    expect(QueueAttributes.declared(InheritedJob, 'maxExceptions')).toBe(2);

    // OverridingJob restates @Tries: that key changes, the rest still inherits.
    expect(QueueAttributes.declared(OverridingJob, 'tries')).toBe(9);
    expect(QueueAttributes.declared(OverridingJob, 'backoff')).toEqual([10, 20]);
  });

  it('resolves instance values over decorator values per key', () => {
    const explicit = QueueAttributes.resolve(new ExplicitJob());

    expect(explicit.tries).toBe(7);
    expect(explicit.timeout).toBe(90);
    expect(explicit.backoff).toBe(55);

    const decorated = QueueAttributes.resolve(new TunedJob());

    expect(decorated.tries).toBe(4);
    expect(decorated.timeout).toBe(45);

    // A plain Job keeps its framework field defaults when nothing is declared.
    const bare = QueueAttributes.resolve(new PlainReceiptJob(new Order()));

    expect(bare.tries).toBe(1);
    expect(bare.timeout).toBe(60);
    expect(bare.failOnTimeout).toBe(false);
  });

  it('turns the relative @RetryFor duration into an absolute deadline', () => {
    const before = Date.now();
    const resolved = QueueAttributes.resolve(new PatientJob());

    expect(resolved.retryUntil).toBeInstanceOf(Date);
    expect(resolved.retryUntil!.getTime()).toBeGreaterThanOrEqual(before + 3600 * 1000);
    expect(resolved.retryUntil!.getTime()).toBeLessThanOrEqual(Date.now() + 3600 * 1000);
  });

  it('rejects invalid decorator arguments at class-definition time', () => {
    expect(() => Tries(-1)).toThrow('@Tries');
    expect(() => Timeout(-5)).toThrow('@Timeout');
    expect(() => RetryFor(Number.NaN)).toThrow('@RetryFor');
    expect(() => Backoff([])).toThrow('@Backoff');
    expect(() => MaxExceptions(1.5)).toThrow('@MaxExceptions');
    expect(() => UniqueFor(-1)).toThrow('@UniqueFor');
    expect(() => FailOnTimeout('yes' as any)).toThrow('@FailOnTimeout');
    expect(() => WithoutRelations('yes' as any)).toThrow('@WithoutRelations');
    expect(() => DeleteWhenMissingModels('yes' as any)).toThrow('@DeleteWhenMissingModels');
  });
});

describe('routing decorators behave like instance properties', () => {
  it('dispatches ImportJob to the decorated connection and queue', async () => {
    await manager.dispatch(new ImportJob());

    expect(primary.jobs).toHaveLength(0);

    const [stored] = storedOn(secondary);

    expect(stored.queue).toBe('imports');
    expect(stored.payload.route).toEqual({ connection: 'secondary', queue: 'imports' });
  });

  it('honours @Delay without any call-site configuration', async () => {
    await manager.dispatch(new ScheduledJob());

    const [stored] = primary.jobs;

    expect(stored.availableAt).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) + 119);
  });

  it('keeps explicit instance properties over the decorators', async () => {
    const job = new ImportJob();
    job.queue = 'urgent';

    await manager.dispatch(job);

    const [stored] = storedOn(secondary);

    expect(stored.queue).toBe('urgent');
    expect(stored.payload.route!.connection).toBe('secondary');
  });

  it('lets pending-dispatch fluent settings override the decorators', async () => {
    await ImportJob.dispatch(1).onConnection('primary').onQueue('manual');
    await ImportJob.dispatch(2);

    expect(storedOn(primary).map((job) => job.queue)).toEqual(['manual']);
    expect(storedOn(secondary).map((job) => job.queue)).toEqual(['imports']);
  });

  it('keeps a fluent setting explicit even when it repeats the field default', async () => {
    @Tries(3)
    @Timeout(30)
    class BoundedJob extends Job {
      async handle(): Promise<void> {}
    }

    await BoundedJob.dispatch().tries(1).timeout(60);

    const payload = storedOn(primary)[0].payload;

    expect(payload.maxTries).toBe(1);
    expect(payload.timeout).toBe(60);
  });

  it('wins over a Queue.route class rule like an instance property would', async () => {
    QueueRoutes.route(ImportJob, { connection: 'primary', queue: 'routed' });

    await manager.dispatch(new ImportJob());

    expect(storedOn(secondary).map((job) => job.queue)).toEqual(['imports']);
    expect(primary.jobs).toHaveLength(0);
  });

  it('still loses to an explicit push queue argument', async () => {
    await manager.push(new ImportJob(), 'explicit');

    expect(storedOn(secondary)[0].queue).toBe('explicit');
  });

  it('applies decorators to subclass jobs through inheritance', async () => {
    @Connection('secondary')
    @Queue('exports')
    class BaseExport extends Job {
      async handle(): Promise<void> {}
    }

    class ChildExport extends BaseExport {}

    await manager.dispatch(new ChildExport());

    expect(storedOn(secondary)[0].queue).toBe('exports');
  });
});

describe('payload creation from decorators', () => {
  it('writes decorator values into the payload fields', async () => {
    const payload = await JobPayload.create(new TunedJob());

    expect(payload.maxTries).toBe(4);
    expect(payload.backoff).toEqual([10, 20]);
    expect(payload.timeout).toBe(45);
    expect(payload.maxExceptions).toBe(2);
    expect(payload.failOnTimeout).toBe(false);
    expect(payload.retryUntil).toBeGreaterThanOrEqual(Date.now() + 600 * 1000 - 5000);
  });

  it('stores resolved values as plain data, never functions or metadata', async () => {
    await manager.dispatch(new TunedJob());
    await manager.dispatch(new ImportJob());

    const raw = JSON.stringify([storedOn(primary)[0]?.payload, storedOn(secondary)[0]?.payload]);

    expect(raw).not.toContain('function');
    expect(raw).not.toContain(QueueAttributes.metadataKey('tries'));
    expect(raw).not.toContain('reflect');

    const data = storedOn(primary)[0].payload.data;

    expect(data.tries).toBe(4);
    expect(data.timeout).toBe(45);
    expect(data.backoff).toEqual([10, 20]);
    expect(data.maxExceptions).toBe(2);
    expect(data.retryUntil).toEqual({
      _type: 'Date',
      value: new Date(storedOn(primary)[0].payload.retryUntil!).toISOString(),
    });
  });

  it('records the decorator-routed connection and queue like instance properties', async () => {
    await manager.dispatch(new ImportJob());

    const data = storedOn(secondary)[0].payload.data;

    expect(data.connection).toBe('secondary');
    expect(data.queue).toBe('imports');
  });
});

describe('worker decisions from decorators', () => {
  it('releases a failing job with the decorated backoff delay instead of failing it', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await manager.dispatch(new ExceptionUnboundedJob());
      await worker.runOnce('primary', 'default');

      // @Tries(5) @Backoff(0): attempt 1 of 5, released with the decorated delay
      expect(primary.released).toHaveLength(1);
      expect(primary.released[0].delay).toBe(0);
      expect(failer.log).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('retries with the per-attempt delay from an @Backoff array', async () => {
    const payload = await JobPayload.create(new TunedJob());

    // Attempt 1 waits 10s, attempt 2 waits 20s, later attempts repeat the last entry
    expect(payload.backoff).toEqual([10, 20]);

    const restored = Object.create(TunedJob.prototype) as Job;
    QueueAttributes.applyDefaults(restored);

    expect(restored.getBackoffDelay(1)).toBe(10);
    expect(restored.getBackoffDelay(2)).toBe(20);
    expect(restored.getBackoffDelay(5)).toBe(20);
  });

  it('retries a failing job until @Tries is exhausted, then fails it', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await manager.dispatch(new ExceptionBoundedJob());

      const payload = storedOn(primary)[0].payload;

      expect(payload.maxTries).toBe(5);

      await worker.runOnce('primary', 'default');

      // @MaxExceptions(1): the first exception fails the job although 4 tries remain
      expect(primary.released).toHaveLength(0);
      expect(primary.deleted).toHaveLength(1);
      expect(failer.log).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('releases a timed-out job under @FailOnTimeout(false)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await manager.dispatch(new RetryOnTimeoutJob());

      expect(storedOn(primary)[0].payload.timeout).toBe(0.05);

      await worker.runOnce('primary', 'default');

      // The 50ms @Timeout blew, and the job was released with its @Backoff(3)
      expect(primary.released).toHaveLength(1);
      expect(primary.released[0].delay).toBe(3);
      expect(failer.log).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('fails a timed-out job under @FailOnTimeout', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    FailOnTimeoutJob.failedWith = null;

    try {
      await manager.dispatch(new FailOnTimeoutJob());
      await worker.runOnce('primary', 'default');

      expect(primary.released).toHaveLength(0);
      expect(failer.log).toHaveBeenCalledTimes(1);
      expect(FailOnTimeoutJob.failedWith).toBeInstanceOf(Error);
    } finally {
      spy.mockRestore();
    }
  });

  it('fails immediately once the @RetryFor window has elapsed', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await manager.dispatch(new ExpiredJob());

      expect(storedOn(primary)[0].payload.retryUntil).toBeLessThanOrEqual(Date.now() + 1000);

      await worker.runOnce('primary', 'default');

      // @Tries(5) still had attempts left - retryUntil is what ended the job
      expect(primary.released).toHaveLength(0);
      expect(failer.log).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps a decorated job inside its @RetryFor window across attempts', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await manager.dispatch(new PatientJob());

      expect(storedOn(primary)[0].payload.retryUntil).toBeGreaterThanOrEqual(Date.now() + 3600 * 1000 - 5000);

      await worker.runOnce('primary', 'default');

      expect(primary.released).toHaveLength(1);
      expect(failer.log).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('materializes decorator values into serialized job data too', async () => {
    await manager.dispatch(new TunedJob());

    const data = storedOn(primary)[0].payload.data;
    const restored = Job.fromJSON.call(TunedJob, data);

    expect(restored.tries).toBe(4);
    expect(restored.backoff).toEqual([10, 20]);
    expect(restored.timeout).toBe(45);
    expect(restored.maxExceptions).toBe(2);
    expect(restored.retryUntil).toBeInstanceOf(Date);
  });

  it('applies decorator defaults to bare restored instances (no field defaults)', () => {
    const restored = Object.create(PatientJob.prototype) as Job;

    QueueAttributes.applyDefaults(restored);

    // Only declared decorators materialize; timeout was never decorated and the
    // bare instance has no field defaults to re-apply.
    expect(restored.timeout).toBeUndefined();
    expect(restored.retryUntil).toBeInstanceOf(Date);
    expect(restored.retryUntil!.getTime()).toBeGreaterThanOrEqual(Date.now() + 3600 * 1000 - 5000);
  });
});

describe('@UniqueFor uniqueness', () => {
  let cache: CacheManager;

  beforeEach(() => {
    cache = new CacheManager({ default: 'array', prefix: '', stores: { array: { driver: 'array' } } });
    cache.registerDriver('array', () => new ArrayStore());
    app.instance('cache', cache);
  });

  it('makes a non-ShouldBeUnique job unique through the decorator', async () => {
    await manager.dispatch(new AttributeUniqueJob());
    await manager.dispatch(new AttributeUniqueJob());

    expect(primary.jobs).toHaveLength(1);

    // Lock id falls back to the class name, like Laravel's default uniqueId.
    expect(await cache.store().get(UniqueLock.keyFor(AttributeUniqueJob.name, AttributeUniqueJob.name))).not.toBeNull();
  });

  it('expires the lock after the decorated window so the job can queue again', async () => {
    vi.useFakeTimers({ now: Date.now() });

    await manager.dispatch(new AttributeUniqueJob());
    await manager.dispatch(new AttributeUniqueJob());

    expect(primary.jobs).toHaveLength(1);

    vi.advanceTimersByTime(31_000);

    await manager.dispatch(new AttributeUniqueJob());

    expect(primary.jobs).toHaveLength(2);
  });

  it('prefers an explicit instance uniqueFor over the decorator', async () => {
    const store = cache.store();
    const lockSpy = vi.spyOn(store, 'lock');

    class TypedJob extends IndexedJob {
      public uniqueFor = 500;
    }

    await manager.dispatch(new TypedJob());

    expect(lockSpy).toHaveBeenCalledWith(expect.any(String), 500);

    lockSpy.mockRestore();
  });

  it('falls back to the decorator TTL for ShouldBeUnique jobs', async () => {
    const store = cache.store();
    const lockSpy = vi.spyOn(store, 'lock');

    await manager.dispatch(new IndexedJob());

    expect(lockSpy).toHaveBeenCalledWith(expect.any(String), 45);

    lockSpy.mockRestore();
  });

  it('releases the decorator lock once the job processes', async () => {
    await manager.dispatch(new AttributeUniqueJob());

    expect(QueueAttributes.isUnique(new AttributeUniqueJob())).toBe(true);

    await worker.runOnce('primary', 'default');

    expect(await cache.store().get(UniqueLock.keyFor(AttributeUniqueJob.name, AttributeUniqueJob.name))).toBeNull();

    await manager.dispatch(new AttributeUniqueJob());

    expect(primary.jobs).toHaveLength(1);
  });
});

describe('@WithoutRelations and @DeleteWhenMissingModels', () => {
  function userModel() {
    const user = new User();
    user.setRelations({ posts: [new Post(9)] });
    return user;
  }

  it('omits loaded relations through the model serializer', async () => {
    await manager.dispatch(new AuditJob(userModel()));

    const data = storedOn(primary)[0].payload.data;

    expect(data.user).toEqual({ id: 1, name: 'Ada', password: 'secret' });
    expect(data.user.posts).toBeUndefined();
  });

  it('leaves undecorated jobs serializing models exactly as before', async () => {
    await manager.dispatch(new PlainReceiptJob(new Order()));

    const data = storedOn(primary)[0].payload.data;

    expect(data.order).toEqual({ id: 1, total: 10 });
    expect(data.order._type).toBeUndefined();
  });

  it('inherits @WithoutRelations down the class chain', async () => {
    await manager.dispatch(new ChattyAuditJob(userModel()));

    expect(storedOn(primary)[0].payload.data.user.posts).toBeUndefined();
  });

  it('serializes models as missing-aware references under @DeleteWhenMissingModels', async () => {
    await manager.dispatch(new ReceiptJob(new Order(7)));

    const reference = storedOn(primary)[0].payload.data.order;

    expect(reference).toMatchObject({ _type: 'Model', model: 'Order', key: 7, missing: false });
    expect(reference.attributes).toEqual({ id: 7, total: 10 });
  });

  it('composes both decorators: references carry relation-free attributes', async () => {
    await manager.dispatch(new RelatedReceiptJob(userModel()));

    const reference = storedOn(primary)[0].payload.data.user;

    expect(reference._type).toBe('Model');
    expect(reference.attributes).toEqual({ id: 1, name: 'Ada', password: 'secret' });
  });

  it('deletes the job (without failing it) when a referenced model is missing', async () => {
    await manager.dispatch(new ReceiptJob(new Order(null)));

    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await worker.runOnce('primary', 'default');

      expect(ReceiptJob.ranWith).toBeNull();
      expect(primary.deleted).toHaveLength(1);
      expect(primary.jobs).toHaveLength(0);
      expect(failer.log).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('runs the job when the referenced model existed at dispatch', async () => {
    await manager.dispatch(new ReceiptJob(new Order(3)));

    await worker.runOnce('primary', 'default');

    // Restored to plain attributes: the tag never reaches user code.
    expect(ReceiptJob.ranWith).toEqual({ id: 3, total: 10 });
  });

  it('fails the job for missing models when the decorator is absent', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const payload = await JobPayload.create(new PlainReceiptJob(new Order()));

      payload.data.order = { _type: 'Model', model: 'Order', key: null, missing: true, attributes: {} };
      payload.job = PlainReceiptJob.name;

      await primary.pushRaw(JobPayload.serialize(payload), 'default');
      await worker.runOnce('primary', 'default');

      expect(PlainReceiptJob.ranWith).toBeNull();
      expect(failer.log).toHaveBeenCalledTimes(1);
      expect(String(failer.log.mock.calls[0][3])).toContain('Model [Order]');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('queued listeners and framework entry points', () => {
  it('carries listener class decorators onto the wrapper job', async () => {
    class OrderPaid extends Event {
      constructor(public readonly id: number) {
        super();
      }
    }

    @Queue('billing')
    @Tries(6)
    class BillingListener {
      async handle(): Promise<void> {}
    }

    const events = new EventDispatcher(app);
    app.instance('events', events);

    events.listen(OrderPaid.name, BillingListener, true);
    await events.dispatch(new OrderPaid(1));

    const [stored] = storedOn(primary);

    expect(stored.queue).toBe('billing');
    expect(stored.payload.maxTries).toBe(6);
  });
});
