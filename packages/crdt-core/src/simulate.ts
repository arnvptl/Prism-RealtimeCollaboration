import * as Y from 'yjs';
import {
  capturePeerState,
  DEFAULT_TEXT_KEY,
  sha256Hex,
  statesEqual,
  type PeerState,
} from './converge';
import { createSeededRng, randomInt, shuffle, type Rng } from './random';

/**
 * Seeds embedded in updates:
 * - client 1        : shared initial document state (inserted then partially deleted)
 * - clients 1000+id : simulated peers
 * - client 4242     : sequential corpus generator
 */
const INITIAL_CLIENT_ID = 1;
const PEER_CLIENT_ID_BASE = 1000;
const CORPUS_CLIENT_ID = 4242;

const INITIAL_TEXT =
  'Collaborative documents converge when every replica applies every update. ' +
  'This seed paragraph already contains a few deliberate deletions.';

const WORDS = [
  'alpha',
  'bravo',
  'charlie',
  'delta',
  'echo',
  'foxtrot',
  'golf',
  'hotel',
  'india',
  'juliet',
  'kilo',
  'lima',
  'mike',
  'november',
  'oscar',
  'papa',
  'quebec',
  'romeo',
  'sierra',
  'tango',
  'uniform',
  'victor',
  'whiskey',
  'xray',
  'yankee',
  'zulu',
];

function generateInsertText(rng: Rng): string {
  const parts: string[] = [];
  const count = randomInt(rng, 1, 4);
  for (let i = 0; i < count; i++) {
    parts.push(WORDS[randomInt(rng, 0, WORDS.length)] as string);
  }
  const punctuation = rng() < 0.2 ? '.\n' : ' ';
  return `${parts.join(' ')}${punctuation}`;
}

function createDeterministicDoc(clientId: number): Y.Doc {
  const doc = new Y.Doc();
  // Must be assigned before the first local operation. Yjs advertises the
  // client id in the state vector, so fixed ids keep canonical bytes stable.
  doc.clientID = clientId;
  return doc;
}

function buildInitialState(textKey: string, initialText: string): Uint8Array {
  const doc = createDeterministicDoc(INITIAL_CLIENT_ID);
  doc.transact(() => {
    const text = doc.getText(textKey);
    text.insert(0, initialText);
    // Produce tombstones immediately so convergence tests exercise deletions.
    if (text.length > 40) {
      text.delete(0, 9);
      text.delete(Math.floor(text.length / 2), 4);
    }
  });
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return state;
}

/** Apply one random local edit and return the incremental update it produced. */
export function applyRandomEdit(
  rng: Rng,
  doc: Y.Doc,
  textKey: string = DEFAULT_TEXT_KEY,
  origin: unknown = 'local-edit',
): Uint8Array {
  const text = doc.getText(textKey);
  let captured: Uint8Array | null = null;
  const onUpdate = (update: Uint8Array): void => {
    captured = update;
  };
  doc.on('update', onUpdate);
  try {
    doc.transact(() => {
      const length = text.length;
      const shouldDelete = length > 0 && rng() < 0.28;
      if (shouldDelete) {
        const start = randomInt(rng, 0, length);
        const maxCount = Math.min(length - start, 8);
        const count = randomInt(rng, 1, maxCount + 1);
        text.delete(start, count);
      } else {
        const roll = rng();
        const position =
          roll < 0.3 ? 0 : roll < 0.55 ? length : randomInt(rng, 0, length + 1);
        text.insert(position, generateInsertText(rng));
      }
    }, origin);
  } finally {
    doc.off('update', onUpdate);
  }
  if (captured === null) {
    throw new Error('Expected the edit transaction to emit a Yjs update');
  }
  return captured;
}

export interface SimulationOptions {
  seed: number;
  /** Number of simulated peers. Default 3. */
  peerCount?: number;
  /** Number of local edits attempted across all peers. Default 120. */
  steps?: number;
  /** Probability in [0, 1] that a queued message is enqueued a second time. */
  duplicateRate?: number;
  /** When true (default), pending messages are delivered in random order. */
  shuffleDelivery?: boolean;
  /**
   * Partition groups of peer indices. Peers only exchange updates with peers
   * in the same group until the partition heals. Default: all peers together.
   */
  groups?: number[][];
  /**
   * Step at which partitions heal and anti-entropy runs. When omitted and
   * multiple groups are given, healing happens after the final edit step.
   */
  healAtStep?: number;
  textKey?: string;
  initialText?: string;
}

export interface SimulatedPeer extends PeerState {
  id: number;
}

