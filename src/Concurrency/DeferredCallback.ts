/**
 * DeferredCallback
 *
 * A unit of work registered by `Concurrency.defer(...)`: it runs once, after
 * the response/command has terminated. Failures never bubble into the already
 * -sent response; the registry reports them through the application's
 * exception-reporting infrastructure.
 *
 * Laravel: Illuminate\Support\Defer\DeferredCallback (property/method name
 * collision note: PHP allows `$name` and `name()` side by side; JS does not,
 * so `name` stays a field and the fluent setters are `named()`/`markedAlways()`).
 */
import { randomUUID } from 'node:crypto';

export class DeferredCallback {
  /** Unique-ish label used in reports and for cancellation via forget() */
  public name: string;

  /** Run even when the request/command ended in failure */
  public always: boolean;

  constructor(
    public readonly callback: () => void | Promise<void>,
    name?: string,
    always: boolean = false
  ) {
    this.name = name ?? randomUUID();
    this.always = always;
  }

  /** Set the callback's name (fluent) */
  named(name: string): this {
    this.name = name;
    return this;
  }

  /** Mark the callback to run even after failures (fluent) */
  markedAlways(always: boolean = true): this {
    this.always = always;
    return this;
  }

  /** Invoke the deferred work, awaiting it. */
  run(): Promise<void> {
    return Promise.resolve().then(() => this.callback());
  }
}
