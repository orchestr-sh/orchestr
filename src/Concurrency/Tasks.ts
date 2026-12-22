/**
 * Concurrency task types and the deterministic serialization format.
 *
 * ## Serialized task format (versioned, deterministic)
 *
 * Every task crossing a driver boundary becomes exactly one JSON object:
 *
 * ```json
 * { "v": 1, "kind": "function", "source": "() => 42" }
 * { "v": 1, "kind": "module", "module": "/abs/path/tasks.mjs", "export": "count", "arguments": [1, 2] }
 * ```
 *
 * - `function` tasks carry the *verbatim* `fn.toString()` source. They must be
 *   self-contained: a deterministic free-variable preflight rejects functions
 *   that reference parent-scope bindings (captured lexical state has no
 *   structured-clone equivalent in JS, unlike PHP's `use (...)` closures -
 *   fail loudly instead of silently reading a same-named global in the child).
 * - `module` tasks are the documented alternative for captured dependencies:
 *   the child/worker imports the module by path and invokes the named export
 *   with structured-clone-safe `arguments`.
 *
 * Task inputs (module arguments) and results must survive structured cloning.
 */
import { pathToFileURL, fileURLToPath } from 'node:url';
import type { ConcurrencyTaskList } from './Contracts/Driver';
import { TaskSerializationException } from './Exceptions/TaskSerializationException';
import { findFreeVariables } from './FreeVariables';
import { assertPlainTransferable } from './StructuredValue';

/**
 * A function task: application-owned code, invoked with no arguments.
 */
export type ConcurrencyTaskFunction = (...args: any[]) => any;

/**
 * A module task: loads `export` (default when omitted) from `module` and
 * invokes it with `arguments`. This is the escape hatch for tasks whose
 * dependencies live in module scope - anything the function form would have
 * to capture.
 */
export interface ConcurrencyModuleTask {
  module: string;
  export?: string;
  arguments?: any[];
}

export type ConcurrencyTask = ConcurrencyTaskFunction | ConcurrencyModuleTask;

/**
 * Positional (array index) or named (record key) task identity, carried on
 * every failure the component reports.
 */
export type ConcurrencyTaskKey = string | number;

/**
 * The wire form of a function task.
 */
export interface SerializedFunctionTask {
  v: 1;
  kind: 'function';
  source: string;
}

/**
 * The wire form of a module task; `module` is an absolute path resolved
 * against the driver's base path on the submitting side.
 */
export interface SerializedModuleTask {
  v: 1;
  kind: 'module';
  module: string;
  export: string;
  arguments: any[];
}

export type SerializedTask = SerializedFunctionTask | SerializedModuleTask;

/**
 * Determine whether a value is a module task descriptor.
 */
export function isModuleTask(task: unknown): task is ConcurrencyModuleTask {
  return typeof task === 'object' && task !== null && !Array.isArray(task) && typeof (task as any).module === 'string';
}

/**
 * Normalize the accepted task-set shapes into ordered [key, task] entries:
 * arrays keep positional (numeric) keys, records keep their string keys, and a
 * bare task wraps into a one-element list.
 * Laravel: Collection::wrap() + Arr::wrap()
 */
export function taskEntries(tasks: ConcurrencyTaskList): Array<[ConcurrencyTaskKey, ConcurrencyTask]> {
  if (typeof tasks === 'function' || isModuleTask(tasks)) {
    return [[0, tasks]];
  }

  if (Array.isArray(tasks)) {
    return tasks.map((task, index) => [index, task] as [ConcurrencyTaskKey, ConcurrencyTask]);
  }

  if (tasks !== null && typeof tasks === 'object') {
    return Object.entries(tasks);
  }

  throw new TaskSerializationException(
    `Concurrency tasks must be a function, a module descriptor, an array or a keyed record; received ${typeof tasks}.`,
    'invalid-task'
  );
}

/**
 * Rebuild the caller's shape from keyed results.
 */
