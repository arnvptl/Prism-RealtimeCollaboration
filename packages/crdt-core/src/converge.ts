import { createHash } from 'node:crypto';
import * as Y from 'yjs';

export const DEFAULT_TEXT_KEY = 'content';

/**
 * Snapshot of everything that must be identical for two replicas to be
 * considered converged: the canonical full state bytes, the state vector and
 * the visible text.
 */
export interface PeerState {
  /** Canonical Yjs state: `Y.encodeStateAsUpdate(doc)`. */
  state: Uint8Array;
  /** `Y.encodeStateVector(doc)`. */
  stateVector: Uint8Array;
  stateDigest: string;
  stateVectorDigest: string;
  text: string;
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Canonical full-state encoding. Deterministic for a given logical state. */
export function canonicalState(doc: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdate(doc);
}

export function readText(doc: Y.Doc, textKey: string = DEFAULT_TEXT_KEY): string {
  return doc.getText(textKey).toString();
}

export function capturePeerState(doc: Y.Doc, textKey: string = DEFAULT_TEXT_KEY): PeerState {
  const state = canonicalState(doc);
  const stateVector = Y.encodeStateVector(doc);
  return {
    state,
    stateVector,
    stateDigest: sha256Hex(state),
    stateVectorDigest: sha256Hex(stateVector),
    text: readText(doc, textKey),
  };
}

/** Byte-for-byte comparison of canonical state and state vector. */
export function statesEqual(a: PeerState, b: PeerState): boolean {
  return bytesEqual(a.state, b.state) && bytesEqual(a.stateVector, b.stateVector);
}

/** Build an independent replica from full-state bytes. */
export function replicaFromState(state: Uint8Array, textKey: string = DEFAULT_TEXT_KEY): PeerState {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const snapshot = capturePeerState(doc, textKey);
  doc.destroy();
  return snapshot;
}
