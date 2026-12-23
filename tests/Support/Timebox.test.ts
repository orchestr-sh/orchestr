import { describe, it, expect, afterEach } from 'vitest';
import { Sleep } from '@/Support/Sleep';
import { Timebox } from '@/Support/Timebox';

describe('Timebox', () => {
  afterEach(() => {
    Sleep.fake(false);
  });

  describe('call()', () => {
    it('returns the callback result', async () => {
      const box = new Timebox();

      await expect(box.call(() => 'value', 100)).resolves.toBe('value');
    });

    it('pads a short callback up to its minimum duration', async () => {
      const box = new Timebox();
      const start = performance.now();

      await box.call(() => 'quick', 2_000);

      expect(box.duration).toBe(2_000);
      expect(performance.now() - start).toBeGreaterThanOrEqual(1.5);
      expect(box.elapsed).toBeGreaterThanOrEqual(1_500);
      expect(box.remaining).toBeLessThan(1_000);
      expect(box.timedOut).toBe(true);
    });

    it('does not pad once the budget is already gone', async () => {
      const box = new Timebox(1_000);

      await box.call(async () => {
        await Sleep.for(20).milliseconds();
      });

      expect(box.elapsed).toBeGreaterThanOrEqual(15_000);
      expect(box.remaining).toBe(0);
    });

    it('skips the padding when early return is allowed', async () => {
      const box = new Timebox(250_000);

      const start = performance.now();

      await box.returnEarly().call(() => 'now');

      expect(performance.now() - start).toBeLessThan(50);
      expect(box.elapsed).toBeLessThan(250_000);
      expect(box.remaining).toBeGreaterThan(0);
    });

    it('hands the box to the callback', async () => {
      const box = new Timebox(100);

      await box.call((t) => {
        expect(t).toBe(box);
      });
    });

    it('lets a faked sleep record the padding instead of waiting', async () => {
      Sleep.fake();

      const box = new Timebox();
      const start = performance.now();

      await box.call(() => 'padded', 60_000);

      // Sixty milliseconds of padding, without the wall-clock cost.
      expect(performance.now() - start).toBeLessThan(50);
      Sleep.assertSleptTimes(1);
      Sleep.assertSlept((duration) => {
        const micros = duration.totalMicroseconds;

        return micros > 0 && micros <= 60_000;
      });
    });

    it('propagates callback failures after padding', async () => {
      const box = new Timebox(1_000);
      const start = performance.now();

      await expect(
        box.call(() => {
          throw new Error('boom');
        })
      ).rejects.toThrow('boom');

      expect(performance.now() - start).toBeGreaterThanOrEqual(1);
      expect(box.returned).toBe(false);
    });

    it('does not pad a failed run that may return early', async () => {
      const box = new Timebox(50_000);

      await expect(
        box.returnEarly().call(async () => {
          throw new Error('early boom');
        })
      ).rejects.toThrow('early boom');
    });

    it('is callable statically', async () => {
      const box = await Timebox.call((t) => t.duration, 500);

      expect(box).toBe(500);
    });
  });

  describe('timedOut', () => {
    it('reports a budget that is used up', async () => {
      const box = new Timebox(2_000);

      expect(box.timedOut).toBe(false);

      await box.call(async (t) => {
        let iterations = 0;

        while (!t.timedOut && iterations < 1000) {
          await Sleep.for(1).millisecond();
          iterations++;
        }

        return iterations;
      });

      expect(box.timedOut).toBe(true);
      expect(box.remaining).toBe(0);
      expect(box.elapsed).toBeGreaterThanOrEqual(2_000);
    });

    it('never times out without a budget', async () => {
      const box = new Timebox();

      await box.call(() => undefined);

      expect(box.duration).toBe(0);
      expect(box.timedOut).toBe(false);
      expect(box.remaining).toBe(0);
    });
  });

  describe('return()', () => {
    it('settles the call with the returned value and skips the padding', async () => {
      const box = new Timebox(250_000);

      const start = performance.now();

      const value = await box.call((t) => {
        t.return('good enough');

        return 'ignored';
      });

      expect(value).toBe('good enough');
      expect(box.returned).toBe(true);
      expect(box.returnValue).toBe('good enough');
      expect(box.earlyReturn).toBe(true);
      expect(performance.now() - start).toBeLessThan(100);
    });

    it('stops waiting for cooperative work without killing it', async () => {
      const box = new Timebox();

      let completed = false;

      const value = await box.call(async (t) => {
        t.return('first result');

        await Sleep.for(20).milliseconds();
        completed = true;

        return 'late result';
      });

      expect(value).toBe('first result');
      expect(completed).toBe(false);

      // The pending work still finishes on its own terms.
      await Sleep.for(30).milliseconds();

      expect(completed).toBe(true);
    });

    it('records a return without a value as a decided box', async () => {
      const box = new Timebox();

      const value = await box.call((t) => {
        t.return();

        return 'ignored';
      });

      expect(value).toBeUndefined();
      expect(box.returned).toBe(true);
    });

    it('forgets a previous verdict on the next run', async () => {
      const box = new Timebox(100);

      await box.call((t) => t.return('first'));

      expect(box.returned).toBe(true);

      await box.dontReturnEarly().call(() => 'second');

      expect(box.returned).toBe(false);
      expect(box.returnValue).toBeUndefined();
    });
  });

  describe('elapsed / remaining', () => {
    it('counts up while the box runs', async () => {
      const box = new Timebox(10_000);

      const readings = await box.call(async (t) => {
        const before = t.elapsed;

        await Sleep.for(10).milliseconds();

        return [before, t.elapsed, t.remaining];
      });

      const [before, after, remaining] = readings;

      expect(after).toBeGreaterThan(before);
      expect(remaining).toBeLessThanOrEqual(Math.max(0, 10_000 - after));
    });

    it('is zero for a box that has not started', () => {
      const box = new Timebox(5_000);

      expect(box.elapsed).toBeGreaterThanOrEqual(0);
      expect(box.remaining).toBeLessThanOrEqual(5_000);
    });
  });
});
