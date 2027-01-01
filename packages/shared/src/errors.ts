/** Stable machine-readable error codes returned by the REST API. */
export const ERROR_CODES = [
  'validation_error',
  'unauthorized',
  'invalid_credentials',
  'email_taken',
  'forbidden',
  'not_found',
  'document_not_found',
  'snapshot_not_found',
  'user_not_found',
  'cannot_change_owner',
  'cannot_remove_owner',
  'snapshot_unavailable',
  'payload_too_large',
  'internal_error',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ValidationIssue {
  path: string;
  message: string;
}

/** Every non-2xx REST response uses this envelope. */
export interface ApiErrorBody {
  error: {
    code: ErrorCode | string;
    message: string;
    details?: ValidationIssue[] | unknown;
  };
}
