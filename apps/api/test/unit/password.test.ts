import { describe, expect, it } from 'vitest';
import {
  getDummyPasswordHash,
  hashPassword,
  verifyPassword,
} from '../../src/security/password';

describe('password hashing', () => {
  it('produces a self-describing scrypt hash with a random salt', async () => {
    const first = await hashPassword('correct horse battery staple');
    const second = await hashPassword('correct horse battery staple');

    const parts = first.split('$');
    expect(parts).toHaveLength(6);
    expect(parts[0]).toBe('scrypt');
    expect(parts[1]).toBe('16384');
    expect(parts[2]).toBe('8');
    expect(parts[3]).toBe('1');
    expect(first).not.toContain('correct horse battery staple');
    // Fresh salt per call -> different stored strings for the same password.
    expect(first).not.toBe(second);
    expect(await verifyPassword('correct horse battery staple', second)).toBe(true);
  });

  it('accepts the right password and rejects wrong ones', async () => {
    const stored = await hashPassword('s3cret-password');
    expect(await verifyPassword('s3cret-password', stored)).toBe(true);
    expect(await verifyPassword('s3cret-password ', stored)).toBe(false);
    expect(await verifyPassword('S3cret-password', stored)).toBe(false);
    expect(await verifyPassword('', stored)).toBe(false);
  });

  it('supports unicode and long passwords', async () => {
    const password = `${'pässwörd-🔐-'.repeat(8)}`;
    const stored = await hashPassword(password);
    expect(await verifyPassword(password, stored)).toBe(true);
    expect(await verifyPassword(password.slice(0, -1), stored)).toBe(false);
  });

  it('returns false for malformed or unsafe stored hashes instead of throwing', async () => {
    const malformed = [
      '',
      'plain-text',
      'bcrypt$16384$8$1$c2FsdA==$aGFzaA==',
      'scrypt$notanumber$8$1$c2FsdA==$aGFzaA==',
      'scrypt$16384$8$1$c2FsdA==',
      'scrypt$16384$8$1$c2FsdA==$aGFzaA==$extra',
      // N too small / not a power of two / above bounds
      'scrypt$512$8$1$c2FsdA==$aGFzaA==',
      'scrypt$16385$8$1$c2FsdA==$aGFzaA==',
      // absurd cost parameters must be rejected before scrypt runs
      'scrypt$1048576$32$16$c2FsdA==$aGFzaA==',
      // salt/hash too short
      'scrypt$16384$8$1$YQ==$aGFzaA==',
      'scrypt$16384$8$1$c2FsdA==$YQ==',
    ];
    for (const stored of malformed) {
      expect(await verifyPassword('anything', stored)).toBe(false);
    }
  });

  it('provides a reusable dummy hash for timing equalization', async () => {
    const dummy = await getDummyPasswordHash();
    expect(await getDummyPasswordHash()).toBe(dummy);
    expect(await verifyPassword('dummy-password-for-timing-equalization', dummy)).toBe(true);
    expect(await verifyPassword('something-else', dummy)).toBe(false);
  });
});
