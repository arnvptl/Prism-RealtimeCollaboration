import { z } from 'zod';

/** Emails are normalized (trimmed + lower-cased) before format validation and storage. */
export const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

export const registerSchema = z.object({
  email: emailSchema,
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  displayName: z.string().trim().min(1, 'Display name is required').max(80),
});

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Password is required').max(128),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  createdAt: string;
}

export interface AuthResponse {
  token: string;
  /** ISO-8601 timestamp at which the JWT expires. */
  expiresAt: string;
  user: AuthUser;
}

export interface MeResponse {
  user: AuthUser;
}

/** JWT claims carried by access tokens. */
export interface AccessTokenClaims {
  /** User id (JWT `sub`). */
  sub: string;
  email: string;
  /** Issued-at, seconds since epoch. */
  iat: number;
  /** Expiry, seconds since epoch. */
  exp: number;
  iss: string;
  aud: string;
}

export const DEFAULT_JWT_ISSUER = 'collab-editor';
export const DEFAULT_JWT_AUDIENCE = 'collab-api';
export const MIN_JWT_SECRET_LENGTH = 32;
