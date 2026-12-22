/**
 * Mapper - Command Handler Resolver
 *
 * Associates command classes with handler classes so a command does not have
 * to know how it is executed. Handlers are resolved through the container, so
 * constructor dependencies (and contract bindings) are injected automatically.
 *
 * Laravel: the `$handlers` map on Illuminate\Bus\Dispatcher plus its
 * `getCommandHandler()` container resolution, extracted into a dedicated
 * resolver per the bus design.
 *
 * @example
 * ```typescript
 * Bus.map([[UpdatePodcast, UpdatePodcastHandler]]);
 *
 * class UpdatePodcastHandler {
 *   constructor(private readonly db: DatabaseManager) {} // injected
 *
 *   async handle(command: UpdatePodcast): Promise<void> { ... }
 * }
 * ```
 */

import type { Container } from '@/Container/Container';

/**
 * Command constructor the mapper keys on (`new (X)` instances match via their
 * `constructor`, mirroring Laravel's `$command::class` lookup).
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export type CommandTarget = Function;

/**
 * Where a handler comes from: a class (built through the container with
 * dependency injection), a container binding name, or a ready instance.
 */
export type HandlerTarget = string | CommandTarget | object;

/**
 * A single `[command, handler]` pair, Laravel's
 * `[[UpdatePodcast::class, UpdatePodcastHandler::class]]` form.
 */
export type CommandHandlerPair = [CommandTarget, HandlerTarget];

/**
 * Accepted shapes of `Bus.map(...)`: an array of pairs or a Map.
 */
export type CommandHandlerPairs = CommandHandlerPair[] | Map<CommandTarget, HandlerTarget>;

export class Mapper {
  /**
   * Registered command class => handler target pairs
   */
  protected handlers: Map<CommandTarget, HandlerTarget> = new Map();

  constructor(protected container: Container) {}

  /**
   * Map the given commands to their handlers (merges with existing pairs)
   * Laravel: Dispatcher::map()
   */
  map(map: CommandHandlerPairs): this {
    const pairs = map instanceof Map ? Array.from(map.entries()) : map;

    for (const [command, handler] of pairs) {
      this.handlers.set(command, handler);
    }

    return this;
  }

  /**
   * Determine if a handler is mapped for the given command instance
   * Laravel: Dispatcher::hasCommandHandler()
   */
  hasCommandHandler(command: object): boolean {
    return this.handlers.has(command.constructor);
  }

  /**
   * Resolve the handler instance for a command, or null when unmapped.
   * Laravel: Dispatcher::getCommandHandler()
   */
  getCommandHandler(command: object): object | null {
    const target = this.handlers.get(command.constructor);

    if (target === undefined) {
      return null;
    }

    return this.resolveHandler(target);
  }

  /**
   * Build the handler from its mapped target. Classes and binding names go
   * through the container so their constructor dependencies are injected.
   */
  protected resolveHandler(target: HandlerTarget): object {
    if (typeof target === 'string') {
      return this.container.make<object>(target);
    }

    if (typeof target === 'function') {
      return this.container.make<object>(target);
    }

    return target;
  }
}
