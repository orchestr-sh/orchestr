/**
 * QueueAttributes - single reader for queue job decorator metadata
 *
 * The queue decorators under `src/Queue/Decorators/` store class-level metadata
 * with `reflect-metadata` (Laravel 13 reads the same information from PHP
 * attributes in `Illuminate\Queue\Attributes/`). This class is the *only* place
 * that metadata is read: dispatch routing, payload creation, uniqueness, model
 * serialization, and the worker's attempt/timeout decisions all resolve their
 * effective values through it, so no other subsystem branches on a specific
 * decorator.
 *
 * Precedence (applied per attribute by `resolve()`):
 *
 *   explicit instance property / pending-dispatch fluent setting
 *     > decorator (walking the class inheritance chain, most specific first)
 *       > framework default
 *
 * The `Job` base class initializes `tries = 1`, `timeout = 60`, and
 * `failOnTimeout = false` as field defaults, so an own value equal to that
 * default cannot be distinguished from "never set" at runtime. Those values are
 * therefore treated as *not explicit* and a decorator wins over them; assigning
 * the default value on the instance can never override a decorator (documented
 * as a difference from PHP attributes, where an unassigned property simply does
 * not shadow the attribute).
 *
 * Inheritance matches the rest of the framework's decorators: metadata lives on
 * the class constructor and `Reflect.getMetadata` walks the constructor chain,
 * so a subclass sees the decorator of its base unless it declares its own.
 */

import 'reflect-metadata';
import type { Job } from '../Job';
import { isShouldBeUnique, type ShouldBeUnique } from '../Contracts/ShouldBeUnique';

/**
 * Everything the queue decorators can declare for a job class.
 */
export interface QueueDecoratorValues {
  connection?: string;
  queue?: string;
  delay?: number | Date;
  tries?: number;
  maxExceptions?: number;
  backoff?: number | number[];
  timeout?: number;
  retryFor?: number;
  failOnTimeout?: boolean;
  uniqueFor?: number;
  deleteWhenMissingModels?: boolean;
  withoutRelations?: boolean;
}

/**
 * Effective per-job values after instance > decorator precedence has been
 * applied; the worker and the payload factory consume these instead of raw
 * decorator data.
 */
export interface ResolvedQueueAttributes extends Omit<QueueDecoratorValues, 'retryFor'> {
  /** Absolute deadline derived from a relative `@RetryFor` duration */
  retryUntil?: Date;
}

/**
 * A serialized model reference whose row was missing when the payload was
 * created. `findMissingModel` reports the first one the worker runs into.
 */
export interface MissingModelReference {
  model: string;
  key: unknown;
}

/**
 * Decorator names, i.e. every key this reader understands.
 */
export type QueueDecoratorName = keyof QueueDecoratorValues;

/**
 * Tag used inside serialized job data for a model reference created under
 * `@DeleteWhenMissingModels`. It is data (like the existing `_type: 'Date'`
 * envelope), never a function or decorator artifact.
 */
const MODEL_TAG = 'Model';

export class QueueAttributes {
  /**
   * Metadata key prefix; decorator keys look like `queue:tries`.
   */
  static readonly PREFIX = 'queue:';

  /**
   * Values the `Job` base class assigns as field defaults. An instance value
   * equal to the default counts as "not explicitly set" (see the header note).
   */
  protected static readonly BASE_DEFAULTS: Partial<QueueDecoratorValues> = {
    tries: 1,
    timeout: 60,
  };

  /**
   * Every decorator name; used to collect a class's full declared metadata.
   */
  protected static readonly NAMES: QueueDecoratorName[] = [
    'connection',
    'queue',
    'delay',
    'tries',
    'maxExceptions',
    'backoff',
    'timeout',
    'retryFor',
    'failOnTimeout',
    'uniqueFor',
    'deleteWhenMissingModels',
    'withoutRelations',
  ];

  /**
   * Build a class decorator that stores one metadata value. All queue
   * decorators funnel through this so the key format stays in one place.
   */
  static define<T extends QueueDecoratorName>(name: T, value: QueueDecoratorValues[T]): ClassDecorator {
    return function (target: any) {
      if (value === undefined || value === null) {
        throw new Error(`@${name[0].toUpperCase()}${name.slice(1)} requires a value.`);
      }

      Reflect.defineMetadata(QueueAttributes.metadataKey(name), value, target);

      return target;
    };
  }

  /**
   * The reflect-metadata key for a decorator name
   */
  static metadataKey(name: QueueDecoratorName): string {
    return `${QueueAttributes.PREFIX}${name}`;
  }

  /**
   * The constructor of a job instance (or the class itself when given one)
   */
  static ctorOf(jobOrClass: unknown): Function | null {
    if (typeof jobOrClass === 'function') {
      return jobOrClass;
    }

    if (jobOrClass !== null && typeof jobOrClass === 'object') {
      return (jobOrClass as any).constructor ?? null;
    }

    return null;
  }

