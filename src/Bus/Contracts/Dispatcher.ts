/**
 * Dispatcher Contract
 *
 * The command bus interface every dispatcher implements.
 * Laravel: Illuminate\Contracts\Bus\Dispatcher.
 */

import type { Job } from '@/Queue/Job';
import type { PendingChain } from '@/Queue/PendingChain';
import type { CommandHandlerPairs } from '../Mapper';
import type { BusMiddlewarePipe } from './BusMiddleware';

export interface DispatcherContract {
  /**
   * Dispatch a command to its appropriate handler (queue or in-process)
   */
  dispatch(command: object): Promise<any>;

  /**
   * Dispatch a command to its appropriate handler in the current process
   */
  dispatchSync(command: object, handler?: any): Promise<any>;

  /**
   * Dispatch a command in the current process without the synchronous queue
   */
  dispatchNow(command: object, handler?: any): Promise<any>;

  /**
   * Dispatch a command only after the current response has been sent
   */
  dispatchAfterResponse(command: object, handler?: any): void;

  /**
   * Determine if the given command has a mapped handler
   */
  hasCommandHandler(command: object): boolean;

  /**
   * Retrieve the (container-resolved) handler mapped to a command
   */
  getCommandHandler(command: object): object | null;

  /**
   * Set the pipes commands should be piped through before dispatching
   */
  pipeThrough(pipes: BusMiddlewarePipe[]): DispatcherContract;

  /**
   * Map commands to their handlers
   */
  map(map: CommandHandlerPairs): DispatcherContract;

  /**
   * Create a new chain of queueable jobs
   */
  chain(jobs: Job[]): PendingChain;
}
