import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  applyRandomEdit,
  bytesEqual,
  capturePeerState,
  createSeededRng,
  DEFAULT_TEXT_KEY,
  generateSequentialCorpus,
  replayUpdates,
  shuffle,
  type SequentialCorpus,
} from '../src/index';

function expectSameState(corpus: SequentialCorpus, replayed: ReturnType<typeof replayUpdates>) {
  expect(replayed.text).toBe(corpus.finalText);
  expect(replayed.stateDigest).toBe(corpus.finalStateDigest);
  expect(replayed.stateVectorDigest).toBe(corpus.finalStateVectorDigest);
  expect(bytesEqual(replayed.state, corpus.finalState)).toBe(true);
}

describe('generateSequentialCorpus + replayUpdates', () => {
  it('replaying the causally ordered stream reproduces the author state byte-for-byte', () => {
    for (const seed of [3, 11, 29]) {
      const corpus = generateSequentialCorpus({ seed, edits: 60, initialText: '' });
      expect(corpus.updates).toHaveLength(60);
      expectSameState(corpus, replayUpdates(corpus.updates));
    }
  });

  it('converges to identical canonical bytes when the stream is reversed', () => {
    const corpus = generateSequentialCorpus({ seed: 17, edits: 80, initialText: '' });
    expectSameState(corpus, replayUpdates([...corpus.updates].reverse()));
  });

  it('converges under many random shuffles of the update stream', () => {
    const corpus = generateSequentialCorpus({ seed: 101, edits: 90, initialText: '' });
    for (let round = 0; round < 12; round++) {
      const rng = createSeededRng(500 + round);
      const order = shuffle(rng, corpus.updates);
      expectSameState(corpus, replayUpdates(order));
    }
  });

  it('tolerates duplicated and triplicated deliveries in any order', () => {
    const corpus = generateSequentialCorpus({ seed: 202, edits: 70, initialText: '' });
    const rng = createSeededRng(909);
    const withDuplicates = shuffle(rng, [
      ...corpus.updates,
      ...corpus.updates,
      ...corpus.updates.slice(0, 25),
    ]);
    expect(withDuplicates.length).toBeGreaterThan(corpus.updates.length);
    expectSameState(corpus, replayUpdates(withDuplicates));
  });

  it('re-applying the full author state onto an already converged replica is idempotent', () => {
    const corpus = generateSequentialCorpus({ seed: 303, edits: 40, initialText: '' });
    const rng = createSeededRng(12);
    const noisyOrder = shuffle(rng, [...corpus.updates, corpus.finalState, ...corpus.updates]);
    expectSameState(corpus, replayUpdates(noisyOrder));
  });

  it('is deterministic from the seed alone', () => {
    const a = generateSequentialCorpus({ seed: 77, edits: 35, initialText: '' });
    const b = generateSequentialCorpus({ seed: 77, edits: 35, initialText: '' });
    expect(a.finalStateDigest).toBe(b.finalStateDigest);
    expect(a.finalText).toBe(b.finalText);
    expect(a.updates).toHaveLength(b.updates.length);
    for (let i = 0; i < a.updates.length; i++) {
      expect(bytesEqual(a.updates[i]!, b.updates[i]!)).toBe(true);
    }
  });

  it('different seeds produce different final states', () => {
    const a = generateSequentialCorpus({ seed: 1, edits: 30, initialText: '' });
    const b = generateSequentialCorpus({ seed: 2, edits: 30, initialText: '' });
    expect(a.finalStateDigest).not.toBe(b.finalStateDigest);
  });

  it('replaying an empty stream yields an empty document', () => {
    const replayed = replayUpdates([]);
    expect(replayed.text).toBe('');
    const single = replayUpdates([replayed.state]);
    expect(single.text).toBe('');
    expect(single.stateDigest).toBe(replayed.stateDigest);
  });

  it('a late offline peer merges its local edits with the whole corpus (offline-partition merge)', () => {
    const corpus = generateSequentialCorpus({ seed: 404, edits: 50, initialText: '' });

    // Offline peer: a distinct author (clientID 9001, unlike the corpus
    // author 4242) that starts from an empty document and types one edit.
    const offlineDoc = new Y.Doc();
    offlineDoc.clientID = 9001;
    const peerUpdate = applyRandomEdit(createSeededRng(405), offlineDoc, DEFAULT_TEXT_KEY, 'local');
    const peerText = capturePeerState(offlineDoc).text;
    offlineDoc.destroy();
    expect(peerText.length).toBeGreaterThan(0);

    const rng = createSeededRng(77);
    // Server has the corpus and receives the offline peer's update last.
    const serverView = replayUpdates([...shuffle(rng, corpus.updates), peerUpdate]);
    // The offline peer authored its edit first and downloads the corpus after.
    const peerView = replayUpdates([peerUpdate, ...shuffle(rng, corpus.updates)]);
    // Causal reference order for the expected document.
    const reference = replayUpdates([...corpus.updates, peerUpdate]);

    expect(serverView.stateDigest).toBe(peerView.stateDigest);
    expect(peerView.stateDigest).toBe(reference.stateDigest);
    expect(bytesEqual(serverView.state, peerView.state)).toBe(true);
    expect(serverView.text).toBe(reference.text);
    expect(serverView.text).not.toBe(corpus.finalText);
    // Both pieces of work are preserved in the merged document: the peer's
    // inserted block survives intact alongside the corpus author's text.
    expect(serverView.text).toContain(peerText);
  });
});