export interface SimulationResult {
  seed: number;
  peers: SimulatedPeer[];
  converged: boolean;
  generatedEdits: number;
  generatedUpdates: number;
  deliveredMessages: number;
  duplicateDeliveries: number;
  antiEntropyMessages: number;
  /** Agreed document text (taken from peer 0 when converged). */
  text: string;
  stateDigest: string;
}

interface PendingMessage {
  to: number;
  update: Uint8Array;
  duplicate: boolean;
  order: number;
}

function range(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i);
}

function normalizeGroups(groups: number[][], peerCount: number): number[][] {
  const seen = new Set<number>();
  const normalized = groups.map((group) => {
    if (group.length === 0) throw new RangeError('Partition groups must not be empty');
    for (const peer of group) {
      if (!Number.isInteger(peer) || peer < 0 || peer >= peerCount) {
        throw new RangeError(`Partition group references unknown peer ${peer}`);
      }
      if (seen.has(peer)) throw new RangeError(`Peer ${peer} appears in more than one group`);
      seen.add(peer);
    }
    return [...group];
  });
  for (let peer = 0; peer < peerCount; peer++) {
    if (!seen.has(peer)) throw new RangeError(`Peer ${peer} is missing from the partition`);
  }
  return normalized;
}

/**
 * Event-driven CRDT network simulator.
 *
 * Peers exchange incremental Yjs updates captured from real transactions.
 * Delivery can be delayed, reordered and duplicated; peers can be separated
 * into partition groups; healing runs state-vector anti-entropy (the same
 * diff exchange a reconnect performs) before remaining messages are flushed.
 */
export function simulateNetwork(options: SimulationOptions): SimulationResult {
  const seed = options.seed;
  const rng = createSeededRng(seed);
  const peerCount = options.peerCount ?? 3;
  const steps = options.steps ?? 120;
  const duplicateRate = options.duplicateRate ?? 0;
  const shuffleDelivery = options.shuffleDelivery ?? true;
  const textKey = options.textKey ?? DEFAULT_TEXT_KEY;
  const initialText = options.initialText ?? INITIAL_TEXT;

  if (!Number.isInteger(peerCount) || peerCount < 1) {
    throw new RangeError('peerCount must be an integer >= 1');
  }
  if (!Number.isInteger(steps) || steps < 0) {
    throw new RangeError('steps must be an integer >= 0');
  }
  if (duplicateRate < 0 || duplicateRate > 1) {
    throw new RangeError('duplicateRate must be within [0, 1]');
  }

  const groups = normalizeGroups(options.groups ?? [range(peerCount)], peerCount);
  const requestedHeal = options.healAtStep ?? null;
  if (requestedHeal !== null && (!Number.isInteger(requestedHeal) || requestedHeal < 0)) {
    throw new RangeError('healAtStep must be a non-negative integer');
  }

  // Connectivity as configured before any healing.
  const connected: boolean[][] = Array.from({ length: peerCount }, () => Array<boolean>(peerCount).fill(false));
  for (const group of groups) {
    for (const a of group) {
      for (const b of group) {
        connected[a]![b] = true;
      }
    }
  }
  const partitionedPairs: Array<[number, number]> = [];
  for (let a = 0; a < peerCount; a++) {
    for (let b = a + 1; b < peerCount; b++) {
      if (!connected[a]![b]) partitionedPairs.push([a, b]);
    }
  }

  const initialState = buildInitialState(textKey, initialText);
  const docs: Y.Doc[] = [];
  for (let id = 0; id < peerCount; id++) {
    const doc = createDeterministicDoc(PEER_CLIENT_ID_BASE + id);
    Y.applyUpdate(doc, initialState, 'seed');
    docs.push(doc);
  }

  const pending: PendingMessage[] = [];
  let order = 0;
  let generatedEdits = 0;
  let generatedUpdates = 0;
  let deliveredMessages = 0;
  let duplicateDeliveries = 0;
  let antiEntropyMessages = 0;

  const enqueue = (to: number, update: Uint8Array, duplicate = false): void => {
    pending.push({ to, update, duplicate, order: order++ });
  };

  const broadcast = (from: number, update: Uint8Array): void => {
    for (let to = 0; to < peerCount; to++) {
      if (to === from || !connected[from]![to]) continue;
      enqueue(to, update, false);
      if (duplicateRate > 0 && rng() < duplicateRate) {
        enqueue(to, update, true);
      }
    }
  };

  const runAntiEntropy = (pairs: Array<[number, number]>): void => {
    for (const [a, b] of pairs) {
      const docA = docs[a] as Y.Doc;
      const docB = docs[b] as Y.Doc;
      // State-vector diff exchange: only structs the other side is missing.
      const fromAToB = Y.encodeStateAsUpdate(docA, Y.encodeStateVector(docB));
      const fromBToA = Y.encodeStateAsUpdate(docB, Y.encodeStateVector(docA));
      enqueue(b, fromAToB, false);
      enqueue(a, fromBToA, false);
      if (duplicateRate > 0) {
        if (rng() < duplicateRate) enqueue(b, fromAToB, true);
        if (rng() < duplicateRate) enqueue(a, fromBToA, true);
      }
      antiEntropyMessages += 2;
    }
  };

  const deliver = (message: PendingMessage): void => {
    Y.applyUpdate(docs[message.to] as Y.Doc, message.update, 'network');
    deliveredMessages++;
    if (message.duplicate) duplicateDeliveries++;
  };

  const deliverSome = (count: number): void => {
    for (let i = 0; i < count && pending.length > 0; i++) {
      const index = shuffleDelivery ? randomInt(rng, 0, pending.length) : 0;
      const [message] = pending.splice(index, 1);
      deliver(message as PendingMessage);
    }
  };

  const flushAll = (): void => {
    if (shuffleDelivery) {
      const shuffled = shuffle(rng, pending);
      pending.length = 0;
      for (const message of shuffled) deliver(message);
    } else {
      while (pending.length > 0) deliver(pending.shift() as PendingMessage);
    }
  };

  let healed = partitionedPairs.length === 0;
  const heal = (): void => {
    if (healed) return;
    healed = true;
    for (let a = 0; a < peerCount; a++) {
      for (let b = 0; b < peerCount; b++) connected[a]![b] = true;
    }
    runAntiEntropy(partitionedPairs);
  };

  for (let step = 0; step < steps; step++) {
    if (requestedHeal !== null && step === requestedHeal) {
      heal();
    }
    // Pop a random number of pending deliveries before the next local edit.
    const maxBatch = Math.min(pending.length, 6);
    deliverSome(randomInt(rng, 0, maxBatch + 1));

    const speaker = randomInt(rng, 0, peerCount);
    const update = applyRandomEdit(rng, docs[speaker] as Y.Doc, textKey, 'local-edit');
    generatedEdits++;
    generatedUpdates++;
    broadcast(speaker, update);
  }

  // Intra-partition messages are delivered first; then reconnecting peers
  // exchange state-vector diffs (anti-entropy) and all remaining messages flush.
  flushAll();
  if (!healed) heal();
  flushAll();

  const peers: SimulatedPeer[] = docs.map((doc, id) => ({
    id,
    ...capturePeerState(doc, textKey),
  }));
  const first = peers[0] as SimulatedPeer;
  const converged = peers.every((peer) => statesEqual(first, peer) && peer.text === first.text);

  for (const doc of docs) doc.destroy();

  return {
    seed,
    peers,
    converged,
    generatedEdits,
    generatedUpdates,
    deliveredMessages,
    duplicateDeliveries,
    antiEntropyMessages,
    text: first.text,
    stateDigest: first.stateDigest,
  };
}

