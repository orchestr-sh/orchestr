/**
 * ProcessStartFailedException
 *
 * Thrown when the operating system refuses to spawn the child at all -
 * a missing executable for a shell-free array command, for example. The
 * underlying Node error (with its `code`, like ENOENT) is preserved as
 * the standard `cause`. Mirrors Symfony's ProcessStartFailedException,
 * the start-time failure Laravel surfaces through this namespace.
 */

export class ProcessStartFailedException extends Error {
  /**
   * The command line that failed to start
   */
  readonly command: string;

  constructor(command: string, original: Error) {
    super(`Failed to start process ["${command}"]: ${original.message}`, { cause: original });

    this.name = 'ProcessStartFailedException';
    this.command = command;
  }
}
