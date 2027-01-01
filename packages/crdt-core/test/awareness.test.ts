import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import { bytesEqual } from '../src/index';

/**
 * Presence design rule: cursors, user names and selection highlights live in
 * the Yjs Awareness protocol and must never be written into the Y.Doc CRDT.
 * These tests pin that separation down.
 */
describe('Awareness protocol is isolated from Y.Doc state', () => {
  it('setting local awareness fields leaves the Y.Doc state untouched', () => {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    awareness.setLocalState(null);

    const emptyUpdate = Y.encodeStateAsUpdate(doc);
    const emptyVector = Y.encodeStateVector(doc);

    awareness.setLocalStateField('user', { name: 'Alice', color: '#2563eb' });
    awareness.setLocalStateField('cursor', { anchor: 4, head: 9 });

    expect(awareness.getLocalState()).toMatchObject({
      user: { name: 'Alice', color: '#2563eb' },
      cursor: { anchor: 4, head: 9 },
    });

    const updateAfterAwareness = Y.encodeStateAsUpdate(doc);
    const vectorAfterAwareness = Y.encodeStateVector(doc);
    expect(bytesEqual(updateAfterAwareness, emptyUpdate)).toBe(true);
    expect(bytesEqual(vectorAfterAwareness, emptyVector)).toBe(true);
    expect(doc.store.clients.size).toBe(0);

    awareness.destroy();
    doc.destroy();
  });

  it('propagates awareness between replicas without changing their CRDT documents', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const awarenessA = new Awareness(docA);
    const awarenessB = new Awareness(docB);
    awarenessA.setLocalState(null);
    awarenessB.setLocalState(null);

    const appliedOnB: Array<{ added: number[]; updated: number[]; removed: number[] }> = [];
    awarenessB.on('update', (changes: { added: number[]; updated: number[]; removed: number[] }) => {
      appliedOnB.push(changes);
    });

    awarenessA.setLocalState({ user: { name: 'Alice', color: '#2563eb' }, cursor: { anchor: 0 } });
    const update = encodeAwarenessUpdate(awarenessA, [docA.clientID]);
    applyAwarenessUpdate(awarenessB, update, 'remote');

    expect(awarenessB.getStates().get(docA.clientID)).toMatchObject({
      user: { name: 'Alice', color: '#2563eb' },
    });
    expect(appliedOnB).toHaveLength(1);
    expect(appliedOnB[0]?.added).toEqual([docA.clientID]);

    // Neither doc received any CRDT structs from awareness traffic.
    expect(docA.store.clients.size).toBe(0);
    expect(docB.store.clients.size).toBe(0);
    expect(bytesEqual(Y.encodeStateAsUpdate(docA), Y.encodeStateAsUpdate(docB))).toBe(true);

    awarenessA.destroy();
    awarenessB.destroy();
    docA.destroy();
    docB.destroy();
  });

  it('removes stale awareness states when a client disconnects', () => {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    awareness.setLocalState(null);

    // Simulate two remote clients announcing themselves.
    const remoteOne = new Awareness(new Y.Doc());
    const remoteTwo = new Awareness(new Y.Doc());
    remoteOne.setLocalState({ user: { name: 'Bob' } });
    remoteTwo.setLocalState({ user: { name: 'Carol' } });
    applyAwarenessUpdate(awareness, encodeAwarenessUpdate(remoteOne, [remoteOne.clientID]), 'remote');
    applyAwarenessUpdate(awareness, encodeAwarenessUpdate(remoteTwo, [remoteTwo.clientID]), 'remote');
    expect(awareness.getStates().size).toBe(2);

    const removedIds: number[] = [];
    awareness.on('update', ({ removed }: { removed: number[] }) => {
      removedIds.push(...removed);
    });
    removeAwarenessStates(awareness, [remoteOne.clientID], null);

    expect(awareness.getStates().size).toBe(1);
    expect(awareness.getStates().has(remoteOne.clientID)).toBe(false);
    expect(awareness.getStates().has(remoteTwo.clientID)).toBe(true);
    expect(removedIds).toEqual([remoteOne.clientID]);
    // Again: no awareness data leaked into the CRDT document.
    expect(doc.store.clients.size).toBe(0);

    awareness.destroy();
    remoteOne.destroy();
    remoteTwo.destroy();
    doc.destroy();
  });
});
