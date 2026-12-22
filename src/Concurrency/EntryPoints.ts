/**
 * Supervised execution entry points for the process and worker drivers.
 *
 * Both scripts speak one deterministic protocol around the serialized task
 * wire format (see Tasks.ts):
 *
 * - **process driver**: `node -e CHILD_ENTRY_SCRIPT`; the payload (a
 *   SerializedTask) is written to the child's stdin, and the child answers
 *   with a single envelope line on stdout. The line is base64 of the JSON
 *   envelope, framed by ENVELOPE_MARKER so application output from the task
 *   itself can never be confused with the result. The child's stdout write is
 *   a single process.stdout.write() call, which is atomic on pipes for
 *   messages under the pipe buffer size, so interleaved console.log lines from
 *   task code cannot split an envelope.
 * - **worker driver**: `new Worker(WORKER_ENTRY_SCRIPT, { eval: true,
 *   workerData })`; answers via parentPort.postMessage, which gives native
 *   structured-clone transfer of inputs (workerData) and results.
 *
 * Envelope: `{ ok: true, value }` or `{ ok: false, error: { name, message,
 * stack, isValue? } }`. For the process child the value travels through a
 * structured-clone-subset JSON encoder (undefined, NaN/Infinity, bigint, Date,
 * RegExp, Map, Set, ArrayBuffer/TypedArrays, Buffer, Error, plain
 * objects/arrays); anything outside that subset is rejected explicitly as an
 * unserializable result.
 *
 * These scripts are deliberately plain self-contained JavaScript strings:
 * they run inside fresh node interpreters (`node -e`, CJS worker threads)
 * without the Orchestr package being importable there, so no bundler pass or
 * path resolution can take part in their delivery.
 */

/**
 * Framing marker for the child's stdout envelope line.
 */
export const ENVELOPE_MARKER = '@@ORCH-CONCURRENCY-V1@@';

/**
 * Shared JS source for the structured-clone-subset encoder, used by the
 * child process (its TS twin in StructuredValue.ts decodes on this side).
 * Kept in sync by tests/Concurrency/Drivers.test.ts.
 */
const ENCODE_SOURCE = `
  function encodeValue(value, seen) {
    if (value === undefined) return { '$': 'undef' };
    if (value === null) return null;
    const type = typeof value;
    if (type === 'boolean' || type === 'string') return value;
    if (type === 'number') {
      if (Number.isFinite(value)) return value;
      return { '$': 'num', v: String(value) };
    }
    if (type === 'bigint') return { '$': 'bigint', v: value.toString() };
    if (type === 'function' || type === 'symbol') {
      throw new TypeError('Concurrency result is not transferable: ' + type + ' values cannot cross the process boundary');
    }
    if (value instanceof Date) return { '$': 'date', v: value.toISOString() };
    if (value instanceof RegExp) return { '$': 'regexp', v: value.source, f: value.flags };
    if (value instanceof Error) {
      return { '$': 'error', v: { name: value.name, message: value.message, stack: value.stack } };
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      const whole = value instanceof ArrayBuffer;
      const bytes = whole ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      return { '$': 'binary', c: whole ? 'ArrayBuffer' : value.constructor.name, v: Buffer.from(bytes).toString('base64') };
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) throw new TypeError('Concurrency result is not transferable: circular references');
      seen.add(value);
      try {
        return value.map(function (item) { return encodeValue(item, seen); });
      } finally {
        seen.delete(value);
      }
    }

    if (seen.has(value)) throw new TypeError('Concurrency result is not transferable: circular references');
    if (type !== 'object') throw new TypeError('Concurrency result is not transferable: ' + type);

    if (value instanceof Map) {
      seen.add(value);
      try {
        return { '$': 'map', v: Array.from(value.entries()).map(function (entry) { return [encodeValue(entry[0], seen), encodeValue(entry[1], seen)]; }) };
      } finally {
        seen.delete(value);
      }
    }

    if (value instanceof Set) {
      seen.add(value);
      try {
        return { '$': 'set', v: Array.from(value.values()).map(function (item) { return encodeValue(item, seen); }) };
      } finally {
        seen.delete(value);
      }
    }

    // Only plain data crosses: anything with a custom prototype (servers,
    // sockets, class instances) is rejected instead of silently losing its
    // behaviour. Return plain objects/arrays.
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      const label = value.constructor && value.constructor.name ? value.constructor.name : 'instance';
      throw new TypeError('Concurrency result is not transferable: ' + label + ' values cannot cross the process boundary; return plain data');
    }

    seen.add(value);
    try {
      var out = {};
      for (var key of Object.keys(value)) out[key] = encodeValue(value[key], seen);
      return out;
    } finally {
      seen.delete(value);
    }
  }
`;