export interface CorpusOptions {
  seed: number;
  /** Number of sequential incremental updates to generate. */
  edits: number;
  textKey?: string;
  initialText?: string;
}

export interface SequentialCorpus {
  seed: number;
  updates: Uint8Array[];
  finalText: string;
  finalState: Uint8Array;
  finalStateDigest: string;
  finalStateVectorDigest: string;
}

/**
 * Generate a causally ordered stream of incremental updates from one author.
 * Applying the stream in any order, with any number of duplicates, must yield
 * the same canonical bytes as the author's document.
 */
export function generateSequentialCorpus(options: CorpusOptions): SequentialCorpus {
  const { seed, edits } = options;
  const textKey = options.textKey ?? DEFAULT_TEXT_KEY;
  const rng = createSeededRng(seed);
  const doc = createDeterministicDoc(CORPUS_CLIENT_ID);
  Y.applyUpdate(doc, buildInitialState(textKey, options.initialText ?? INITIAL_TEXT), 'seed');
  const updates: Uint8Array[] = [];
  for (let i = 0; i < edits; i++) {
    updates.push(applyRandomEdit(rng, doc, textKey, 'local-edit'));
  }
  const final = capturePeerState(doc, textKey);
  doc.destroy();
  return {
    seed,
    updates,
    finalText: final.text,
    finalState: final.state,
    finalStateDigest: sha256Hex(final.state),
    finalStateVectorDigest: sha256Hex(final.stateVector),
  };
}

/** Replay updates in the given order (with optional duplicates) onto a fresh replica. */
export function replayUpdates(
  updates: readonly Uint8Array[],
  textKey: string = DEFAULT_TEXT_KEY,
): PeerState {
  const doc = new Y.Doc();
  for (const update of updates) {
    Y.applyUpdate(doc, update, 'replay');
  }
  const state = capturePeerState(doc, textKey);
  doc.destroy();
  return state;
}
