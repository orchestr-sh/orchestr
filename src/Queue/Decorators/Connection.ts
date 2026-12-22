import { QueueAttributes } from './QueueAttributes';

/**
 * Connection Decorator
 *
 * Declares the default queue connection for a job class - the decorator
 * equivalent of Laravel 13's `Illuminate\Queue\Attributes\Queueable(connection:)`
 * / the PHP `#[Connection]` style attributes, and of setting `job.connection`
 * on every instance.
 *
 * A pending-dispatch `onConnection()`, an explicit instance property, or a
 * direct connection on the queue call always wins over the decorator. The
 * decorator wins over `Queue.route(...)` class routes (it behaves like an
 * instance property) and over the connection default.
 *
 * @example
 * ```typescript
 * @Connection('redis')
 * @Queue('imports')
 * class ImportJob extends Job {
 *   async handle(): Promise<void> {}
 * }
 *
 * await ImportJob.dispatch(file); // → redis connection, "imports" queue
 * await ImportJob.dispatch(file).onConnection('database'); // explicit wins
 * ```
 */
export function Connection(connection: string): ClassDecorator {
  return QueueAttributes.define('connection', connection);
}
