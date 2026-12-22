import type { ConcurrencyTaskKey } from './TaskFailedException';
/**
 * TaskSerializationException
 *
 * Raised when a task cannot cross the driver boundary:
 *
 * - a function references captured lexical state (a closure over parent-scope
 *   bindings). PHP can serialize `use (...)` closures; JavaScript functions
 *   carry their whole scope chain, which has no structured-clone equivalent.
 *   Orchestr fails explicitly and names the captured identifiers instead of
 *   silently running against a wrong or missing global. Pass the dependency as
 *   a module task (`{ module, export, arguments }`) or keep the function
 *   self-contained.
 * - task arguments or results are not structured-clone-safe.
 *
 * Laravel: SerializableClosure throws at serialize() time; this is the same
 * posture, applied to what JS can and cannot transfer.
 */
import { ConcurrencyException } from './ConcurrencyException';

export type TaskSerializationProblem =
  /** Function references parent-scope bindings that cannot be serialized */
  | 'captured-scope'
  /** Function source is not a serializable function expression */
  | 'unsupported-function'
  /** Task arguments do not survive structured cloning */
  | 'unserializable-input'
  /** Task result does not survive structured cloning */
  | 'unserializable-result'
  /** Task descriptor is malformed */
  | 'invalid-task';

export class TaskSerializationException extends ConcurrencyException {
  readonly taskKey?: ConcurrencyTaskKey;

  readonly problem: TaskSerializationProblem;

  /** Captured identifiers, when problem is 'captured-scope' */
  readonly capturedVariables: string[];

  constructor(
    message: string,
    problem: TaskSerializationProblem,
    options: { taskKey?: ConcurrencyTaskKey; capturedVariables?: string[] } = {}
  ) {
    super(message);

    this.name = 'TaskSerializationException';
    this.problem = problem;
    this.taskKey = options.taskKey;
    this.capturedVariables = options.capturedVariables ?? [];
  }
}
