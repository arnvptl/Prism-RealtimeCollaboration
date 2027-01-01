import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  bytesEqual,
  capturePeerState,
  createSeededRng,
  DEFAULT_TEXT_KEY,
  replayUpdates,
  shuffle,
} from '../src/index';

const SEED_CLIENT_ID = 5;
const CLIENT_A = 101;
const CLIENT_B = 202;

function buildSeedState(): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = SEED_CLIENT_ID;
  doc.transact(() => {
    doc.getMap('meta').set('title', 'Seed document');
    doc.getMap('meta').set('count', 0);
    doc.getMap('meta').set('nested', { theme: 'light', tags: ['seed'] });
    doc.getArray<number>('numbers').push([1, 2, 3]);
    doc.getArray<unknown>('blocks').push([{ type: 'paragraph', text: 'hello world' }]);
    doc.getText(DEFAULT_TEXT_KEY).insert(0, 'The quick brown fox');
  });
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return state;
}

interface AuthorResult {
  /** All incremental updates produced by this author's local edits. */
  updates: Uint8Array[];
  /** Full state diff relative to the seed state (one update). */
  diff: Uint8Array;
  doc: Y.Doc;
}

function authorEdits(
  clientId: number,
  seedState: Uint8Array,
  edit: (doc: Y.Doc) => void,
): AuthorResult {
  const doc = new Y.Doc();
  doc.clientID = clientId;
  Y.applyUpdate(doc, seedState, 'seed');
  const updates: Uint8Array[] = [];
  const onUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === 'local') updates.push(update);
  };
  doc.on('update', onUpdate);
  doc.transact(() => edit(doc), 'local');
  doc.off('update', onUpdate);

  // Full state diff of everything this author produced since the seed state.
  const diff = Y.encodeStateAsUpdate(doc, Y.encodeStateVectorFromUpdate(seedState));
  return { updates, diff, doc };
}

