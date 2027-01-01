import type { ErrorCode, ValidationIssue } from '@collab/shared';

/** Error carrying an HTTP status and the stable API error code. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: ErrorCode | string;
  readonly details: ValidationIssue[] | unknown | undefined;

  constructor(status: number, code: ErrorCode | string, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