  /**
   * The value one decorator declares for a job class or instance, inherited
   * from the closest class in the chain that declares it.
   */
  static declared<T extends QueueDecoratorName>(jobOrClass: unknown, name: T): QueueDecoratorValues[T] | undefined {
    const ctor = QueueAttributes.ctorOf(jobOrClass);

    if (!ctor) {
      return undefined;
    }

    return Reflect.getMetadata(QueueAttributes.metadataKey(name), ctor) as QueueDecoratorValues[T] | undefined;
  }

  /**
   * All decorator-declared values for a job class or instance (decorator
   * metadata only - no instance properties, no defaults).
   */
  static values(jobOrClass: unknown): QueueDecoratorValues {
    const values: QueueDecoratorValues = {};

    for (const name of QueueAttributes.NAMES) {
      const value = QueueAttributes.declared(jobOrClass, name);

      if (value !== undefined) {
        values[name] = value as never;
      }
    }

    return values;
  }

  /**
   * Resolve the effective queue behavior for a job instance: explicit instance
   * properties (including pending-dispatch fluent settings) win over decorator
   * defaults; decorators win over the framework's field defaults. Keys with no
   * value anywhere stay `undefined` so callers can keep their own fallbacks
   * (e.g. the worker's `options.tries`).
   */
  static resolve(job: Job): ResolvedQueueAttributes {
    const declared = QueueAttributes.values(job);
    const anyJob = job as any;

    const resolved: ResolvedQueueAttributes = {
      connection: anyJob.connection ?? declared.connection,
      queue: anyJob.queue ?? declared.queue,
      delay: anyJob.delay ?? declared.delay,
      tries: QueueAttributes.isExplicit(job, 'tries') ? job.tries : (declared.tries ?? job.tries),
      backoff: anyJob.backoff ?? declared.backoff,
      timeout: QueueAttributes.isExplicit(job, 'timeout') ? job.timeout : (declared.timeout ?? job.timeout),
      maxExceptions: anyJob.maxExceptions ?? declared.maxExceptions,
      failOnTimeout: QueueAttributes.resolveFailOnTimeout(job, declared.failOnTimeout),
      uniqueFor: anyJob.uniqueFor ?? declared.uniqueFor,
      deleteWhenMissingModels: declared.deleteWhenMissingModels ?? false,
      withoutRelations: declared.withoutRelations ?? false,
    };

    if (job.retryUntil) {
      resolved.retryUntil = job.retryUntil;
    } else if (declared.retryFor !== undefined) {
      resolved.retryUntil = new Date(Date.now() + declared.retryFor * 1000);
    }

    return resolved;
  }

  /**
   * Materialize resolved decorator values onto the job instance so every
   * downstream consumer (payload data, drivers, the worker restoring jobs from
   * payloads) sees the same effective configuration as an explicit instance
   * property would produce. Idempotent.
   */
  static applyDefaults(job: Job): void {
    const anyJob = job as any;
    const resolved = QueueAttributes.resolve(job);

    if (resolved.connection !== undefined && anyJob.connection === undefined) {
      anyJob.connection = resolved.connection;
    }

    if (resolved.queue !== undefined && anyJob.queue === undefined) {
      anyJob.queue = resolved.queue;
    }

    if (resolved.delay !== undefined && anyJob.delay === undefined) {
      anyJob.delay = resolved.delay;
    }

    if (resolved.tries !== undefined) {
      anyJob.tries = resolved.tries;
    }

    if (resolved.backoff !== undefined && anyJob.backoff === undefined) {
      anyJob.backoff = resolved.backoff;
    }

    if (resolved.timeout !== undefined) {
      anyJob.timeout = resolved.timeout;
    }

    if (resolved.maxExceptions !== undefined && anyJob.maxExceptions === undefined) {
      anyJob.maxExceptions = resolved.maxExceptions;
    }

    if (resolved.retryUntil !== undefined && anyJob.retryUntil === undefined) {
      anyJob.retryUntil = resolved.retryUntil;
    }

    // An instance already set to true keeps failing on timeout (explicit);
    // false only changes behavior when a decorator explicitly asked for it.
    if (anyJob.failOnTimeout !== true && resolved.failOnTimeout === true) {
      anyJob.failOnTimeout = true;
    }
  }

  /**
   * Whether the worker must fail a job that ran past its timeout.
   *
   * An explicit instance `failOnTimeout = true` or a `@FailOnTimeout` decorator
   * fails the job; `@FailOnTimeout(false)` releases it for another attempt.
   * When nothing was declared the port's historic default - a timeout is
   * terminal - applies (a difference from Laravel, where the flag defaults to
   * retry-until-tries-exhausted).
   */
  static failsOnTimeout(job: Job): boolean {
    if (job.failOnTimeout === true) {
      return true;
    }

    const declared = QueueAttributes.declared(job, 'failOnTimeout');

    return declared ?? true;
  }

  /**
   * Whether a job holds a unique lock: it implements ShouldBeUnique or
   * declares `@UniqueFor` (Laravel likewise treats the attribute as an
   * alternative to the interface; the lock id then falls back to the class
   * name, matching Laravel's default uniqueId).
   */
  static isUnique(job: Job): boolean {
    return isShouldBeUnique(job) || QueueAttributes.declared(job, 'uniqueFor') !== undefined;
  }

