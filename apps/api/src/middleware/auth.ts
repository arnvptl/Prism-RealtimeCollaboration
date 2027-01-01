import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { HttpError } from '../errors';
import type { TokenService } from '../security/jwt';

export interface AuthContext {
  userId: string;
  email: string;
}

/** Require a valid `Authorization: Bearer <jwt>` header. */
export function requireAuth(tokens: TokenService): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || header.trim().length === 0) {
      next(new HttpError(401, 'unauthorized', 'Missing Authorization header'));
      return;
    }
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    if (!match) {
      next(new HttpError(401, 'unauthorized', 'Authorization header must use the Bearer scheme'));
      return;
    }
    const token = match[1] as string;
    tokens
      .verify(token)
      .then((verified) => {
        req.auth = { userId: verified.userId, email: verified.email };
        next();
      })
      .catch(() => {
        next(new HttpError(401, 'unauthorized', 'Invalid or expired access token'));
      });
  };
}

/** Read the auth context set by requireAuth; throws 401 if absent. */
export function requireAuthContext(req: Request): AuthContext {
  if (!req.auth) {
    throw new HttpError(401, 'unauthorized', 'Authentication required');
  }
  return req.auth;
}
