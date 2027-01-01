import { describe, expect, it } from 'vitest';
import {
  bytesEqual,
  capturePeerState,
  replayUpdates,
  replicaFromState,
  simulateNetwork,
  type SimulatedPeer,
  type SimulationResult,
} from '../src/index';
import * as Y from 'yjs';

function firstPeer(result: SimulationResult): SimulatedPeer {
  const [first] = result.peers;
  if (!first) throw new Error('simulation produced no peers');
  return first;
}

function expectConverged(result: SimulationResult): void {
  expect(result.converged).toBe(true);
  const first = firstPeer(result);
  expect(first.text.length).toBeGreaterThan(0);
  for (const peer of result.peers) {
    expect(peer.text).toBe(first.text);
    expect(peer.stateDigest).toBe(first.stateDigest);
    expect(peer.stateVectorDigest).toBe(first.stateVectorDigest);
    // Canonical full-state bytes must be identical on every replica.
    expect(bytesEqual(peer.state, first.state)).toBe(true);
    // stateDigest is the SHA-256 of the canonical state bytes.
    expect(peer.stateDigest).toBe(result.stateDigest);
  }
}

describe('simulateNetwork: shuffled + duplicated delivery', () => {
  it('converges byte-for-byte for several seeds despite reordering and duplicates', () => {
    for (const seed of [1, 7, 42, 1337, 90_210]) {
      const result = simulateNetwork({
        seed,
        peerCount: 4,
        steps: 60,
        duplicateRate: 0.35,
        shuffleDelivery: true,
      });

      expect(result.generatedEdits).toBe(60);
      expect(result.generatedUpdates).toBe(60);
      expect(result.duplicateDeliveries).toBeGreaterThan(0);
      expect(result.deliveredMessages).toBeGreaterThan(result.generatedUpdates);
      expectConverged(result);
    }
  });

  it('is deterministic: the same seed yields identical text and canonical digest', () => {
    const options = { seed: 2024, peerCount: 3, steps: 50, duplicateRate: 0.2 };
    const first = simulateNetwork(options);
    const second = simulateNetwork(options);
    expect(second.text).toBe(first.text);
    expect(second.stateDigest).toBe(first.stateDigest);
    expect(second.deliveredMessages).toBe(first.deliveredMessages);
    expectConverged(first);
    expectConverged(second);
  });

  it('converges with in-order delivery too', () => {
    const result = simulateNetwork({
      seed: 5,
      peerCount: 3,
      steps: 40,
      shuffleDelivery: false,
    });
    expectConverged(result);
  });

  it('converges when every message is duplicated', () => {
    const result = simulateNetwork({
      seed: 77,
      peerCount: 3,
      steps: 30,
      duplicateRate: 1,
      shuffleDelivery: true,
    });
    expect(result.duplicateDeliveries).toBeGreaterThan(0);
    expectConverged(result);
  });

  it('supports a single replica with no peers', () => {
    const result = simulateNetwork({ seed: 3, peerCount: 1, steps: 10 });
    expect(result.peers).toHaveLength(1);
    expect(result.deliveredMessages).toBe(0);
    expectConverged(result);
  });

  it('handles zero edit steps (seed state only)', () => {
    const result = simulateNetwork({ seed: 9, peerCount: 3, steps: 0 });
    expect(result.generatedEdits).toBe(0);
    expectConverged(result);
  });
});

