/**
 * Bus contracts & Mapper tests
 *
 * Runtime markers and guards for queueable/batchable/self-handling commands,
 * plus the Mapper's command=>handler resolution semantics (exact class keying,
 * pair shapes, container targets).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { isBatchable } from '@/Bus/Contracts/Batchable';
import { isQueueable } from '@/Bus/Contracts/Queueable';
import { isSelfHandling } from '@/Bus/Contracts/SelfHandling';
import { Mapper } from '@/Bus/Mapper';
import { Application } from '@/Foundation/Application';
import { Job } from '@/Queue/Job';

class PlainCommand {
  handle(): void {}
}

class QueuedCommand {
  public readonly queued = true;
  public connection = 'redis';
  handle(): void {}
}

class SomeJob extends Job {
  async handle(): Promise<void> {}
}

class BatchedJob extends Job {
  public batchId = 'batch-1';

  async handle(): Promise<void> {}
}

class Handler {
  handle(): void {}
}

class SubCommand extends PlainCommand {}

describe('Bus contracts', () => {
  describe('isQueueable', () => {
    it('treats Job instances as queueable', () => {
      expect(isQueueable(new SomeJob())).toBe(true);
    });

    it('treats commands with the queued marker as queueable', () => {
      expect(isQueueable(new QueuedCommand())).toBe(true);
    });

    it('does not treat plain commands as queueable', () => {
      expect(isQueueable(new PlainCommand())).toBe(false);
      expect(isQueueable({})).toBe(false);
      expect(isQueueable(null)).toBe(false);
      expect(isQueueable(undefined)).toBe(false);
    });
  });

  describe('isBatchable', () => {
    it('recognises batch-stamped jobs and uniqueId/handleBatchNotFound shapes', () => {
      expect(isBatchable(new BatchedJob())).toBe(true);

      const stamped = new SomeJob();
      (stamped as any)._batchId = 'x';
      expect(isBatchable(stamped)).toBe(true);

      expect(isBatchable({ uniqueId: () => 'a' })).toBe(true);
      expect(isBatchable({ handleBatchNotFound: () => {} })).toBe(true);
    });

    it('rejects non-batchable values', () => {
      expect(isBatchable(new PlainCommand())).toBe(false);
      expect(isBatchable(null)).toBe(false);
    });
  });

  describe('isSelfHandling', () => {
    it('recognises commands exposing handle()', () => {
      expect(isSelfHandling(new PlainCommand())).toBe(true);
      expect(isSelfHandling(new SomeJob())).toBe(true);
      expect(isSelfHandling({})).toBe(false);
      expect(isSelfHandling(null)).toBe(false);
    });
  });
});

describe('Bus\\Mapper', () => {
  let app: Application;
  let mapper: Mapper;

  beforeEach(() => {
    app = new Application('/test');
    mapper = new Mapper(app);
  });

  it('maps command classes to handler classes and resolves instances', () => {
    mapper.map([[PlainCommand, Handler]]);

    expect(mapper.hasCommandHandler(new PlainCommand())).toBe(true);
    expect(mapper.getCommandHandler(new PlainCommand())).toBeInstanceOf(Handler);
  });

  it('keys handlers on the exact command class (Laravel $command::class)', () => {
    mapper.map([[PlainCommand, Handler]]);

    // A subclass is a different command for mapping purposes
    expect(mapper.hasCommandHandler(new SubCommand())).toBe(false);
    expect(mapper.getCommandHandler(new SubCommand())).toBeNull();
  });

  it('accepts Map inputs and merges repeat mappings', () => {
    mapper.map([[PlainCommand, Handler]]);
    mapper.map(new Map([[SubCommand, Handler]]));

    expect(mapper.hasCommandHandler(new PlainCommand())).toBe(true);
    expect(mapper.hasCommandHandler(new SubCommand())).toBe(true);
  });

  it('resolves string targets through the container', () => {
    const handler = new Handler();
    app.instance('cmd.handler', handler);
    mapper.map([[PlainCommand, 'cmd.handler']]);

    expect(mapper.getCommandHandler(new PlainCommand())).toBe(handler);
  });

  it('passes through ready instances', () => {
    const handler = new Handler();
    mapper.map([[PlainCommand, handler]]);

    expect(mapper.getCommandHandler(new PlainCommand())).toBe(handler);
  });
});
