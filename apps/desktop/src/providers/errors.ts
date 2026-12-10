// Typed provider errors (SPEC §H, D13). Errors are structured and never crash the app.

export class ProfileUnavailableError extends Error {
  readonly profile: string;
  readonly reason: string;

  constructor(profile: string, reason: string) {
    super(`Profile "${profile}" is unavailable: ${reason}`);
    this.name = 'ProfileUnavailableError';
    this.profile = profile;
    this.reason = reason;
  }
}

export type ProviderErrorCode =
  | 'missing_key'
  | 'missing_image'
  | 'http_error'
  | 'network_error'
  | 'parse_error'
  | 'invalid_box'
  | 'aborted'
  | 'unsupported'
  | 'not_connected';

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly providerId: string;
  readonly recoverable: boolean;
  readonly status?: number;

  constructor(opts: {
    code: ProviderErrorCode;
    providerId: string;
    message: string;
    recoverable?: boolean;
    status?: number;
    cause?: unknown;
  }) {
    super(opts.message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'ProviderError';
    this.code = opts.code;
    this.providerId = opts.providerId;
    this.recoverable = opts.recoverable ?? true;
    this.status = opts.status;
  }
}

export function createAbortError(message = 'Operation aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === 'AbortError') ||
    (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError')
  );
}
