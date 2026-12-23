import { describe, it, expect, afterEach, vi } from 'vitest';
import { Sleep } from '@/Support/Sleep';
import { freezeTime, travelBack } from '@/Testing/Clock';

describe('Sleep', () => {
  afterEach(() => {
    Sleep.fake(false);
    Sleep.flushMacros();
    travelBack();
  });

  describe('durations', () => {
    it('builds a duration from a unit chain', () => {
      expect(Sleep.for(250).milliseconds().duration).toBe(250_000);
      expect(Sleep.for(2).seconds().duration).toBe(2_000_000);
      expect(Sleep.for(3).minutes().duration).toBe(180_000_000);
      expect(Sleep.usleep(1_500).duration).toBe(1_500);
      expect(Sleep.sleep(2).duration).toBe(2_000_000);
    });

    it('adds pending durations together with and()', () => {
      const sleep = Sleep.for(1).seconds().and(500).milliseconds();

      expect(sleep.duration).toBe(1_500_000);
      expect(sleep.totalMilliseconds).toBe(1_500);
      expect(sleep.totalSeconds).toBe(1.5);
    });

    it('accepts a complete interval object', () => {
      const sleep = new Sleep({ minutes: 2, milliseconds: 250 });

      expect(sleep.duration).toBe(120_250_000);
    });

    it('clamps a negative interval and a negative unit to nothing', () => {
      expect(new Sleep({ seconds: -5 }).duration).toBe(0);
      expect(Sleep.for(-5).seconds().duration).toBe(0);
    });

    it('singular unit methods mirror the plural ones', () => {
      expect(Sleep.for(1).second().duration).toBe(1_000_000);
      expect(Sleep.for(1).minute().duration).toBe(60_000_000);
      expect(Sleep.for(1).millisecond().duration).toBe(1_000);
      expect(Sleep.for(1).microsecond().duration).toBe(1);
    });

    it('describes durations the way forHumans() reads', () => {
      expect(Sleep.for(1).second().and(500).milliseconds().forHumans()).toBe('1 second 500 milliseconds');
      expect(Sleep.usleep(0).forHumans()).toBe('0 microseconds');
      expect(String(Sleep.for(2).seconds())).toBe('2 seconds');
    });

    it('compares durations through equalTo()', () => {
      expect(Sleep.for(1).second().equalTo(Sleep.usleep(1_000_000))).toBe(true);
      expect(Sleep.for(1).second().equalTo(1_000_000)).toBe(true);
      expect(Sleep.for(1).second().equalTo(1)).toBe(false);
    });

    it('refuses to resolve a unit that has no pending duration', () => {
      const interval = new Sleep({ seconds: 1 });

      expect(() => interval.seconds()).toThrow('No duration specified.');
    });

    it('reports an unconsumed unit at sleep time', async () => {
      await expect(Sleep.for(5).perform()).rejects.toThrow('Unknown duration unit.');
    });

    it('sleeps until a timestamp', async () => {
      freezeTime(new Date('2030-01-01T00:00:00.000Z'));

      const sleep = Sleep.until(new Date('2030-01-01T00:00:01.250Z'));

      expect(sleep.duration).toBe(1_250_000);
      expect(Sleep.until(Date.now() - 10_000).duration).toBe(0);
      expect(() => Sleep.until('not-a-date')).toThrow('Unable to interpret');
    });
  });

  describe('fake sleeping', () => {
    it('records requested delays without waiting', async () => {
      const start = performance.now();

      Sleep.fake();

      await Sleep.for(5).seconds();
      await Sleep.for(1).second().and(500).milliseconds();

      expect(performance.now() - start).toBeLessThan(200);
      expect(Sleep.isFaked()).toBe(true);
      expect(Sleep.sequence().map((sleep) => sleep.duration)).toEqual([5_000_000, 1_500_000]);
    });

    it('records a sleep only once per instance', async () => {
      Sleep.fake();

      const sleep = Sleep.for(1).second();

      await sleep.perform();
      await sleep.perform();
      await sleep;

      Sleep.assertSleptTimes(1);
    });

    it('runs a then() callback after the sleep', async () => {
      Sleep.fake();

      const result = await Sleep.for(10)
        .milliseconds()
        .then((sleep) => `slept ${sleep.totalMilliseconds}ms`);

      expect(result).toBe('slept 10ms');
      Sleep.assertSleptTimes(1);
    });

    it('invokes whenFakingSleep callbacks', async () => {
      Sleep.fake();

      const seen: number[] = [];
      Sleep.whenFakingSleep((duration) => seen.push(duration.duration));

      await Sleep.for(2).milliseconds();
      await Sleep.for(3).milliseconds();

      expect(seen).toEqual([2_000, 3_000]);
    });

    it('skips sleeping entirely when the condition says so', async () => {
      Sleep.fake();

      await Sleep.for(1).second().when(false);
      await Sleep.for(1).second().unless(true);

      Sleep.assertNeverSlept();
    });

    it('resets recorded state whenever fake() is called', async () => {
      Sleep.fake();

      await Sleep.for(1).second();
      Sleep.assertSleptTimes(1);

      Sleep.fake();

      Sleep.assertNeverSlept();
      expect(Sleep.sequence()).toEqual([]);
    });

    it('keeps zero-length sleeps visible to assertInsomniac', async () => {
      Sleep.fake();

      await Sleep.for(0).seconds();
      Sleep.assertInsomniac();
      Sleep.assertSleptTimes(1);

      await Sleep.for(1).millisecond();

      expect(() => Sleep.assertInsomniac()).toThrow('Unexpected sleep duration of [1 millisecond] found.');
    });
  });

  describe('assertions', () => {
    it('assertSlept() counts matching durations', async () => {
      Sleep.fake();

      await Sleep.for(1).second();
      await Sleep.for(2).seconds();

      Sleep.assertSlept(1_000_000);
      Sleep.assertSlept(2_000_000);
      Sleep.assertSlept((sleep) => sleep.totalSeconds > 1);
      Sleep.assertSlept(3_000_000, 0);

      expect(() => Sleep.assertSlept(1_000_000, 2)).toThrow('The expected sleep was found [1] times instead of [2].');
    });

    it('assertSleptTimes() reports what was recorded', async () => {
      Sleep.fake();

      await Sleep.for(1).second();

      expect(() => Sleep.assertSleptTimes(2)).toThrow('Expected [2] sleeps but found [1]. Slept: [1 second]');
    });

    it('assertSequence() walks the recorded sleeps in order', async () => {
      Sleep.fake();

      await Sleep.for(1).second();
      await Sleep.for(250).milliseconds();

      Sleep.assertSequence([Sleep.for(1).second(), Sleep.for(250).milliseconds()]);
      Sleep.assertSequence([null, 250_000]);

      expect(() => Sleep.assertSequence([Sleep.for(2).seconds()])).toThrow('Expected [1] sleeps but found [2].');

      expect(() => Sleep.assertSequence([Sleep.for(2).seconds(), Sleep.for(250).milliseconds()])).toThrow(
        'Expected sleep duration of [2 seconds] but actually slept for [1 second].'
      );

      expect(() => Sleep.assertSequence([(sleep) => sleep.totalSeconds === 5, Sleep.for(250).milliseconds()])).toThrow(
        'Expected a different sleep duration at [0]'
      );
    });
  });

  describe('real sleeping', () => {
    it('actually waits when not faked', async () => {
      const start = performance.now();

      await Sleep.for(20).milliseconds();

      expect(performance.now() - start).toBeGreaterThanOrEqual(15);
      expect(Sleep.sequence()).toEqual([]);
    });

    it('repeats the sleep while a callback keeps returning true', async () => {
      const timer = vi.spyOn(globalThis, 'setTimeout');

      const flags = [true, true, false];
      const wait = async () => {
        await Sleep.for(1)
          .millisecond()
          .while(() => flags.shift() !== false);
      };

      await wait();

      expect(flags).toEqual([]);
      expect(timer).toHaveBeenCalledTimes(3);

      timer.mockRestore();
    });
  });

  describe('macros', () => {
    it('lets a class macro build a sleep', () => {
      Sleep.macro('quarterSecond', () => Sleep.for(250).milliseconds());

      expect(Sleep.hasMacro('quarterSecond')).toBe(true);
      expect((Sleep as any).quarterSecond().duration).toBe(250_000);

      Sleep.flushMacros();

      expect(Sleep.hasMacro('quarterSecond')).toBe(false);
    });
  });
});
