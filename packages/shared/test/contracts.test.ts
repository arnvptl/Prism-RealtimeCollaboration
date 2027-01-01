import { describe, expect, it } from 'vitest';
import {
  canManage,
  canRead,
  canRestore,
  canWrite,
  grantPermissionSchema,
  loginSchema,
  registerSchema,
  restoreSnapshotSchema,
  snapshotVersionSchema,
} from '../src/index';

describe('role capability matrix', () => {
  it('grants owner every capability', () => {
    expect(canRead('owner')).toBe(true);
    expect(canWrite('owner')).toBe(true);
    expect(canManage('owner')).toBe(true);
    expect(canRestore('owner')).toBe(true);
  });

  it('lets editors write and restore but never manage sharing', () => {
    expect(canRead('editor')).toBe(true);
    expect(canWrite('editor')).toBe(true);
    expect(canRestore('editor')).toBe(true);
    expect(canManage('editor')).toBe(false);
  });

  it('limits viewers to read-only inspection', () => {
    expect(canRead('viewer')).toBe(true);
    expect(canWrite('viewer')).toBe(false);
    expect(canRestore('viewer')).toBe(false);
    expect(canManage('viewer')).toBe(false);
  });

  it('denies every capability when there is no membership', () => {
    for (const role of [null, undefined]) {
      expect(canRead(role)).toBe(false);
      expect(canWrite(role)).toBe(false);
      expect(canRestore(role)).toBe(false);
      expect(canManage(role)).toBe(false);
    }
  });
});

describe('auth schemas', () => {
  it('normalizes email casing and surrounding whitespace on register and login', () => {
    const registered = registerSchema.parse({
      email: '  Alice@Example.COM ',
      password: 'correct horse battery',
      displayName: '  Alice  ',
    });
    expect(registered.email).toBe('alice@example.com');
    expect(registered.displayName).toBe('Alice');

    const login = loginSchema.parse({ email: 'ALICE@example.com', password: 'x' });
    expect(login.email).toBe('alice@example.com');
  });

  it('rejects malformed emails, short passwords, and blank display names', () => {
    expect(() =>
      registerSchema.parse({ email: 'not-an-email', password: 'longenough', displayName: 'A' }),
    ).toThrow();
    expect(() =>
      registerSchema.parse({ email: 'a@b.co', password: 'short', displayName: 'A' }),
    ).toThrow();
    expect(() =>
      registerSchema.parse({ email: 'a@b.co', password: 'longenough', displayName: '   ' }),
    ).toThrow();
  });
});

describe('document schemas', () => {
  it('only allows editor/viewer grants through the sharing API (no owner escalation)', () => {
    expect(grantPermissionSchema.parse({ email: 'b@example.com', role: 'editor' }).role).toBe(
      'editor',
    );
    expect(grantPermissionSchema.safeParse({ email: 'b@example.com', role: 'owner' }).success).toBe(
      false,
    );
    expect(grantPermissionSchema.safeParse({ email: 'b@example.com', role: 'admin' }).success).toBe(
      false,
    );
  });

  it('coerces positive integer snapshot versions and rejects invalid ones', () => {
    expect(restoreSnapshotSchema.parse({ version: 3 })).toEqual({ version: 3 });
    expect(snapshotVersionSchema.parse('12')).toBe(12);
    for (const bad of ['0', '-1', '1.5', 'abc']) {
      expect(snapshotVersionSchema.safeParse(bad).success).toBe(false);
    }
    expect(restoreSnapshotSchema.safeParse({ version: 0 }).success).toBe(false);
    expect(restoreSnapshotSchema.safeParse({ version: 1.2 }).success).toBe(false);
  });
});
