import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import type { Pool } from 'pg';
import type { SnapshotStore } from '@collab/backend-core';
import type { ApiErrorBody } from '@collab/shared';
import type { ApiConfig } from './config';
import { HttpError } from './errors';
import { createAuthRouter } from './routes/auth';
import { createDocumentsRouter } from './routes/documents';
import { createSnapshotsRouter } from './routes/snapshots';
import { createTokenService, type TokenService } from './security/jwt';
import type { ControlPublisher } from './services/restore';

export interface AppDependencies {
  pool: Pool;
  config: ApiConfig;
  snapshotStore: SnapshotStore;
  controlPublisher: ControlPublisher;
  /** Injectable for tests; defaults to a service built from config. */
  tokens?: TokenService;
}

function errorBody(code: string, message: string, details?: unknown): ApiErrorBody {
  return {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    },
  };
}

export function createApp(deps: AppDependencies): express.Express {
  const tokens =
    deps.tokens ??
    createTokenService({
      secret: deps.config.jwtSecret,
      issuer: deps.config.jwtIssuer,
      audience: deps.config.jwtAudience,
      ttlSeconds: deps.config.jwtTtlSeconds,
    });

  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());

  const corsOrigins = deps.config.corsOrigins;
  app.use(
    cors({
      origin: corsOrigins.includes('*') ? true : corsOrigins,
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    }),
  );

  app.use(express.json({ limit: '64kb' }));

  app.get('/healthz', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.get('/readyz', async (_req, res) => {
    try {
      await deps.pool.query('SELECT 1');
      res.status(200).json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  app.use('/api/auth', createAuthRouter({ pool: deps.pool, tokens }));
  app.use(
    '/api/documents',
    createDocumentsRouter({
      pool: deps.pool,
      tokens,
      snapshotStore: deps.snapshotStore,
      controlPublisher: deps.controlPublisher,
    }),
  );
  app.use('/api/documents', createSnapshotsRouter({ pool: deps.pool, tokens }));

  app.use((req, _res, next) => {
    next(new HttpError(404, 'not_found', `Route not found: ${req.method} ${req.path}`));
  });

  // Central error handler. Express 5 forwards rejected async handlers here.
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;

    if (error instanceof HttpError) {
      res
        .status(error.status)
        .json(errorBody(error.code, error.message, error.details));
      return;
    }

    // Malformed JSON from express.json().
    if (
      error instanceof SyntaxError &&
      typeof (error as { status?: unknown }).status === 'number' &&
      (error as { status: number }).status === 400
    ) {
      res.status(400).json(errorBody('validation_error', 'Request body is not valid JSON'));
      return;
    }

    // Body larger than the 64kb JSON limit.
    if (typeof error === 'object' && error !== null) {
      const record = error as { type?: unknown; status?: unknown; statusCode?: unknown };
      if (
        record.type === 'entity.too.large' ||
        record.status === 413 ||
        record.statusCode === 413
      ) {
        res.status(413).json(errorBody('payload_too_large', 'Request body is too large'));
        return;
      }
    }

    console.error('[api] unhandled error:', error);
    res.status(500).json(errorBody('internal_error', 'Unexpected server error'));
  });

  return app;
}