export function shapeResults<R = any>(
  results: Record<string, R>,
  original: ConcurrencyTaskList
): R[] | Record<string, R> {
  if (typeof original === 'function' || isModuleTask(original) || Array.isArray(original)) {
    return Object.keys(results)
      .sort((left, right) => Number(left) - Number(right))
      .map((key) => results[key]);
  }

  const shaped: Record<string, R> = {};

  for (const key of Object.keys(results)) {
    shaped[key] = results[key];
  }

  return shaped;
}

/**
 * The globals available in every execution context this component targets
 * (parent, child process, worker thread, and the ECMAScript standard set).
 * Task code referencing one of these names is self-contained; referencing any
 * other undeclared name means it captured parent scope.
 *
 * Node module-scope names (`require`, `module`, `__dirname`, `process.cwd`
 * state, ...) are deliberately absent: module/task descriptors are the
 * supported way to reach those, because their presence would make sync-driver
 * results diverge from isolated ones.
 */
export const TASK_GLOBALS: ReadonlySet<string> = new Set([
  // ECMAScript
  'Array',
  'ArrayBuffer',
  'BigInt',
  'Boolean',
  'btoa',
  'atob',
  'console',
  'Date',
  'decodeURI',
  'decodeURIComponent',
  'encodeURI',
  'encodeURIComponent',
  'Error',
  'escape',
  'eval',
  'EvalError',
  'FinalizationRegistry',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'Function',
  'globalThis',
  'Infinity',
  'Int8Array',
  'Int16Array',
  'Int32Array',
  'Intl',
  'isFinite',
  'isNaN',
  'JSON',
  'Map',
  'Math',
  'NaN',
  'Number',
  'Object',
  'parseFloat',
  'parseInt',
  'Promise',
  'Proxy',
  'RangeError',
  'ReferenceError',
  'Reflect',
  'RegExp',
  'Set',
  'String',
  'Symbol',
  'SyntaxError',
  'TypeError',
  'undefined',
  'unescape',
  'URIError',
  'WeakMap',
  'WeakRef',
  'WeakSet',
  // WebAPI surface Node exposes
  'AbortController',
  'AbortSignal',
  'AsyncLocalStorage',
  'atob',
  'Blob',
  'BroadcastChannel',
  'btoa',
  'ByteLengthQueuingStrategy',
  'CloseEvent',
  'CompressionStream',
  'CountQueuingStrategy',
  'Crypto',
  'CryptoKey',
  'CustomEvent',
  'DecompressionStream',
  'Event',
  'EventTarget',
  'fetch',
  'File',
  'FormData',
  'Headers',
  'MessageChannel',
  'MessageEvent',
  'MessagePort',
  'performance',
  'ReadableStream',
  'Request',
  'Response',
  'storage',
  'Stream',
  'structuredClone',
  'SubtleCrypto',
  'TextDecoder',
  'TextDecoderStream',
  'TextEncoder',
  'TextEncoderStream',
  'TransformStream',
  'URL',
  'URLPattern',
  'URLSearchParams',
  'WebAssembly',
  'WritableStream',
  // Node timers / scheduling
  'clearImmediate',
  'clearInterval',
  'clearTimeout',
  'queueMicrotask',
  'setImmediate',
  'setInterval',
  'setTimeout',
  // Node ambient objects identical enough across parent/child/worker
  'Buffer',
  'process',
  // lexical helpers
  'arguments',
  'this',
  'super',
]);

/**
 * Serialize an application-owned function into the deterministic wire format.
 *
 * @throws TaskSerializationException when the function is native/bound code,
 * does not compile as a function expression, or references captured
 * parent-scope bindings.
 */
