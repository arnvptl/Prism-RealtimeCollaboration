export const ROLES = ['owner', 'editor', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

/** Roles grantable through the sharing API (ownership itself is not transferable). */
export const GRANTABLE_ROLES = ['editor', 'viewer'] as const;
export type GrantableRole = (typeof GRANTABLE_ROLES)[number];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** Any member of a document can read it and inspect its snapshot history. */
export function canRead(role: Role | null | undefined): boolean {
  return role === 'owner' || role === 'editor' || role === 'viewer';
}

/** Owners and editors may modify content and rename the document. */
export function canWrite(role: Role | null | undefined): boolean {
  return role === 'owner' || role === 'editor';
}

/** Only the owner manages sharing and deletion. */
export function canManage(role: Role | null | undefined): boolean {
  return role === 'owner';
}

/** Owners and editors may restore historical snapshots; viewers may only inspect them. */
export function canRestore(role: Role | null | undefined): boolean {
  return canWrite(role);
}
