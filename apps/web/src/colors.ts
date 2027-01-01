/** Stable, readable cursor palette for collaboration carets. */
export const CURSOR_COLORS = [
  '#c2410c',
  '#0f766e',
  '#1d4ed8',
  '#a21caf',
  '#b91c1c',
  '#4d7c0f',
  '#0369a1',
  '#7c3aed',
  '#be123c',
  '#0e7490',
] as const;

function hashString(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Picks a deterministic color for a user so every peer renders the same caret. */
export function colorForUser(userId: string): string {
  const index = hashString(userId) % CURSOR_COLORS.length;
  return CURSOR_COLORS[index] ?? CURSOR_COLORS[0];
}
