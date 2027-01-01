import type { ValidationIssue } from '@collab/shared';
import type { z } from 'zod';
import { HttpError } from './errors';

export function formatZodIssues(error: z.ZodError): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }));
}

/** Parse untrusted input with a Zod schema or throw a 400 validation_error. */
export function parseOrThrow<S extends z.ZodType>(
  schema: S,
  input: unknown,
  message = 'Request validation failed',
): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new HttpError(400, 'validation_error', message, formatZodIssues(result.error));
  }
  return result.data;
}
