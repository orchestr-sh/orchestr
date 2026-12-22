/**
 * SelfHandling Contract
 *
 * Commands that carry their own `handle` method execute themselves when no
 * mapped handler exists. Laravel achieves the same through duck typing on
 * `method_exists($command, 'handle')` (Illuminate\Bus\Dispatcher::dispatchNow)
 * with the historic `Illuminate\Contracts\Bus\SelfHandling` marker.
 *
 * @example
 * ```typescript
 * class DeployPodcast implements SelfHandling {
 *   async handle(): Promise<void> { ... }
 * }
 * ```
 */

export interface SelfHandling {
  handle(...args: any[]): any;
}

/**
 * Type guard: does this command handle itself?
 */
export function isSelfHandling(command: any): command is SelfHandling {
  return command !== null && typeof command === 'object' && typeof command.handle === 'function';
}
