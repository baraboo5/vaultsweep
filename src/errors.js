export class UpstreamError extends Error {
  constructor(service, kind, message, { status = null, retryable = false, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'UpstreamError';
    this.service = service;
    this.kind = kind;
    this.status = status;
    this.retryable = retryable;
  }
}

export function isUpstreamError(error, service) {
  return error instanceof UpstreamError && (!service || error.service === service);
}

export function isRetryableError(error) {
  return error instanceof UpstreamError && error.retryable === true;
}
