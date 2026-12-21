/**
 * ProcessServiceProvider
 *
 * Binds the Process component's Factory into the container under `process`
 * - the key the Process facade resolves - as a singleton so invoked
 * processes are tracked centrally and can be stopped with one dispose()
 * call at shutdown.
 *
 * Laravel: Illuminate\Process\ProcessServiceProvider (simplified to the
 * factory binding the Process facade actually uses).
 *
 * @example
 * ```typescript
 * app.register(ProcessServiceProvider);
 *
 * await Process.run(['node', '--version']);
 * ```
 */

import { ServiceProvider } from '@/Foundation/ServiceProvider';
import { Factory } from './Factory';

export class ProcessServiceProvider extends ServiceProvider {
  register(): void {
    this.app.singleton('process', () => new Factory());
  }

  /**
   * The services provided by this provider
   */
  provides(): string[] {
    return ['process'];
  }
}