export function serializeFunctionTask(task: ConcurrencyTaskFunction, key?: ConcurrencyTaskKey): SerializedFunctionTask {
  const source = task.toString();

  if (source.includes('[native code]')) {
    throw new TaskSerializationException(
      'Concurrency cannot serialize native/bound code as a task; pass a plain function or a module task.',
      'unsupported-function',
      { taskKey: key }
    );
  }

  let materialized: unknown;

  try {
    // The eval is the point: compiling fn.toString() is how the parent proves
    // the source is a self-contained function expression before it ships.
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    materialized = new Function(`return (${source});`)();
  } catch {
    throw new TaskSerializationException(
      'Concurrency task did not compile as a self-contained function expression.',
      'unsupported-function',
      { taskKey: key }
    );
  }

  if (typeof materialized !== 'function') {
    throw new TaskSerializationException(
      'Concurrency tasks must be functions; the task source did not evaluate to one.',
      'unsupported-function',
      { taskKey: key }
    );
  }

  const captured = findFreeVariables(source, TASK_GLOBALS);

  if (captured.length > 0) {
    throw new TaskSerializationException(
      `Concurrency task [${String(key ?? '?')}] captures lexical state it cannot serialize: ` +
        `${captured.map((name) => `[${name}]`).join(', ')}. JS functions carry their scope chain, which has no ` +
        'structured-clone equivalent. Keep the function self-contained, pass data through a module task ' +
        "(`{ module, export, arguments }`), or use the 'sync' driver for captured closures.",
      'captured-scope',
      { taskKey: key, capturedVariables: captured }
    );
  }

  return { v: 1, kind: 'function', source };
}

/**
 * Validate and normalize a module task descriptor, resolving the module path
 * against `basePath` and asserting its arguments are transferable.
 */
export function serializeModuleTask(
  task: ConcurrencyModuleTask,
  basePath: string,
  key?: ConcurrencyTaskKey
): SerializedModuleTask {
  if (task.export !== undefined && typeof task.export !== 'string') {
    throw new TaskSerializationException(
      'Module task `export` must be a string naming the export to invoke.',
      'invalid-task',
      { taskKey: key }
    );
  }

  if (task.arguments !== undefined && !Array.isArray(task.arguments)) {
    throw new TaskSerializationException(
      'Module task `arguments` must be an array of structured-clone-safe values.',
      'invalid-task',
      { taskKey: key }
    );
  }

  const args = task.arguments ?? [];

  for (const arg of args) {
    assertTransferable(arg, key, 'input');
  }

  return {
    v: 1,
    kind: 'module',
    module: resolveModulePath(task.module, basePath),
    export: task.export ?? 'default',
    arguments: args,
  };
}

/**
 * Serialize any task (function or module descriptor) for an isolated driver.
 */
export function serializeTask(task: ConcurrencyTask, basePath: string, key?: ConcurrencyTaskKey): SerializedTask {
  if (typeof task === 'function') {
    return serializeFunctionTask(task, key);
  }

  if (isModuleTask(task)) {
    return serializeModuleTask(task, basePath, key);
  }

  throw new TaskSerializationException(
    `Concurrency tasks must be application-owned functions or { module, export, arguments } descriptors; received ${typeof task}.`,
    'invalid-task',
    { taskKey: key }
  );
}

/**
 * Resolve a module task path: absolute stays absolute, anything else is
 * relative to the driver's base path (Laravel: ProcessDriver runs children in
 * base_path()).
 */
export function resolveModulePath(module: string, basePath: string): string {
  if (module.startsWith('/') || /^[A-Za-z]:[\\/]/.test(module)) {
    return module;
  }

  return fileURLToPath(new URL(module, appendSlash(pathToFileURL(basePath))));
}

function appendSlash(path: URL): URL {
  return path.pathname.endsWith('/') ? path : new URL(`${path.href}/`);
}

/**
 * Assert a value can cross a driver boundary unchanged. `where` distinguishes
 * rejected inputs from rejected results in the error message. Validated with
 * the strict plain-data rules (mirrored inside the child encoder), so a
 * rejected value is always an explicit failure - never silent data loss.
 */
export function assertTransferable(
  value: unknown,
  key?: ConcurrencyTaskKey,
  where: 'input' | 'result' = 'input'
): void {
  try {
    assertPlainTransferable(value);
  } catch (error) {
    throw new TaskSerializationException(
      `Concurrency task [${String(key ?? '?')}] ${where} is not transferable: ` +
        `${error instanceof Error ? error.message : String(error)}. Functions, symbols, class instances with ` +
        'behaviour, and circular structures cannot cross the process/worker boundary; return plain data ' +
        '(or use module task arguments for dependencies).',
      where === 'input' ? 'unserializable-input' : 'unserializable-result',
      { taskKey: key }
    );
  }
}