describe('Yjs shared types converge across delivery orders', () => {
  const seedState = buildSeedState();

  const editA = (doc: Y.Doc): void => {
    const meta = doc.getMap('meta');
    meta.set('title', 'A title');
    meta.set('editedBy', 'A');
    meta.delete('count');
    doc.getArray<number>('numbers').insert(0, [10, 11]);
    doc.getArray<number>('numbers').delete(2, 2);
    doc.getArray<unknown>('blocks').push([{ type: 'paragraph', text: 'from A' }]);
    const text = doc.getText(DEFAULT_TEXT_KEY);
    text.insert(0, 'A: ');
    text.delete(4, 5);
  };

  const editB = (doc: Y.Doc): void => {
    const meta = doc.getMap('meta');
    meta.set('title', 'B title');
    meta.set('count', 42);
    meta.set('editedBy', 'B');
    doc.getArray<number>('numbers').push([99]);
    doc.getArray<number>('numbers').delete(0, 1);
    doc.getArray<unknown>('blocks').insert(0, [{ type: 'heading', text: 'from B' }]);
    const text = doc.getText(DEFAULT_TEXT_KEY);
    text.insert(text.length, ' B jumps in');
    text.delete(0, 4);
  };

  it('produces byte-identical canonical state regardless of update order and duplicates', () => {
    const a = authorEdits(CLIENT_A, seedState, editA);
    const b = authorEdits(CLIENT_B, seedState, editB);

    // Composed stream: seed + A updates + B updates, then shuffled/duplicated.
    const stream: Uint8Array[] = [seedState, ...a.updates, ...b.updates];
    const reference = replayUpdates(stream);
    const merged = replayUpdates([...stream, a.diff, b.diff]);

    expect(merged.stateDigest).toBe(reference.stateDigest);
    expect(bytesEqual(merged.state, reference.state)).toBe(true);

    for (let round = 0; round < 10; round++) {
      const rng = createSeededRng(1000 + round);
      const shuffled = shuffle(rng, [...stream, seedState, a.diff, ...b.updates]);
      const replayed = replayUpdates(shuffled);
      expect(replayed.stateDigest).toBe(reference.stateDigest);
      expect(replayed.stateVectorDigest).toBe(reference.stateVectorDigest);
      expect(bytesEqual(replayed.state, reference.state)).toBe(true);
      expect(replayed.text).toBe(reference.text);
    }
  });

  it('computes the same container contents on independently ordered replicas', () => {
    const a = authorEdits(CLIENT_A, seedState, editA);
    const b = authorEdits(CLIENT_B, seedState, editB);

    const replicaOne = new Y.Doc();
    Y.applyUpdate(replicaOne, seedState);
    Y.applyUpdate(replicaOne, a.diff);
    Y.applyUpdate(replicaOne, b.diff);
    Y.applyUpdate(replicaOne, a.diff); // duplicate

    const replicaTwo = new Y.Doc();
    Y.applyUpdate(replicaTwo, seedState);
    Y.applyUpdate(replicaTwo, b.diff);
    Y.applyUpdate(replicaTwo, a.diff);
    Y.applyUpdate(replicaTwo, b.diff); // duplicate

    expect(replicaOne.getMap('meta').get('title')).toBe(replicaTwo.getMap('meta').get('title'));
    expect(replicaOne.getMap('meta').get('editedBy')).toBe(replicaTwo.getMap('meta').get('editedBy'));
    // A deleted 'count', B set it -> last-writer-wins by client id; both agree.
    expect(replicaOne.getMap('meta').get('count')).toBe(replicaTwo.getMap('meta').get('count'));
    expect(replicaOne.getMap('meta').toJSON()).toEqual(replicaTwo.getMap('meta').toJSON());
    expect(replicaOne.getArray('numbers').toArray()).toEqual(replicaTwo.getArray('numbers').toArray());
    expect(replicaOne.getArray('blocks').toArray()).toEqual(replicaTwo.getArray('blocks').toArray());
    expect(replicaOne.getText(DEFAULT_TEXT_KEY).toString()).toBe(
      replicaTwo.getText(DEFAULT_TEXT_KEY).toString(),
    );

    // The merged text contains contributions from both authors.
    const mergedText = replicaOne.getText(DEFAULT_TEXT_KEY).toString();
    expect(mergedText).toContain('A: ');
    expect(mergedText).toContain('B jumps in');

    // Title conflict resolves deterministically (one of the two concurrent writes wins).
    expect(['A title', 'B title']).toContain(replicaOne.getMap('meta').get('title'));

    const stateOne = capturePeerState(replicaOne);
    const stateTwo = capturePeerState(replicaTwo);
    expect(bytesEqual(stateOne.state, stateTwo.state)).toBe(true);
    expect(stateOne.stateDigest).toBe(stateTwo.stateDigest);

    a.doc.destroy();
    b.doc.destroy();
    replicaOne.destroy();
    replicaTwo.destroy();
  });

  it('keeps edits made while offline and merges them with the whole remote history', () => {
    const a = authorEdits(CLIENT_A, seedState, editA);
    const b = authorEdits(CLIENT_B, seedState, editB);

    // A goes offline after its local edit, B keeps editing based on its own state.
    // On reconnect, A sends its diff to B and B sends its diff to A.
    const docA = new Y.Doc();
    docA.clientID = CLIENT_A;
    Y.applyUpdate(docA, seedState);
    // Re-apply A's own updates (idempotent) to reconstruct A's offline state.
    for (const update of a.updates) Y.applyUpdate(docA, update);

    const docB = new Y.Doc();
    Y.applyUpdate(docB, seedState);
    for (const update of b.updates) Y.applyUpdate(docB, update);

    const offlineA = Y.encodeStateAsUpdate(docA, Y.encodeStateVector(docB));
    const offlineB = Y.encodeStateAsUpdate(docB, Y.encodeStateVector(docA));
    Y.applyUpdate(docA, offlineB, 'remote');
    Y.applyUpdate(docB, offlineA, 'remote');

    const stateA = capturePeerState(docA);
    const stateB = capturePeerState(docB);
    expect(bytesEqual(stateA.state, stateB.state)).toBe(true);
    expect(stateA.text).toBe(stateB.text);
    expect(stateA.text).toContain('A: ');
    expect(stateA.text).toContain('B jumps in');
    expect(docA.getMap('meta').toJSON()).toEqual(docB.getMap('meta').toJSON());
    expect(docA.getArray('numbers').toArray()).toEqual(docB.getArray('numbers').toArray());

    docA.destroy();
    docB.destroy();
    a.doc.destroy();
    b.doc.destroy();
  });

  it('Y.Text keeps tombstones so stale offline edits still merge correctly', () => {
    const doc = new Y.Doc();
    doc.clientID = SEED_CLIENT_ID;
    const text = doc.getText(DEFAULT_TEXT_KEY);
    text.insert(0, 'Hello world');
    const base = Y.encodeStateAsUpdate(doc);

    // Second replica edits offline based on `base` and deletes " world".
    const offline = new Y.Doc();
    offline.clientID = CLIENT_A;
    Y.applyUpdate(offline, base);
    offline.getText(DEFAULT_TEXT_KEY).delete(5, 6);
    const offlineUpdate = Y.encodeStateAsUpdate(offline, Y.encodeStateVector(base));

    // Online replica concurrently inserted at the end of the (still present) text.
    const online = new Y.Doc();
    online.clientID = CLIENT_B;
    Y.applyUpdate(online, base);
    online.getText(DEFAULT_TEXT_KEY).insert(11, ' and moon');
    const onlineUpdate = Y.encodeStateAsUpdate(online, Y.encodeStateVector(base));

    Y.applyUpdate(online, offlineUpdate);
    Y.applyUpdate(offline, onlineUpdate);

    const onlineText = online.getText(DEFAULT_TEXT_KEY).toString();
    expect(onlineText).toBe(offline.getText(DEFAULT_TEXT_KEY).toString());
    expect(onlineText).toBe('Hello and moon');

    const onlineState = Y.encodeStateAsUpdate(online);
    const offlineState = Y.encodeStateAsUpdate(offline);
    expect(bytesEqual(onlineState, offlineState)).toBe(true);

    doc.destroy();
    online.destroy();
    offline.destroy();
  });

  it('Y.XmlFragment (Tiptap collaboration channel) converges across concurrent rich-text edits', () => {
    const base = new Y.Doc();
    base.clientID = SEED_CLIENT_ID;
    const baseFragment = base.getXmlFragment('default');
    base.transact(() => {
      const paragraph = new Y.XmlElement('paragraph');
      const text = new Y.XmlText();
      text.insert(0, 'Base paragraph');
      paragraph.insert(0, [text]);
      baseFragment.insert(0, [paragraph]);
    });
    const seed = Y.encodeStateAsUpdate(base);

    const docA = new Y.Doc();
    docA.clientID = CLIENT_A;
    Y.applyUpdate(docA, seed);
    docA.transact(() => {
      const paragraph = new Y.XmlElement('paragraph');
      const text = new Y.XmlText();
      text.insert(0, 'From A');
      paragraph.insert(0, [text]);
      docA.getXmlFragment('default').insert(0, [paragraph]);
    });
    const diffA = Y.encodeStateAsUpdate(docA, Y.encodeStateVectorFromUpdate(seed));

    const docB = new Y.Doc();
    docB.clientID = CLIENT_B;
    Y.applyUpdate(docB, seed);
    docB.transact(() => {
      const heading = new Y.XmlElement('heading');
      heading.setAttribute('level', '2');
      const text = new Y.XmlText();
      text.insert(0, 'Title from B');
      heading.insert(0, [text]);
      const fragmentB = docB.getXmlFragment('default');
      fragmentB.insert(fragmentB.length, [heading]);
    });
    const diffB = Y.encodeStateAsUpdate(docB, Y.encodeStateVectorFromUpdate(seed));

    Y.applyUpdate(docA, diffB);
    Y.applyUpdate(docB, diffA);

    const stateA = Y.encodeStateAsUpdate(docA);
    const stateB = Y.encodeStateAsUpdate(docB);
    expect(bytesEqual(stateA, stateB)).toBe(true);
    expect(docA.getXmlFragment('default').length).toBe(3);
    expect(docA.getXmlFragment('default').toString()).toBe(docB.getXmlFragment('default').toString());
    expect(docA.getXmlFragment('default').toString()).toContain('From A');
    expect(docA.getXmlFragment('default').toString()).toContain('Title from B');

    base.destroy();
    docA.destroy();
    docB.destroy();
  });
});
