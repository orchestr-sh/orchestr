import { describe, it, expect } from 'vitest';
import type { PipeDefinition } from '@/Support/Pipeline';
import { Container } from '@/Container/Container';
import { Pipeline } from '@/Support/Pipeline';

class Recorder {
  hits: string[] = [];

  push(hit: string): void {
    this.hits.push(hit);
  }
}

/** A middleware-shaped pipe */
class MarkHandled {
  constructor(private label: string = 'handled') {}

  handle(passable: Recorder, next: (passable?: Recorder) => unknown): unknown {
    passable.push(`${this.label}:before`);

    const outcome = next(passable);

    passable.push(`${this.label}:after`);

    return outcome;
  }
}

/** An invokable pipe object */
class MarkInvoked {
  __invoke(passable: Recorder, next: (passable?: Recorder) => unknown): unknown {
    passable.push('invoked');

    return next(passable);
  }
}

/** A pipe whose method name is chosen with via() */
class ProcessPipe {
  process(passable: Recorder, next: (passable?: Recorder) => unknown): unknown {
    passable.push('process');

    return next(passable);
  }
}

describe('Pipeline', () => {
  describe('ordering', () => {
    it('wraps the destination in onion order', async () => {
      const state = new Recorder();

      const outcome = await new Pipeline<Recorder>()
        .send(state)
        .through([
          (passable, next) => {
            passable.push('outer:before');

            const result = next(passable);

            passable.push('outer:after');

            return result;
          },
          (passable, next) => {
            passable.push('inner:before');

            const result = next(passable);

            passable.push('inner:after');

            return result;
          },
        ])
        .then((passable) => {
          passable.push('destination');

          return passable.hits;
        });

      expect(outcome).toEqual(['outer:before', 'inner:before', 'destination', 'inner:after', 'outer:after']);
    });

    it('awaits async pipes before unwinding', async () => {
      const state = new Recorder();

      await new Pipeline<Recorder>()
        .send(state)
        .through([
          async (passable, next) => {
            await Promise.resolve();
            passable.push('slow:before');
            await next(passable);
            passable.push('slow:after');
          },
          (passable, next) => {
            passable.push('fast');

            return next(passable);
          },
        ])
        .then((passable) => {
          passable.push('destination');
        });

      expect(state.hits).toEqual(['slow:before', 'fast', 'destination', 'slow:after']);
    });

    it('runs the destination alone with no pipes', async () => {
      await expect(new Pipeline<string>().send('value').then((passable) => `${passable}!`)).resolves.toBe('value!');
    });
  });

  describe('pipe shapes', () => {
    it('accepts objects exposing handle()', async () => {
      const state = new Recorder();

      await new Pipeline<Recorder>()
        .send(state)
        .through([new MarkHandled('first')])
        .then((passable) => {
          passable.push('destination');
        });

      expect(state.hits).toEqual(['first:before', 'destination', 'first:after']);
    });

    it('accepts invokable objects', async () => {
      const state = new Recorder();

      await new Pipeline<Recorder>().send(state).through([new MarkInvoked()]).thenReturn();

      expect(state.hits).toEqual(['invoked']);
    });

    it('accepts [instance, method] callable pairs', async () => {
      const state = new Recorder();
      const pair: PipeDefinition<Recorder> = [new MarkHandled('pair'), 'handle'];

      await new Pipeline<Recorder>().send(state).through([pair]).thenReturn();

      expect(state.hits).toEqual(['pair:before', 'pair:after']);
    });

    it('honours via() for the method name', async () => {
      const state = new Recorder();

      await new Pipeline<Recorder>().send(state).through([new ProcessPipe()]).via('process').thenReturn();

      expect(state.hits).toEqual(['process']);
    });

    it('resolves a class pipe through the container', async () => {
      const container = new Container();

      container.singleton(MarkHandled, () => new MarkHandled('bound'));

      const state = new Recorder();

      await new Pipeline<Recorder>(container).send(state).through([MarkHandled]).thenReturn();

      expect(state.hits).toEqual(['bound:before', 'bound:after']);
    });

    it('resolves a named pipe through the container', async () => {
      const container = new Container();

      container.instance('audit', new MarkHandled('audit'));

      const state = new Recorder();

      await new Pipeline<Recorder>(container).send(state).through(['audit']).thenReturn();

      expect(state.hits).toEqual(['audit:before', 'audit:after']);
    });

    it('passes the parameters of a Name:arg1,arg2 pipe', async () => {
      const container = new Container();

      class Parameterised {
        handle(passable: Recorder, next: (passable?: Recorder) => unknown, ...args: string[]): unknown {
          passable.push(`params:${args.join('|')}`);

          return next(passable);
        }
      }

      container.instance('params', new Parameterised());

      const state = new Recorder();

      await new Pipeline<Recorder>(container).send(state).through(['params:update,post']).thenReturn();

      expect(state.hits).toEqual(['params:update|post']);
    });

    it('throws when a named pipe has no container', async () => {
      const pipeline = new Pipeline<Recorder>().send(new Recorder()).through(['missing']);

      await expect(pipeline.thenReturn()).rejects.toThrow('A container instance has not been passed to the Pipeline.');
    });

    it('throws when a pipe exposes no callable method', async () => {
      const pipeline = new Pipeline<Recorder>().send(new Recorder()).through([{ notAPipe: true } as any]);

      await expect(pipeline.thenReturn()).rejects.toThrow('Pipe [Object::handle] must expose a handle() method.');
    });
  });

  describe('send(), through() and pipe()', () => {
    it('appends pipes through pipe()', async () => {
      const state = new Recorder();
      const pipeline = new Pipeline<Recorder>()
        .send(state)
        .through([(passable, next) => (passable.push('one'), next(passable))])
        .pipe((passable, next) => (passable.push('two'), next(passable)));

      await pipeline.then(() => undefined);

      expect(state.hits).toEqual(['one', 'two']);
    });

    it('accepts an array of extra pipes and a lone pipe', async () => {
      const state = new Recorder();

      const extra = [
        (passable: Recorder, next: any) => (passable.push('three'), next(passable)),
        (passable: Recorder, next: any) => (passable.push('four'), next(passable)),
      ];

      await new Pipeline<Recorder>()
        .send(state)
        .through((passable, next) => (passable.push('one'), next(passable)))
        .pipe(extra, (passable, next) => (passable.push('five'), next(passable)))
        .thenReturn();

      expect(state.hits).toEqual(['one', 'three', 'four', 'five']);
    });

    it('replaces the pipe list through through()', async () => {
      const state = new Recorder();

      await new Pipeline<Recorder>()
        .send(state)
        .pipe((passable, next) => (passable.push('dropped'), next(passable)))
        .through([(passable, next) => (passable.push('kept'), next(passable))])
        .thenReturn();

      expect(state.hits).toEqual(['kept']);
    });

    it('does not let a later mutation of the caller array change the pipeline', async () => {
      const state = new Recorder();
      const pipes = [(passable: Recorder, next: any) => (passable.push('original'), next(passable))];

      const pipeline = new Pipeline<Recorder>().send(state).through(pipes);

      pipes.push((passable, next) => (passable.push('appended'), next(passable)));

      await pipeline.thenReturn();

      expect(state.hits).toEqual(['original']);
    });
  });

  describe('thenReturn()', () => {
    it('hands back the passable when no pipe replaces it', async () => {
      const state = new Recorder();

      await expect(new Pipeline<Recorder>().send(state).thenReturn()).resolves.toBe(state);
    });

    it('hands back the value a pipe short-circuited with', async () => {
      const state = new Recorder();

      const outcome = await new Pipeline<Recorder>()
        .send(state)
        .through([() => 'blocked'])
        .then(() => 'destination');

      expect(outcome).toBe('blocked');
      expect(state.hits).toEqual([]);
    });

    it('carries a replacement passable downstream', async () => {
      const replacement = new Recorder();

      replacement.push('replacement');

      const outcome = await new Pipeline<Recorder, Recorder>()
        .send(new Recorder())
        .through([(passable, next) => next(replacement)])
        .then((passable) => passable);

      expect(outcome).toBe(replacement);
    });

    it('keeps the original passable for the finally callback', async () => {
      const seen: unknown[] = [];
      const original = new Recorder();

      await new Pipeline<Recorder>()
        .send(original)
        .through([(passable, next) => next(new Recorder())])
        .finally((passable) => seen.push(passable))
        .thenReturn();

      expect(seen).toEqual([original]);
    });
  });

  describe('error propagation', () => {
    it('lets a pipe failure reach the caller', async () => {
      const pipeline = new Pipeline<Recorder>().send(new Recorder()).through([
        (passable, next) => {
          passable.push('before');

          throw new Error('pipe exploded');
        },
      ]);

      await expect(pipeline.thenReturn()).rejects.toThrow('pipe exploded');
    });

    it('lets a destination failure reach the caller', async () => {
      await expect(
        new Pipeline().send('value').then(() => {
          throw new Error('destination exploded');
        })
      ).rejects.toThrow('destination exploded');
    });

    it('stops the pipeline at the failing pipe', async () => {
      const state = new Recorder();

      const pipeline = new Pipeline<Recorder>().send(state).through([
        () => {
          throw new Error('stop here');
        },
        (passable, next) => (passable.push('never'), next(passable)),
      ]);

      await expect(pipeline.then(() => undefined)).rejects.toThrow('stop here');
      expect(state.hits).toEqual([]);
    });

    it('surfaces a rejected async pipe', async () => {
      const pipeline = new Pipeline<Recorder>().send(new Recorder()).through([
        async () => {
          await Promise.resolve();

          throw new Error('async explosion');
        },
      ]);

      await expect(pipeline.thenReturn()).rejects.toThrow('async explosion');
    });

    it('still runs finally when the pipeline throws', async () => {
      const seen: string[] = [];

      const pipeline = new Pipeline<Recorder>()
        .send(new Recorder())
        .through([
          () => {
            throw new Error('raised');
          },
        ])
        .finally(() => seen.push('finally'));

      await expect(pipeline.thenReturn()).rejects.toThrow('raised');
      expect(seen).toEqual(['finally']);
    });
  });

  describe('traits', () => {
    it('supports when() from the Conditionable trait', async () => {
      const state = new Recorder();
      const pipeline = new Pipeline<Recorder>().send(state);

      const configured = pipeline.when(true, (p: Pipeline<Recorder>) =>
        p.through([(passable, next) => (passable.push('conditional'), next(passable))])
      );

      await (configured as Pipeline<Recorder>).thenReturn();

      expect(state.hits).toEqual(['conditional']);
    });

    it('accepts macros', async () => {
      class CustomPipeline extends Pipeline<Recorder> {}

      CustomPipeline.macro('mark', function (this: CustomPipeline & { pushed?: boolean }) {
        this.pushed = true;

        return this;
      });

      const pipeline = new CustomPipeline().send(new Recorder());

      (pipeline as any).mark();

      expect((pipeline as any).pushed).toBe(true);
      expect(CustomPipeline.hasMacro('mark')).toBe(true);

      CustomPipeline.flushMacros();
    });
  });
});
