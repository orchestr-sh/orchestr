import type { ConcurrencyTaskKey } from './Exceptions/TaskFailedException';
/**
 * Parent-side value transfer helpers for the process driver.
 *
 * StructuredValue decodes the tagged JSON the supervised child emits (the
 * encoder lives in EntryPoints.ts and is mirrored here; a test drives every
 * supported tag through all three drivers so the pair cannot drift). The
 * worker driver does not need any of this - postMessage structured-clones natively.
 */
import { ENVELOPE_MARKER } from './EntryPoints';
import { TaskSerializationException } from './Exceptions/TaskSerializationException';

/**
 * The JSON node shape produced by the child encoder.
 */
type EncodedNode = unknown;

/**
 * Remote error information carried inside an envelope.
 */
export interface RemoteTaskError {
  name: string;
  message: string;
  stack?: string;
  /** True when the task threw a non-Error value */
  isValue?: boolean;
}

/**
 * A decoded driver envelope.
 */
export interface TaskEnvelope {
  ok: boolean;
  value?: EncodedNode;
  error?: RemoteTaskError;
}

/**
 * Strict transferability validation mirroring the child encoder: everything
 * the wire format can round-trip (primitives incl. undefined/NaN/bigint,
 * Date, RegExp, Error, Map, Set, ArrayBuffer views, plain objects/arrays)
 * passes; functions, symbols, circular references, and anything with a custom
 * prototype throw a TypeError naming the offender. Both isolated drivers
 * validate inputs with this before spawning, and the process child validates
 * results with its mirror - explicit rejection, never silent lossy transport.
 */
export function assertPlainTransferable(value: unknown, seen: WeakSet<object> = new WeakSet()): void {
  if (value === null) {
    return;
  }

  const type = typeof value;

  if (type === 'boolean' || type === 'string' || type === 'bigint' || type === 'undefined' || type === 'number') {
    return;
  }

  if (type === 'function' || type === 'symbol') {
    throw new TypeError(`${type} values are not transferable across concurrency boundaries`);
  }

  if (value instanceof Date || value instanceof RegExp || value instanceof Error) {
    return;
  }

  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return;
  }

  const object = value as object;

  if (seen.has(object)) {
    throw new TypeError('circular references are not transferable across concurrency boundaries');
  }

  seen.add(object);

  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        assertPlainTransferable(item, seen);
      }
      return;
    }

    if (value instanceof Map) {
      for (const [k, v] of value) {
        assertPlainTransferable(k, seen);
        assertPlainTransferable(v, seen);
      }
      return;
    }

    if (value instanceof Set) {
      for (const item of value) {
        assertPlainTransferable(item, seen);
      }
      return;
    }

    const proto = Object.getPrototypeOf(object);

    if (proto !== Object.prototype && proto !== null) {
      const label = (object as any).constructor?.name ?? 'instance';
      throw new TypeError(`${label} values are not transferable across concurrency boundaries; use plain data`);
    }

    for (const item of Object.values(object)) {
      assertPlainTransferable(item, seen);
    }
  } finally {
    seen.delete(object);
  }
}

/**
 * Extract the (last) valid envelope line from a child's stdout. Task code is
 * free to print whatever it likes on stdout; only the framed, base64 payload
 * after the marker is trusted, and it is searched from the end the way
 * Laravel's ProcessDriver scans for its own envelope marker.
 */
export function parseEnvelope(stdout: string, key?: ConcurrencyTaskKey): TaskEnvelope {
  const marker = ENVELOPE_MARKER;

  let position = stdout.lastIndexOf(marker);

  while (position !== -1) {
    const line = stdout
      .slice(position + marker.length)
      .split('\n')[0]
      .trim();

    try {
      const json = Buffer.from(line, 'base64').toString('utf8');
      const parsed = JSON.parse(json);

      if (parsed !== null && typeof parsed === 'object' && typeof parsed.ok === 'boolean') {
        return parsed as TaskEnvelope;
      }
    } catch {
      // Not our envelope; keep searching backwards.
    }

    position = position === 0 ? -1 : stdout.lastIndexOf(marker, position - 1);
  }

  throw new TaskSerializationException(
    `Concurrent process for task [${String(key ?? '?')}] did not return a valid result envelope. Output: ` +
      `${stdout.trim().slice(0, 200)}`,
    'invalid-task'
  );
}

/**
 * Rebuild a structured-clone-safe value from the child's tagged encoding.
 */
export function decodeValue(node: EncodedNode): any {
  if (node === null || typeof node !== 'object') {
    return node;
  }

  if (Array.isArray(node)) {
    return node.map(decodeValue);
  }

  const record = node as Record<string, any>;

  switch (record.$) {
    case 'undef':
      return undefined;
    case 'num':
      return Number(record.v);
    case 'bigint':
      return BigInt(record.v);
    case 'date':
      return new Date(record.v);
    case 'regexp':
      return new RegExp(record.v, record.f);
    case 'error':
      return reviveRemoteError(record.v as RemoteTaskError);
    case 'binary':
      return decodeBinary(record.c, record.v);
    case 'map':
      return new Map((record.v as [EncodedNode, EncodedNode][]).map(([k, v]) => [decodeValue(k), decodeValue(v)]));
    case 'set':
      return new Set((record.v as EncodedNode[]).map(decodeValue));
    default: {
      const plain: Record<string, any> = {};

      for (const [prop, value] of Object.entries(record)) {
        plain[prop] = decodeValue(value);
      }

      return plain;
    }
  }
}

const TYPED_ARRAYS: Record<string, new (input: ArrayLike<number> | ArrayBuffer) => ArrayBufferView> = {
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
};

/**
 * Decode an ArrayBuffer/typed-array/Buffer/DataView node. The child encoded
 * exactly the view's own bytes, so the parent rebuilds a standalone buffer.
 */
function decodeBinary(ctor: string, payload: string): unknown {
  const bytes = Buffer.from(payload, 'base64');
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

  if (ctor === 'ArrayBuffer') {
    return buffer;
  }

  if (ctor === 'Buffer') {
    return Buffer.from(buffer);
  }

  if (ctor === 'DataView') {
    return new DataView(buffer);
  }

  if (ctor === 'Float16Array' && typeof (globalThis as any).Float16Array === 'function') {
    return new (globalThis as any).Float16Array(buffer);
  }

  const TypedArray = TYPED_ARRAYS[ctor];

  return TypedArray === undefined ? new Uint8Array(buffer) : new TypedArray(buffer);
}

/**
 * Turn remote error information into a local Error that keeps the original
 * name, message and stack text, so `instanceof`-free consumers still read a
 * faithful failure.
 */
export function reviveRemoteError(error: RemoteTaskError): Error {
  const revived = new Error(error.message);
  revived.name = error.name ?? 'Error';

  if (error.stack) {
    revived.stack = error.stack;
  }

  return revived;
}
