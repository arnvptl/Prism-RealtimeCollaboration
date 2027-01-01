import type { Role } from '@collab/shared';

declare global {
  namespace Express {
    interface Request {
      /** Set by requireAuth after successful JWT verification. */
      auth?: { userId: string; email: string };
      /** Set by the snapshot reader after resolving document membership. */
      documentRole?: Role;
    }
  }
}

export {};
