import { describe, it, expect } from 'vitest';
import { Benchmark } from '@/Support/Benchmark';

/** Burn roughly the requested milliseconds, so timings are observable */
function burn(milliseconds: number): void {
  const until = performance.now() + milliseconds;

  while (performance.now() < until) {
    // busy wait
  }
}

describe('Benchmark', () => {
  describe('value()', () => {
    it('returns the result and the duration in milliseconds', () => {
      const [result, milliseconds] = Benchmark.value(() => {
        burn(5);

        return 'done';
      });

      expect(result).toBe('done');
      expect(milliseconds).toBeGreaterThanOrEqual(4);
      expect(milliseconds).toBeLessThan(5_000);
    });

    it('keeps non-numeric results intact', () => {
      const value = { nested: [1, 2] };

      expect(Benchmark.value(() => value)[0]).toBe(value);
      expect(Benchmark.value(() => null)[0]).toBeNull();
      expect(Benchmark.value(() => undefined)[0]).toBeUndefined();
      expect(Benchmark.value(() => 0)[1]).toBeTypeOf('number');
    });

    it('lets a thrown error escape the measurement', () => {
      expect(() =>
        Benchmark.value(() => {
          throw new Error('measured failure');
        })
      ).toThrow('measured failure');
    });

    it('awaits async work through valueAsync()', async () => {
      const [result, milliseconds] = await Benchmark.valueAsync(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));

        return 42;
      });

      expect(result).toBe(42);
      expect(milliseconds).toBeGreaterThanOrEqual(9);
    });

    it('propagates async failures', async () => {
      await expect(
        Benchmark.valueAsync(async () => {
          throw new Error('late failure');
        })
      ).rejects.toThrow('late failure');
    });
  });

  describe('measure()', () => {
    it('averages one callback over its iterations', () => {
      let runs = 0;

      const average = Benchmark.measure(() => {
        runs++;
      }, 4);

      expect(runs).toBe(4);
      expect(average).toBeTypeOf('number');
      expect(average).toBeGreaterThanOrEqual(0);
    });

    it('defaults to a single iteration', () => {
      let runs = 0;

      Benchmark.measure(() => {
        runs++;
      });

      expect(runs).toBe(1);
    });

    it('measures a named set and keeps the shape', () => {
      const averages = Benchmark.measure(
        {
          fast: () => burn(1),
          slow: () => burn(4),
        },
        2
      );

      expect(Object.keys(averages)).toEqual(['fast', 'slow']);
      expect(averages.slow).toBeGreaterThan(averages.fast);
    });

    it('measures an array of callbacks in order', () => {
      const averages = Benchmark.measure([() => burn(1), () => burn(3)], 2);

      expect(Array.isArray(averages)).toBe(true);
      expect(averages).toHaveLength(2);
      expect(averages[1]).toBeGreaterThan(averages[0]);
    });

    it('floors an unusable iteration count to one run', () => {
      let runs = 0;

      Benchmark.measure(() => {
        runs++;
      }, 0);

      expect(runs).toBe(1);
    });

    it('awaits every iteration in measureAsync()', async () => {
      let runs = 0;

      const averages = await Benchmark.measureAsync(
        {
          queued: async () => {
            runs++;

            await new Promise((resolve) => setTimeout(resolve, 5));
          },
        },
        3
      );

      expect(runs).toBe(3);
      expect(averages.queued).toBeGreaterThanOrEqual(4);
    });

    it('propagates a failure raised inside a measured callback', () => {
      expect(() =>
        Benchmark.measure(() => {
          throw new Error('inner failure');
        }, 2)
      ).toThrow('inner failure');
    });

    it('propagates an async failure', async () => {
      await expect(
        Benchmark.measureAsync(async () => {
          throw new Error('async inner failure');
        })
      ).rejects.toThrow('async inner failure');
    });
  });
});