/**
 * Task resolution shared by both entry points: rebuild the function from its
 * serialized source, or import the module export. Written module-type-agnostic
 * on purpose - `node -e` and `Worker(..., { eval: true })` run as CommonJS or
 * ES modules depending on how the parent was started, so the scripts avoid
 * `require`, top-level await, and anything else tied to one module system.
 */
const RESOLVE_SOURCE = `
  async function resolveTask(task) {
    if (task.kind === 'function') {
      return (0, eval)('(' + task.source + ')');
    }

    const { pathToFileURL } = await import('node:url');
    const mod = await import(pathToFileURL(task.module).href);
    const fn = task.export === 'default' ? (mod.default !== undefined ? mod.default : mod) : mod[task.export];

    if (typeof fn !== 'function') {
      throw new Error('Concurrency module task [' + task.module + '] has no callable export [' + task.export + '].');
    }

    return fn;
  }

  function errorEnvelope(error) {
    if (error instanceof Error) {
      return { ok: false, error: { name: error.name, message: error.message, stack: error.stack } };
    }

    return { ok: false, error: { message: String(error), isValue: true } };
  }
`;

/**
 * The `node -e` script for the process driver.
 */
export const CHILD_ENTRY_SCRIPT = `
'use strict';
${ENCODE_SOURCE}
${RESOLVE_SOURCE}

async function main() {
  let raw = '';

  for await (const chunk of process.stdin) {
    raw += chunk;
  }

  const task = JSON.parse(raw);
  const fn = await resolveTask(task);
  const result = await fn.apply(undefined, task.kind === 'module' ? task.arguments : []);

  let encoded;

  try {
    encoded = encodeValue(result, new Set());
  } catch (encodeError) {
    // Values that cannot survive structured clone are a transfer failure, not
    // a task failure; name it so the parent maps it back to a
    // TaskSerializationException.
    writeEnvelope({ ok: false, error: { name: 'TaskSerializationException', message: encodeError.message, stack: encodeError.stack } });
    return;
  }

  writeEnvelope({ ok: true, value: encoded });
}

function writeEnvelope(envelope) {
  const line = '${ENVELOPE_MARKER}' + Buffer.from(JSON.stringify(envelope)).toString('base64') + '\\n';

  process.stdout.write(line, function () {
    process.exit(0);
  });
}

main().catch(function (error) {
  writeEnvelope(errorEnvelope(error));
});
`;

/**
 * The worker_threads script for the worker driver.
 */
export const WORKER_ENTRY_SCRIPT = `
(async function () {
  const { parentPort, workerData } = await import('node:worker_threads');
  ${RESOLVE_SOURCE}

  try {
    const task = workerData;
    const fn = await resolveTask(task);
    const result = await fn.apply(undefined, task.kind === 'module' ? task.arguments : []);

    // postMessage performs the structured clone; unclonable results throw a
    // DataCloneError, which the parent maps back to a serialization failure.
    parentPort.postMessage({ ok: true, value: result });
  } catch (error) {
    try {
      parentPort.postMessage(errorEnvelope(error));
    } catch (postError) {
      process.exitCode = 1;
    }
  }
})();
`;

/**
 * Marker prefix used to name serialization problems coming back from an
 * isolated context so the parent can re-raise them as TaskSerializationException.
 */
export const REMOTE_SERIALIZATION_ERRORS = new Set(['DataCloneError', 'TaskSerializationException']);
