import { Router } from 'express';
import type { Pool } from 'pg';
import {
  loginSchema,
  registerSchema,
  type AuthResponse,
  type MeResponse,
} from '@collab/shared';
import { isUniqueViolation } from '../db';
import { HttpError } from '../errors';
import { requireAuth, requireAuthContext } from '../middleware/auth';
import { getDummyPasswordHash, hashPassword, verifyPassword } from '../security/password';
import type { TokenService } from '../security/jwt';
import {
  findUserByEmail,
  findUserById,
  insertUser,
  toAuthUser,
  type UserRow,
} from '../services/users';
import { parseOrThrow } from '../validation';

export interface AuthRouterDeps {
  pool: Pool;
  tokens: TokenService;
}

export function createAuthRouter({ pool, tokens }: AuthRouterDeps): Router {
  const router = Router();

  router.post('/register', async (req, res) => {
    const input = parseOrThrow(registerSchema, req.body);
    const passwordHash = await hashPassword(input.password);

    let user: UserRow;
    try {
      user = await insertUser(pool, {
        email: input.email,
        displayName: input.displayName,
        passwordHash,
      });
    } catch (error) {
      if (isUniqueViolation(error, 'users_email_key')) {
        throw new HttpError(409, 'email_taken', 'An account with this email already exists');
      }
      throw error;
    }

    const { token, expiresAt } = await tokens.sign({ id: user.id, email: user.email });
    const body: AuthResponse = { token, expiresAt, user: toAuthUser(user) };
    res.status(201).json(body);
  });

  router.post('/login', async (req, res) => {
    const input = parseOrThrow(loginSchema, req.body);
    const user = await findUserByEmail(pool, input.email);

    if (!user) {
      // Equalize timing with the wrong-password path and never reveal whether
      // the email exists.
      await verifyPassword(input.password, await getDummyPasswordHash());
      throw new HttpError(401, 'invalid_credentials', 'Invalid email or password');
    }

    const valid = await verifyPassword(input.password, user.password_hash);
    if (!valid) {
      throw new HttpError(401, 'invalid_credentials', 'Invalid email or password');
    }

    const { token, expiresAt } = await tokens.sign({ id: user.id, email: user.email });
    const body: AuthResponse = { token, expiresAt, user: toAuthUser(user) };
    res.status(200).json(body);
  });

  router.get('/me', requireAuth(tokens), async (req, res) => {
    const auth = requireAuthContext(req);
    const user = await findUserById(pool, auth.userId);
    if (!user) {
      throw new HttpError(401, 'unauthorized', 'Account no longer exists');
    }
    const body: MeResponse = { user: toAuthUser(user) };
    res.status(200).json(body);
  });

  return router;
}
