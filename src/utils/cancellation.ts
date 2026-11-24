import { OperationCancelledError } from './errors';

/** Structural subset shared by VS Code cancellation tokens and common adapters. */
export interface CancellationTokenLike {
  readonly isCancellationRequested: boolean;
}

export function isCancellationRequested(token: CancellationTokenLike): boolean {
  return token.isCancellationRequested;
}

/** Throws a typed cancellation error when cancellation has been requested. */
export function throwIfCancellationRequested(token: CancellationTokenLike): void {
  if (isCancellationRequested(token)) throw new OperationCancelledError();
}
