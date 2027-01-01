import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { SignJWT } from 'jose';
import {
  auth,
  registerUser,
  setupHarness,
  type TestHarness,
  type TestUser,
} from './helpers';

let harness: TestHarness;

beforeAll(async () => {
  harness = await setupHarness();
});

afterAll(async () => {
  await harness.close();
});

beforeEach(async () => {
  await harness.reset();
});

describe('health endpoints', () => {
  it('GET /healthz reports liveness without touching the database', async () => {
    const res = await request(harness.app).get('/healthz').expect(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /readyz checks the database and reports readiness', async () => {
    const res = await request(harness.app).get('/readyz').expect(200);
    expect(res.body).toEqual({ status: 'ready' });
  });

  it('returns the standard error envelope for unknown routes', async () => {
    const res = await request(harness.app).get('/api/does-not-exist').expect(404);
    expect(res.body).toMatchObject({ error: { code: 'not_found' } });
    expect(typeof res.body.error.message).toBe('string');
  });

  it('returns validation_error for malformed JSON bodies', async () => {
    const res = await request(harness.app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email": "a@example.com", ')
      .expect(400);
    expect(res.body.error.code).toBe('validation_error');
  });
});

describe('POST /api/auth/register', () => {
  it('creates an account, returns a JWT session, and never exposes the password hash', async () => {
    const res = await request(harness.app)
      .post('/api/auth/register')
      .send({ email: '  Alice@Example.COM ', password: 'correct-horse-battery', displayName: '  Alice  ' })
      .expect(201);

    expect(res.body.token.split('.')).toHaveLength(3);
    expect(Date.parse(res.body.expiresAt)).toBeGreaterThan(Date.now());
    expect(res.body.user).toMatchObject({
      email: 'alice@example.com',
      displayName: 'Alice',
    });
    expect(typeof res.body.user.id).toBe('string');
    expect(typeof res.body.user.createdAt).toBe('string');
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('correct-horse-battery');
    expect(raw).not.toContain('scrypt$');

    const row = await harness.pool.query<{ password_hash: string; email: string }>(
      'SELECT password_hash, email FROM users WHERE id = $1',
      [res.body.user.id],
    );
    expect(row.rows[0]?.email).toBe('alice@example.com');
    expect(row.rows[0]?.password_hash.startsWith('scrypt$16384$8$1$')).toBe(true);
    expect(row.rows[0]?.password_hash).not.toContain('correct-horse-battery');
  });

  it('rejects a duplicate email regardless of case with 409 email_taken', async () => {
    await registerUser(harness, { email: 'dupe@example.com' });
    const res = await request(harness.app)
      .post('/api/auth/register')
      .send({ email: 'DUPE@example.com', password: 'another-password-1', displayName: 'Dupe' })
      .expect(409);
    expect(res.body).toEqual({
      error: { code: 'email_taken', message: expect.any(String) },
    });
  });

  it('validates input and returns structured details', async () => {
    const cases = [
      { email: 'not-an-email', password: 'long-enough-password', displayName: 'A' },
      { email: 'a@example.com', password: 'short', displayName: 'A' },
      { email: 'a@example.com', password: 'long-enough-password', displayName: '   ' },
      { email: 'a@example.com', password: 'long-enough-password' },
      {},
    ];
    for (const body of cases) {
      const res = await request(harness.app).post('/api/auth/register').send(body).expect(400);
      expect(res.body.error.code).toBe('validation_error');
      expect(Array.isArray(res.body.error.details)).toBe(true);
      expect(res.body.error.details.length).toBeGreaterThan(0);
    }
    const count = await harness.pool.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM users');
    expect(count.rows[0]?.count).toBe(0);
  });

  it('enforces the 128-character password maximum', async () => {
    const res = await request(harness.app)
      .post('/api/auth/register')
      .send({ email: 'long@example.com', password: 'x'.repeat(129), displayName: 'Long' })
      .expect(400);
    expect(res.body.error.code).toBe('validation_error');
  });
});

describe('POST /api/auth/login', () => {
  let user: TestUser;

  beforeEach(async () => {
    user = await registerUser(harness, { email: 'bob@example.com', password: 'bobs-password-123' });
  });

  it('returns a fresh token for valid credentials (email is case-insensitive)', async () => {
    const res = await request(harness.app)
      .post('/api/auth/login')
      .send({ email: 'BOB@Example.com', password: 'bobs-password-123' })
      .expect(200);
    expect(res.body.user.id).toBe(user.id);
    expect(res.body.token.split('.')).toHaveLength(3);
    expect(res.body.token).not.toBe(user.token);
    expect(Date.parse(res.body.expiresAt)).toBeGreaterThan(Date.now());
  });

  it('returns the same generic 401 for wrong password and unknown email', async () => {
    const wrongPassword = await request(harness.app)
      .post('/api/auth/login')
      .send({ email: 'bob@example.com', password: 'wrong-password-123' })
      .expect(401);
    const unknownEmail = await request(harness.app)
      .post('/api/auth/login')
      .send({ email: 'nobody@example.com', password: 'bobs-password-123' })
      .expect(401);

    expect(wrongPassword.body).toEqual({
      error: { code: 'invalid_credentials', message: expect.any(String) },
    });
    expect(unknownEmail.body).toEqual(wrongPassword.body);
  });

  it('validates missing fields', async () => {
    await request(harness.app).post('/api/auth/login').send({ email: 'bob@example.com' }).expect(400);
    await request(harness.app).post('/api/auth/login').send({ email: 'nope', password: 'x' }).expect(400);
  });
});

describe('GET /api/auth/me', () => {
  it('returns the authenticated user for a valid bearer token', async () => {
    const user = await registerUser(harness, { email: 'carol@example.com', displayName: 'Carol' });
    const res = await request(harness.app).get('/api/auth/me').set(auth(user.token)).expect(200);
    expect(res.body).toEqual({
      user: {
        id: user.id,
        email: 'carol@example.com',
        displayName: 'Carol',
        createdAt: expect.any(String),
      },
    });
  });

  it('rejects missing, malformed, and wrong-scheme authorization headers with 401', async () => {
    await request(harness.app).get('/api/auth/me').expect(401);
    await request(harness.app).get('/api/auth/me').set('Authorization', 'Basic abc').expect(401);
    await request(harness.app).get('/api/auth/me').set('Authorization', 'Bearer').expect(401);
    await request(harness.app).get('/api/auth/me').set('Authorization', 'Bearer not.a.jwt').expect(401);
  });

  it('rejects tokens signed with a different secret', async () => {
    const user = await registerUser(harness);
    const forged = await new SignJWT({ email: user.email })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(user.id)
      .setIssuer(harness.config.jwtIssuer)
      .setAudience(harness.config.jwtAudience)
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode('attacker-secret-0123456789abcdefghij'));
    const res = await request(harness.app).get('/api/auth/me').set(auth(forged)).expect(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('rejects expired tokens', async () => {
    const user = await registerUser(harness);
    const expired = await new SignJWT({ email: user.email })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(user.id)
      .setIssuer(harness.config.jwtIssuer)
      .setAudience(harness.config.jwtAudience)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 30)
      .sign(new TextEncoder().encode(harness.config.jwtSecret));
    await request(harness.app).get('/api/auth/me').set(auth(expired)).expect(401);
  });

  it('returns 401 when the token is valid but the account was deleted', async () => {
    const user = await registerUser(harness);
    await harness.pool.query('DELETE FROM users WHERE id = $1', [user.id]);
    const res = await request(harness.app).get('/api/auth/me').set(auth(user.token)).expect(401);
    expect(res.body.error.code).toBe('unauthorized');
  });
});

describe('CORS', () => {
  it('defaults to the local web origins', () => {
    // Guarded here so the CORS assertion below cannot be skewed by a
    // developer's ambient CORS_ORIGIN environment variable.
    expect(harness.config.corsOrigins).toContain('http://localhost:5173');
    expect(harness.config.corsOrigins).toContain('http://localhost:8080');
  });

  it('allows configured origins and does not echo unknown ones', async () => {
    const allowedOrigin = 'http://localhost:5173';
    const allowed = await request(harness.app).get('/healthz').set('Origin', allowedOrigin);
    expect(allowed.headers['access-control-allow-origin']).toBe(allowedOrigin);

    const deniedOrigin = 'https://evil.example.com';
    expect(harness.config.corsOrigins).not.toContain(deniedOrigin);
    const denied = await request(harness.app).get('/healthz').set('Origin', deniedOrigin);
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });
});