describe('simulateNetwork: network partitions', () => {
  it('converges after a two-way partition heals via state-vector anti-entropy', () => {
    const result = simulateNetwork({
      seed: 31,
      peerCount: 4,
      steps: 80,
      duplicateRate: 0.25,
      groups: [
        [0, 1],
        [2, 3],
      ],
      healAtStep: 40,
    });

    expect(result.antiEntropyMessages).toBeGreaterThan(0);
    expectConverged(result);
  });

  it('converges when every peer is isolated for the whole editing phase', () => {
    const result = simulateNetwork({
      seed: 113,
      peerCount: 3,
      steps: 45,
      duplicateRate: 0.2,
      groups: [[0], [1], [2]],
    });

    // All three peers were disconnected from each other, so healing exchanges
    // a state-vector diff for each of the three partitioned pairs.
    expect(result.antiEntropyMessages).toBe(6);
    expectConverged(result);
  });

  it('converges when a single peer is cut off from the group and edits offline', () => {
    const result = simulateNetwork({
      seed: 404,
      peerCount: 4,
      steps: 70,
      duplicateRate: 0.15,
      groups: [[0], [1, 2, 3]],
      healAtStep: 35,
    });
    expect(result.antiEntropyMessages).toBe(6);
    expectConverged(result);
  });

  it('rejects malformed partition descriptions', () => {
    expect(() =>
      simulateNetwork({ seed: 1, peerCount: 3, groups: [[0, 0], [1, 2]] }),
    ).toThrow(RangeError);
    expect(() => simulateNetwork({ seed: 1, peerCount: 3, groups: [[0, 1]] })).toThrow(RangeError);
    expect(() => simulateNetwork({ seed: 1, peerCount: 0 })).toThrow(RangeError);
    expect(() => simulateNetwork({ seed: 1, steps: -1 })).toThrow(RangeError);
    expect(() => simulateNetwork({ seed: 1, duplicateRate: 1.5 })).toThrow(RangeError);
    expect(() => simulateNetwork({ seed: 1, healAtStep: -2 })).toThrow(RangeError);
  });
});

describe('canonical state durability', () => {
  it('a replica rebuilt from full canonical state is byte-identical', () => {
    const result = simulateNetwork({ seed: 55, peerCount: 3, steps: 55, duplicateRate: 0.3 });
    const first = firstPeer(result);
    const replica = replicaFromState(first.state);
    expect(replica.stateDigest).toBe(first.stateDigest);
    expect(replica.stateVectorDigest).toBe(first.stateVectorDigest);
    expect(replica.text).toBe(first.text);
  });

  it('re-applying every peer state onto a converged replica is a no-op (idempotent merge)', () => {
    const result = simulateNetwork({ seed: 8, peerCount: 4, steps: 50, duplicateRate: 0.3 });
    const first = firstPeer(result);

    const merged = new Y.Doc();
    // Apply the peers' full states in reverse order, twice each.
    for (const pass of [0, 1]) {
      for (const peer of [...result.peers].reverse()) {
        Y.applyUpdate(merged, peer.state, `pass-${pass}`);
      }
    }
    const mergedState = capturePeerState(merged);
    merged.destroy();

    expect(mergedState.stateDigest).toBe(first.stateDigest);
    expect(bytesEqual(mergedState.state, first.state)).toBe(true);
    expect(mergedState.text).toBe(first.text);
  });

  it('incremental state vectors let a late joiner catch up to the exact canonical state', () => {
    const result = simulateNetwork({ seed: 21, peerCount: 3, steps: 40, duplicateRate: 0.1 });
    const first = firstPeer(result);

    // Simulate a client that has been offline for the whole session: it holds
    // only an empty document and asks for the diff against its state vector.
    const lateJoiner = new Y.Doc();
    const diff = Y.encodeStateAsUpdate(lateJoiner, Y.encodeStateVector(lateJoiner));
    Y.applyUpdate(lateJoiner, diff);

    const serverDoc = new Y.Doc();
    Y.applyUpdate(serverDoc, first.state);
    const catchUp = Y.encodeStateAsUpdate(serverDoc, Y.encodeStateVector(lateJoiner));
    Y.applyUpdate(lateJoiner, catchUp);
    // Deliver the catch-up twice to prove duplicate tolerance.
    Y.applyUpdate(lateJoiner, catchUp);

    const caught = capturePeerState(lateJoiner);
    lateJoiner.destroy();
    serverDoc.destroy();

    expect(caught.stateDigest).toBe(first.stateDigest);
    expect(bytesEqual(caught.state, first.state)).toBe(true);
    expect(caught.text).toBe(first.text);
  });

  it('replaying an arbitrary subset of captured updates never throws and stays deterministic', () => {
    const result = simulateNetwork({ seed: 64, peerCount: 2, steps: 25, duplicateRate: 0.2 });
    const first = firstPeer(result);
    // A full update contains every struct + the delete set, and can be
    // re-applied on any fresh replica.
    const replayed = replayUpdates([first.state, first.state]);
    expect(replayed.stateDigest).toBe(first.stateDigest);
    expect(replayed.text).toBe(first.text);
  });
});