  /**
   * The unique id a lock is keyed by for this job
   */
  static uniqueId(job: Job): string {
    if (isShouldBeUnique(job)) {
      return job.uniqueId();
    }

    return QueueAttributes.ctorOf(job)?.name ?? '';
  }

  /**
   * Lock TTL in seconds: explicit property, then decorator, then 0 (no expiry)
   */
  static uniqueFor(job: Job): number {
    const explicit = (job as unknown as ShouldBeUnique).uniqueFor;

    return explicit ?? QueueAttributes.declared(job, 'uniqueFor') ?? 0;
  }

  /**
   * Whether models inside this job's payload serialize without loaded relations
   */
  static omitsRelations(jobOrClass: unknown): boolean {
    return QueueAttributes.declared(jobOrClass, 'withoutRelations') === true;
  }

  /**
   * Whether models inside this job's payload serialize as missing-aware
   * references and the worker deletes the job when one is missing
   */
  static deletesMissingModels(jobOrClass: unknown): boolean {
    return QueueAttributes.declared(jobOrClass, 'deleteWhenMissingModels') === true;
  }

  /**
   * Whether `Job.toJSON` should route model values through this reader at all
   */
  static serializesModels(job: Job): boolean {
    return QueueAttributes.omitsRelations(job) || QueueAttributes.deletesMissingModels(job);
  }

  /**
   * Duck-typed Ensemble model check - keeps the Queue subsystem free of a
   * runtime dependency on Database.
   */
  static isModelLike(value: unknown): boolean {
    return (
      value !== null &&
      typeof value === 'object' &&
      typeof (value as any).toObject === 'function' &&
      typeof (value as any).getRelations === 'function' &&
      typeof (value as any).getKeyName === 'function'
    );
  }

  /**
   * Serialize a model through the existing model serializer (`toObject`),
   * omitting loaded relations under `@WithoutRelations` and wrapping the
   * result in a missing-aware `{ _type: 'Model' }` reference under
   * `@DeleteWhenMissingModels`. The model row's existence cannot be re-checked
   * while restoring (models serialize inline in this port), so `missing`
   * records the state at dispatch time: no primary key, or `exists === false`.
   */
  static serializeModel(job: Job, model: any): Record<string, any> {
    const attributes = model.toObject();

    if (QueueAttributes.omitsRelations(job)) {
      for (const relation of Object.keys(model.getRelations() ?? {})) {
        delete attributes[relation];
      }
    }

    if (!QueueAttributes.deletesMissingModels(job)) {
      return attributes;
    }

    const key = typeof model.getKey === 'function' ? model.getKey() : undefined;
    const missing = key === undefined || key === null || model.exists === false;

    return {
      _type: MODEL_TAG,
      model: model.constructor?.name ?? 'Model',
      key: missing ? null : key,
      missing,
      attributes,
    };
  }

  /**
   * Restore a `{ _type: 'Model' }` reference back to its plain attribute
   * payload, keeping the tag out of user-visible job data.
   */
  static deserializeModel(value: any): Record<string, any> {
    return value && typeof value === 'object' ? (value.attributes ?? {}) : {};
  }

  /**
   * Find the first missing-model reference inside decoded payload data.
   */
  static findMissingModel(data: unknown): MissingModelReference | null {
    if (Array.isArray(data)) {
      for (const item of data) {
        const missing = QueueAttributes.findMissingModel(item);

        if (missing) {
          return missing;
        }
      }

      return null;
    }

    if (data === null || typeof data !== 'object') {
      return null;
    }

    const record = data as Record<string, any>;

    if (record._type === MODEL_TAG && record.missing === true) {
      return { model: String(record.model ?? 'Model'), key: record.key ?? null };
    }

    for (const value of Object.values(record)) {
      const missing = QueueAttributes.findMissingModel(value);

      if (missing) {
        return missing;
      }
    }

    return null;
  }

  /**
   * True when the instance explicitly set a value (anything other than
   * `undefined` or the framework field default). Fluent pending-dispatch
   * settings that repeat a field default (`tries(1)`, `timeout(60)`) are
   * unambiguous intent and count as explicit via their marker.
   */
  protected static isExplicit(job: Job, name: 'tries' | 'timeout'): boolean {
    const marker = (job as any)._explicitQueueSettings;

    if (marker && marker[name] === true) {
      return true;
    }

    const value = (job as any)[name];

    return value !== undefined && value !== QueueAttributes.BASE_DEFAULTS[name];
  }

  /**
   * failOnTimeout precedence: an explicit instance `true` always fails; the
   * decorator can also enable failing; otherwise the instance value
   * (framework default false) is stored as-is to keep payloads unchanged.
   */
  protected static resolveFailOnTimeout(job: Job, declared?: boolean): boolean {
    if (job.failOnTimeout === true) {
      return true;
    }

    return declared ?? job.failOnTimeout ?? false;
  }
}
