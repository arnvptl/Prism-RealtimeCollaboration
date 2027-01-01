/**
 * WebSocket contract shared by the gateway, web client, load tests and e2e tests.
 * Sync and awareness messages follow the y-websocket / y-protocols wire format;
 * each binary frame starts with a varUint message type tag.
 */

export const WS_MESSAGE = {
  /** y-protocols sync messages (step1 / step2 / update). */
  SYNC: 0,
  /** y-protocols awareness updates. */
  AWARENESS: 1,
  /** y-websocket auth message (unused: auth travels in the query string). */
  AUTH: 2,
  /** y-websocket query-awareness request. */
  QUERY_AWARENESS: 3,
  /** Application-level ping; the gateway echoes the exact frame back as pong. */
  PING: 4,
} as const;

/** Close codes used by the gateway. Standard codes are < 4000, application codes 4000-4999. */
export const WS_CLOSE = {
  /** Missing, malformed, expired, or otherwise invalid JWT. */
  UNAUTHORIZED: 4001,
  /** Authenticated, but the document does not exist or the user has no permission. */
  FORBIDDEN: 4003,
  /** Per-connection message rate limit exceeded. */
  RATE_LIMITED: 1008,
  /** Message exceeded the maximum payload size. */
  MESSAGE_TOO_BIG: 1009,
  /** Server shutting down or room being replaced; clients reconnect and resync. */
  GOING_AWAY: 1001,
  /** Document was restored to a historical snapshot; clients must discard local state. */
  DOCUMENT_RESTORED: 4010,
  /** Unexpected server-side failure; clients may reconnect and resync from local state. */
  INTERNAL_ERROR: 1011,
} as const;

export type WsCloseCode = (typeof WS_CLOSE)[keyof typeof WS_CLOSE];

/** Close reasons are sent as the WebSocket close reason string. */
export const WS_CLOSE_REASON = {
  INVALID_TOKEN: 'invalid_token',
  FORBIDDEN: 'forbidden',
  RATE_LIMITED: 'rate_limit_exceeded',
  DOCUMENT_RESTORED: 'document_restored',
  STALE_EPOCH: 'stale_epoch',
  ROOM_EVICTED: 'room_evicted',
  SERVER_SHUTDOWN: 'server_shutdown',
  PERSISTENCE_FAILURE: 'persistence_failure',
} as const;

/** A client may send at most this many messages per second (token bucket, burst = rate). */
export const WS_DEFAULT_RATE_LIMIT_PER_SEC = 100;
export const WS_DEFAULT_MAX_PAYLOAD_BYTES = 1024 * 1024;

/** Default automatic snapshot checkpoint thresholds for room compaction. */
export const DEFAULT_SNAPSHOT_UPDATE_THRESHOLD = 1000;
export const DEFAULT_SNAPSHOT_IDLE_MS = 60_000;

/** WebSocket path prefix. Clients connect to `${wsBaseUrl}/${docId}?token=<jwt>`. */
export const WS_PATH_PREFIX = '/ws';

export interface PingFrame {
  type: typeof WS_MESSAGE.PING;
  /** Opaque client timestamp/nonce echoed verbatim by the gateway. */
  nonce?: string;
}
