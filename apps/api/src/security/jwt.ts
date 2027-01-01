import { SignJWT, errors as joseErrors, jwtVerify } from 'jose';
import { MIN_JWT_SECRET_LENGTH } from '@collab/shared';

export interface TokenServiceConfig {
  secret: string;
  issuer: string;
  audience: string;
  ttlSeconds: number;
}

export interface SignedToken {
  token: string;
  /** ISO-8601 expiry timestamp. */
  expiresAt: string;
}

export interface VerifiedToken {
  userId: string;
  email: string;
  expiresAt: Date;
}

export type TokenFailureReason = 'expired' | 'invalid';

export class TokenVerificationError extends Error {
  readonly reason: TokenFailureReason;

  constructor(reason: TokenFailureReason, message: string) {
    super(message);
    this.name = 'TokenVerificationError';
    this.reason = reason;
  }
}

export interface TokenService {
  sign(user: { id: string; email: string }): Promise<SignedToken>;
  verify(token: string): Promise<VerifiedToken>;
}

const ALGORITHM = 'HS256';

export function createTokenService(config: TokenServiceConfig): TokenService {
  if (config.secret.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(`JWT secret must be at least ${MIN_JWT_SECRET_LENGTH} characters`);
  }
  if (!Number.isInteger(config.ttlSeconds) || config.ttlSeconds < 1) {
    throw new Error('JWT TTL must be a positive integer number of seconds');
  }
  const key = new TextEncoder().encode(config.secret);

  return {
    async sign(user: { id: string; email: string }): Promise<SignedToken> {
      const issuedAt = Math.floor(Date.now() / 1000);
      const expiresAtSeconds = issuedAt + config.ttlSeconds;
      const token = await new SignJWT({ email: user.email })
        .setProtectedHeader({ alg: ALGORITHM, typ: 'JWT' })
        .setSubject(user.id)
        .setIssuer(config.issuer)
        .setAudience(config.audience)
        .setIssuedAt(issuedAt)
        .setExpirationTime(expiresAtSeconds)
        .sign(key);
      return { token, expiresAt: new Date(expiresAtSeconds * 1000).toISOString() };
    },

    async verify(token: string): Promise<VerifiedToken> {
      try {
        const { payload } = await jwtVerify(token, key, {
          issuer: config.issuer,
          audience: config.audience,
          // Pinning the algorithm prevents "alg: none" and algorithm-confusion attacks.
          algorithms: [ALGORITHM],
        });
        if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
          throw new TokenVerificationError('invalid', 'Token is missing the subject claim');
        }
        if (typeof payload.email !== 'string' || payload.email.length === 0) {
          throw new TokenVerificationError('invalid', 'Token is missing the email claim');
        }
        const expiresAt = new Date((payload.exp ?? 0) * 1000);
        return { userId: payload.sub, email: payload.email, expiresAt };
      } catch (error) {
        if (error instanceof TokenVerificationError) throw error;
        if (error instanceof joseErrors.JWTExpired) {
          throw new TokenVerificationError('expired', 'Token has expired');
        }
        throw new TokenVerificationError('invalid', 'Token is invalid');
      }
    },
  };
}
