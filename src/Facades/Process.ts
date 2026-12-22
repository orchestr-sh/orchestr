/**
 * Process Facade
 *
 * Static access to the process factory. Fluent configuration and
 * invocation (`Process.path(dir).run(['ls'])`, `Process.timeout(5).start(...)`),
 * pools and pipelines (`Process.pool(...)`, `Process.concurrently(...)`,
 * `Process.pipe([...])`), faking (`Process.fake({...})`, `Process.result()`,
 * `Process.describe()`, `Process.sequence()`, `Process.preventStrayProcesses()`,
 * `Process.assertRan(...)` and friends, undone by `Process.stopFaking()`),
 * plus `dispose()` to stop lingering children.
 *
 * The facade resolves the `process` container binding when an application
 * registered one (via ProcessServiceProvider); with no binding it falls back
 * to the process-wide default factory, so standalone scripts and tests can
 * invoke processes without booting anything. Faking follows the same rule:
 * it installs on whichever factory the facade is talking to.
 *
 * @example
 * ```typescript
 * import { Process } from '@orchestr-sh/orchestr/Facades';
 *
 * const result = await Process.run(['node', '-e', 'console.log("hi")']);
 * result.output(); // 'hi\n'
 *
 * const results = await Process.concurrently(['node slow.js', 'node other.js']);
 *
 * const final = await Process.pipe(['cat names.txt', 'wc -l']);
 *
 * const invoked = await Process.start(['node', '-e', 'setTimeout(()=>{},500)']);
 * while (invoked.running()) invoked.ensureNotTimedOut();
 * await invoked.wait();
 * ```
 *
 * @example
 * ```typescript
 * // In an application test: no child is spawned, nothing is a surprise.
 * Process.preventStrayProcesses();
 * Process.fake({ 'git *': Process.result('nothing to commit') });
 *
 * await Process.run(['git', 'status']);
 *
 * Process.assertRan(['git', 'status']);
 * Process.stopFaking();
 * ```
 */

import type { Factory } from '@/Process/Factory';
import { defaultFactory } from '@/Process/Factory';
import { Facade } from '@/Support/Facade';

class ProcessFacadeClass extends Facade {
  protected static getFacadeAccessor(): string {
    return 'process';
  }
}

/**
 * The active factory: the container's `process` binding when present,
 * the process-wide default otherwise.
 */
function resolveFactory(): Factory {
  try {
    const app = Facade.getFacadeApplication();

    if (app && app.bound('process')) {
      return app.make<Factory>('process');
    }
  } catch {
    // Fall through to the default factory.
  }

  return defaultFactory();
}

export const Process = new Proxy(ProcessFacadeClass, {
  get(target, prop) {
    // Statics on the facade class itself come first.
    if (prop in target) {
      const value = (target as any)[prop];

      if (typeof value === 'function') {
        return value.bind(target);
      }

      return value;
    }

    // Everything else runs against the factory.
    const root = resolveFactory() as Factory;

    const value = (root as any)[prop];

    if (typeof value === 'function') {
      return (...args: any[]) => value.apply(root, args);
    }

    return value;
  },
}) as unknown as typeof ProcessFacadeClass & Factory;
