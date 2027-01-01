import { describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import {
  createTokenService,
  TokenVerificationError,
  type TokenServiceConfig,
} from '../../src/security/jwt';

const SECRET = 'unit-test-secret-0123456789abcdef-EXACT';
const baseConfig: TokenServiceConfig = {
  secret: SECRET,
  issuer: 'collab-editor',
  audience: 'collab-api',
  ttlSeconds: 3600,
};

function rawSigner(config: TokenServiceConfig = baseConfig) {
  const key = new TextEncoder().encode(config.secret);
  return {
    async sign(
      claims: { sub?: string; email?: string },
      options?: { alg?: string; exp?: number },
    ) {
      const jwt = new SignJWT({ email: claims.email })
        .setProtectedHeader({ alg: options?.alg ?? 'HS256', typ: 'JWT' })
        .setSubject(claims.sub ?? 'user-1')
        .setIssuer(config.issuer)
        .setAudience(config.audience)
        .setIssuedAt();
      if (options?.exp !== undefined) jwt.setExpirationTime(options.exp);
      else jwt.setExpirationTime('1h');
      return jwt.sign(key);
    },
  };
}

async function expectReason(promise: Promise<unknown>, reason: 'expired' | 'invalid') {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(TokenVerificationError);
  expect((error as TokenVerificationError).reason).toBe(reason);
}

describe('TokenService', () => {
  it('signs and verifies a token with sub, email, issuer and audience', async () => {
    const service = createTokenService(baseConfig);
    const before = Date.now();
    const { token, expiresAt } = await service.sign({ id: 'user-123', email: 'a@example.com' });

    expect(token.split('.')).toHaveLength(3);
    const expiresMs = Date.parse(expiresAt);
    expect(expiresMs).toBeGreaterThanOrEqual(before + 3600 * 1000 - 2000);
    expect(expiresMs).toBeLessThanOrEqual(Date.now() + 3600 * 1000 + 2000);

    const verified = await service.verify(token);
    expect(verified.userId).toBe('user-123');
    expect(verified.email).toBe('a@example.com');
  });

  it('rejects a secret shorter than 32 characters at construction time', () => {
    expect(() => createTokenService({ ...baseConfig, secret: 'too-short' })).toThrow();
    expect(() => createTokenService({ ...baseConfig, ttlSeconds: 0 })).toThrow();
    expect(() => createTokenService({ ...baseConfig, ttlSeconds: 1.5 })).toThrow();
  });

  it('rejects tokens signed with a different secret', async () => {
    const service = createTokenService(baseConfig);
    const other = createTokenService({ ...baseConfig, secret: 'another-secret-0123456789abcdefghij' });
    const { token } = await other.sign({ id: 'user-1', email: 'a@example.com' });
    await expectReason(service.verify(token), 'invalid');
  });

  it('rejects tokens with the wrong issuer or audience', async () => {
    const signer = rawSigner();
    const service = createTokenService(baseConfig);

    // Control: a token with the right claims verifies fine.
    await expect(
      service.verify(await signer.sign({ sub: 'u', email: 'a@example.com' })),
    ).resolves.toMatchObject({ userId: 'u', email: 'a@example.com' });

    const wrongIssuer = createTokenService({ ...baseConfig, issuer: 'someone-else' });
    await expectReason(service.verify(await wrongIssuer.sign({ id: 'u', email: 'a@example.com' })), 'invalid');

    const wrongAudience = createTokenService({ ...baseConfig, audience: 'other-api' });
    await expectReason(service.verify(await wrongAudience.sign({ id: 'u', email: 'a@example.com' })), 'invalid');
  });

  it('rejects expired tokens with reason "expired"', async () => {
    const service = createTokenService(baseConfig);
    const signer = rawSigner();
    const expired = await signer.sign(
      { sub: 'user-1', email: 'a@example.com' },
      { exp: Math.floor(Date.now() / 1000) - 60 },
    );
    await expectReason(service.verify(expired), 'expired');
  });

  it('pins the algorithm to HS256 (rejects HS384/HS512 tokens signed with the same secret)', async () => {
    const service = createTokenService(baseConfig);
    const signer = rawSigner();
    for (const alg of ['HS384', 'HS512']) {
      const token = await signer.sign({ sub: 'user-1', email: 'a@example.com' }, { alg });
      await expectReason(service.verify(token), 'invalid');
    }
  });

  it('rejects alg=none tokens and garbage strings', async () => {
    const service = createTokenService(baseConfig);
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: 'attacker',
        email: 'evil@example.com',
        iss: baseConfig.issuer,
        aud: baseConfig.audience,
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ).toString('base64url');
    await expectReason(service.verify(`${header}.${payload}.`), 'invalid');
    await expectReason(service.verify('not-a-jwt'), 'invalid');
    await expectReason(service.verify(''), 'invalid');
    await expectReason(service.verify('a.b.c'), 'invalid');
  });

  it('rejects tokens that are missing the subject or email claim', async () => {
    const service = createTokenService(baseConfig);
    const key = new TextEncoder().encode(SECRET);
    const noEmail = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('user-1')
      .setIssuer(baseConfig.issuer)
      .setAudience(baseConfig.audience)
      .setExpirationTime('1h')
      .sign(key);
    await expectReason(service.verify(noEmail), 'invalid');

    const emptySub = await new SignJWT({ email: 'a@example.com' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('')
      .setIssuer(baseConfig.issuer)
      .setAudience(baseConfig.audience)
      .setExpirationTime('1h')
      .sign(key);
    await expectReason(service.verify(emptySub), 'invalid');
  });

  it('rejects tampered payloads', async () => {
    const service = createTokenService(baseConfig);
    const { token } = await service.sign({ id: 'user-1', email: 'a@example.com' });
    const [header, payload, signature] = token.split('.') as [string, string, string];
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    decoded.sub = 'user-admin';
    const tamperedPayload = Buffer.from(JSON.stringify(decoded)).toString('base64url');
    await expectReason(service.verify(`${header}.${tamperedPayload}.${signature}`), 'invalid');
  });
});
