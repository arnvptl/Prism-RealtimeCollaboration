import { WebSocket } from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import { WS_MESSAGE } from '@collab/shared';

/** Shared Y.Text key used by the crdt-core package and the web client. */
export const TEXT_KEY = 'content';

/**
 * Minimal in-memory stand-in for a server-side `ws` WebSocket. `Room` only
 * relies on `readyState`, `send`, `close` and `terminate`, which keeps the
 * protocol logic testable without sockets or a real event loop.
 */
export class FakeSocket {
  readyState: number = WebSocket.OPEN;
  readonly sent: Uint8Array[] = [];
  readonly closes: { code: number; reason: string }[] = [];

  asWebSocket(): WebSocket {
    return this as unknown as WebSocket;
  }

  send(data: Uint8Array): void {
    // Copy: some encoders reuse their backing buffer.
    this.sent.push(Uint8Array.from(data));
  }

  close(code = 1000, reason = ''): void {
    this.closes.push({ code, reason });
    this.readyState = WebSocket.CLOSING;
  }

  terminate(): void {
    this.readyState = WebSocket.CLOSED;
  }

  /** Return and clear every frame sent so far. */
  drain(): Uint8Array[] {
    return this.sent.splice(0, this.sent.length);
  }
}

export function encodeFrame(write: (encoder: encoding.Encoder) => void): Uint8Array {
  const encoder = encoding.createEncoder();
  write(encoder);
  return encoding.toUint8Array(encoder);
}

/** `[SYNC][syncStep1(state vector of doc)]` */
export function syncStep1Frame(doc: Y.Doc): Uint8Array {
  return encodeFrame((encoder) => {
    encoding.writeVarUint(encoder, WS_MESSAGE.SYNC);
    syncProtocol.writeSyncStep1(encoder, doc);
  });
}

/** `[SYNC][update(yjsUpdate)]` */
export function syncUpdateFrame(update: Uint8Array): Uint8Array {
  return encodeFrame((encoder) => {
    encoding.writeVarUint(encoder, WS_MESSAGE.SYNC);
    syncProtocol.writeUpdate(encoder, update);
  });
}

/** `[SYNC][syncStep2(payload)]` (used to prove viewers' step2 frames are dropped) */
export function syncStep2Frame(payload: Uint8Array): Uint8Array {
  return encodeFrame((encoder) => {
    encoding.writeVarUint(encoder, WS_MESSAGE.SYNC);
    encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep2);
    encoding.writeVarUint8Array(encoder, payload);
  });
}

/** `[AWARENESS][varUint8Array(awarenessUpdate)]` */
export function awarenessFrame(payload: Uint8Array): Uint8Array {
  return encodeFrame((encoder) => {
    encoding.writeVarUint(encoder, WS_MESSAGE.AWARENESS);
    encoding.writeVarUint8Array(encoder, payload);
  });
}

/** `[PING][utf8 nonce]` — the gateway must echo these bytes verbatim. */
export function pingFrame(nonce: string): Uint8Array {
  const bytes = Buffer.from(nonce, 'utf8');
  const frame = new Uint8Array(1 + bytes.length);
  frame[0] = WS_MESSAGE.PING;
  frame.set(bytes, 1);
  return frame;
}

/** `[QUERY_AWARENESS]` */
export function queryAwarenessFrame(): Uint8Array {
  return encodeFrame((encoder) => {
    encoding.writeVarUint(encoder, WS_MESSAGE.QUERY_AWARENESS);
  });
}

/** Run `mutate` on a fresh Y.Doc and capture the single update it produces. */
export function buildUpdate(mutate: (doc: Y.Doc) => void): { doc: Y.Doc; update: Uint8Array } {
  const doc = new Y.Doc();
  let captured: Uint8Array | undefined;
  const onUpdate = (update: Uint8Array): void => {
    captured = update;
  };
  doc.on('update', onUpdate);
  mutate(doc);
  doc.off('update', onUpdate);
  const update = captured;
  if (!update) throw new Error('mutate() did not produce a Yjs update');
  return { doc, update };
}
