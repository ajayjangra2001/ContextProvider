export type ContextProviderErrorCode =
  | 'OPERATION_CANCELLED'
  | 'INDEXING_FAILED'
  | 'ANALYSIS_FAILED'
  | 'RETRIEVAL_FAILED'
  | 'MCP_TOOL_FAILED'
  | 'PERMISSION_DENIED';

export interface ContextProviderErrorOptions {
  readonly cause?: unknown;
  readonly retryable?: boolean;
}

/** Base error with a stable machine-readable code and optional cause. */
export class ContextProviderError extends Error {
  public readonly code: ContextProviderErrorCode;
  public readonly retryable: boolean;

  public constructor(code: ContextProviderErrorCode, message: string, options: ContextProviderErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.code = code;
    this.retryable = options.retryable ?? false;
  }
}

export class IndexingError extends ContextProviderError {
  public constructor(message: string, options?: ContextProviderErrorOptions) { super('INDEXING_FAILED', message, options); }
}

export class AnalysisError extends ContextProviderError {
  public constructor(message: string, options?: ContextProviderErrorOptions) { super('ANALYSIS_FAILED', message, options); }
}

export class RetrievalError extends ContextProviderError {
  public constructor(message: string, options?: ContextProviderErrorOptions) { super('RETRIEVAL_FAILED', message, options); }
}

export class McpToolError extends ContextProviderError {
  public constructor(message: string, options?: ContextProviderErrorOptions) { super('MCP_TOOL_FAILED', message, options); }
}

export class PermissionDeniedError extends ContextProviderError {
  public constructor(message = 'Permission was denied.', options?: ContextProviderErrorOptions) { super('PERMISSION_DENIED', message, options); }
}

export class OperationCancelledError extends ContextProviderError {
  public constructor(message = 'The operation was cancelled.') { super('OPERATION_CANCELLED', message); }
}
