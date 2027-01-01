# ADR 0001: Yjs CRDTs instead of Operational Transformation

- **Status:** Accepted
- **Date:** 2027-01-01
- **Deciders:** Platform / real-time collaboration team
- **Related:** ADR 0002, ADR 0003, `loadtest/ws-collab.js`

## Context

The editor must let several users edit the same rich-text/code document concurrently, including
while one of them is completely offline. Disconnecting Browser A, editing in both browsers, and
reconnecting Browser A must converge byte-for-byte identically on all replicas. The system also has
to scale horizontally:

- Two or more **stateless** WebSocket gateway replicas (`apps/ws-gateway`) sit behind NGINX and
  synchronise through Redis Pub/Sub (`doc:{docId}`, see `packages/backend-core/src/redis-channels.ts`).
  Any socket may land on any replica; there is no per-document leader and no sticky sessions.
- The REST API (`apps/api`) is a separate stateless process. It owns auth, document metadata,
  permissions, snapshot listing and snapshot **restore** without joining a WebSocket room.
- Persistence is PostgreSQL for metadata/auth, binary Yjs update deltas (`document_updates`) and
  snapshot metadata (`snapshots`), plus S3/MinIO for full-state snapshots. Yjs operations are never
  mapped to relational rows per keystroke.
- Clients keep a local copy in IndexedDB (`y-indexeddb`) while offline and reconnect with an
  arbitrary stale state vector, possibly weeks old.
- The load-test target is 200 concurrent WebSocket connections over the same architecture.

Two families of algorithms solve concurrent text editing: Operational Transformation (OT) and
Conflict-free Replicated Data Types (CRDTs). This ADR records why the project is built on the
latter.

## Decision

Use **Yjs** as the CRDT engine for document state, with the y-websocket wire protocol (extended
with one application-level message type), y-indexeddb for offline persistence and the Tiptap/Yjs
binding for rich text.

Key properties we rely on:

1. **Updates are commutative, associative and idempotent.** Every Yjs update carries structs
   identified by `(clientID, clock)` and causal dependencies. Applying the same set of updates in
   any order, or applying an update twice, yields the same document bytes. That is verified
   deterministically in `packages/crdt-core` (`src/converge.ts`, `src/simulate.ts`: shuffled,
   duplicated and partitioned update delivery must produce identical canonical state).
2. **No global sequencer.** A gateway can apply a local update immediately, append it to
   PostgreSQL and publish it to `doc:{docId}`. Replicas that already applied it ignore duplicates
   for free, so Redis Pub/Sub redelivery or reordering is harmless.
3. **Stateless replicas become feasible.** No replica needs to hold "the latest revision" or
   transform pending operations against a server log. A room can be materialised on any replica
   from the latest S3 snapshot plus deltas with `seq > compacted_seq`, and synchronised with
   clients by exchanging state vectors (`Y.encodeStateAsUpdate(doc, clientStateVector)`).
4. **Offline merge is the normal path, not a special case.** An offline client is just another
   replica with a stale state vector. On reconnect it receives the missing diff (structs and
   deletions) and uploads its own structs as a regular update.
5. **Awareness stays outside the document.** Presence (cursors, names, selections) uses the Yjs
   Awareness protocol, throttled to 50 ms, and is never written to `Y.Doc`, `document_updates`
   or snapshots.

Wire format: sync messages are type `0`, awareness type `1` (`packages/shared/src/ws.ts`,
`WS_MESSAGE`). Type `4` (`PING`) is an application echo used by the load test (ADR 0003). The
gateway rejects invalid JWTs (close `4001`), unauthorized documents (close `4003`) and rate-limits
each connection to 100 messages/second.

## Consequences

### Positive

- Stateless gateway replicas can be added or restarted freely; a crash after the delta is appended
  loses nothing, and a crash before the append is recovered by the client resending its state.
- Snapshot restore can run in `apps/api` and notify gateways over the `doc-ctrl:{docId}` control
  channel (`DocumentRestoredEvent`), closing live rooms with code `4010` and forcing clients to
  resync from the restored state (ADR 0002).
- No transformation-matrix code for rich-text operations. Convergence is a property of the data
  type and is tested by property-style simulations, not by enumerating operation pairs.
- Duplicate or retried network messages are safe by construction.

### Negative / costs

- **Tombstones and metadata growth.** Deleting text removes content, but Yjs keeps item IDs and
  deletion markers so that late or offline updates can still be integrated causally. Over months
  of editing, document state and snapshot size grow with history, not with visible text. Yjs
  garbage collection can reclaim deleted *content* but not the identity/tombstone metadata. This
  forces periodic snapshot compaction and a retention policy; see ADR 0002.
- **Merge semantics are not server order.** Concurrent edits converge to an intention-preserving
  result that can differ from what a central sequencer would have produced (for example,
  concurrent formatting spans or structural rich-text edits may interleave). Product and tests must
  assert *convergence* (all replicas byte-identical), not a particular serial order.
- **Opaque binary state.** Document bodies live inside Yjs updates/snapshots in S3; SQL cannot
  query or full-text-search document content. Any search feature needs a separate indexer.
- **Untrusted binary input.** Malformed or oversized Yjs updates can waste CPU/memory, so the
  gateway enforces JWT auth on upgrade, a 1 MiB payload cap (`WS_DEFAULT_MAX_PAYLOAD_BYTES`) and
  the 100 msg/s rate limit (`WS_DEFAULT_RATE_LIMIT_PER_SEC`).
- **Memory per active room.** Each open room keeps the decoded `Y.Doc` plus its awareness map in
  memory; idle rooms must be evicted after a final compaction.

## Alternatives considered

- **OT with a central transformation server** (ShareDB / ot.js style). OT needs a single
  authoritative order per document and transforms concurrent operations against a revision log.
  Offline work for hours or weeks means rebasing local operations against every intervening
  revision, and a stateless replica pool would need per-document ownership routing or sticky
  sessions. Rich-text transform functions are also a large, error-prone matrix. Rejected because
  it conflicts directly with the stateless horizontal-scaling and long-offline requirements.
- **Hybrid CRDT + server-side OT log.** Keeps the complexity of both models for no additional
  guarantee; rejected.
- **Automerge.** A capable CRDT, but Yjs has mature y-websocket/y-indexeddb/Tiptap integrations,
  a compact binary update format and a well-known memory profile for this workload. No reason to
  pay a migration cost.
- **Last-write-wins / whole-field JSON merge.** Simple, but destroys concurrent character-level
  edits and is unsuitable for live co-editing.
- **Central lock or single-writer ownership.** Would forbid offline editing during a partition,
  violating the offline-first requirement.

## References

- Offline-first convergence and horizontal scaling requirements (see project README)
- `packages/crdt-core/src/converge.ts`, `packages/crdt-core/src/simulate.ts`
- `packages/shared/src/ws.ts` — message and close-code contract
- `packages/backend-core/src/redis-channels.ts`, `packages/backend-core/src/sql.ts`
- `apps/api/migrations/001_init.sql`, `apps/api/migrations/002_ws_persistence.sql`
- ADR 0002 (snapshot compaction and tombstones), ADR 0003 (WebSocket benchmark RTT)
