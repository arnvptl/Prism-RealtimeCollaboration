import { Counter, Gauge, Histogram, Registry } from 'prom-client';

export const METRIC_NAMES = {
  activeConnections: 'websocket_active_connections',
  updateSizeBytes: 'yjs_update_size_bytes',
  broadcastLatencyMs: 'sync_broadcast_latency_ms',
  messagesTotal: 'ws_messages_total',
  compactionTotal: 'compaction_total',
  compactionFailuresTotal: 'compaction_failures_total',
  connectionsRejectedTotal: 'ws_connections_rejected_total',
} as const;

export type ConnectionRejectionReason =
  | 'invalid_token'
  | 'forbidden'
  | 'rate_limited'
  | 'invalid_path'
  | 'internal_error';

export type MessageMetricType =
  | 'sync'
  | 'awareness'
  | 'query_awareness'
  | 'ping'
  | 'unknown'
  | 'non_binary';

/**
 * Definitions of the three required Prometheus metrics:
 *
 * - `websocket_active_connections` (Gauge): number of WebSocket connections
 *   that have completed authentication, authorization and room join, and have
 *   not yet closed. Incremented exactly once per connection and decremented
 *   exactly once on close (or on teardown of a never-joined connection).
 * - `yjs_update_size_bytes` (Histogram): size in bytes of every Yjs document
 *   update (`Uint8Array.length`) observed by `doc.on('update')` — both local
 *   client updates after being decoded, and remote updates arriving through
 *   Redis Pub/Sub right after being applied.
 * - `sync_broadcast_latency_ms` (Histogram): elapsed milliseconds from the
 *   moment the gateway starts processing an update that has to be fanned out
 *   to local sockets, until local fan-out has been dispatched:
 *     * local client update: from entering the `doc.on('update')` handler
 *       (update decoded and applied) until the broadcast frame has been
 *       synchronously sent to every local socket, the delta has been assigned
 *       its Postgres seq (persistence round-trip complete), and the Redis
 *       publish has been initiated.
 *     * remote update from Redis Pub/Sub: from receiving the pub/sub message
 *       until the update has been applied and the broadcast frame has been
 *       synchronously sent to every local socket.
 *   Lower values mean edits reach local collaborators faster.
 */
export interface GatewayMetrics {
  readonly registry: Registry;
  connectionOpened(): void;
  connectionClosed(): void;
  activeConnections(): number;
  observeUpdateSize(bytes: number): void;
  observeBroadcastLatency(ms: number): void;
  recordMessage(type: MessageMetricType): void;
  recordRejected(reason: ConnectionRejectionReason): void;
  recordCompaction(): void;
  recordCompactionFailure(): void;
}

export function createMetrics(registry: Registry = new Registry()): GatewayMetrics {
  let activeConnections = 0;

  const activeGauge = new Gauge({
    name: METRIC_NAMES.activeConnections,
    help: 'Number of currently active authenticated WebSocket connections',
    registers: [registry],
  });
  // Initialize so the series is present (value 0) before the first connection.
  activeGauge.set(0);

  const updateSize = new Histogram({
    name: METRIC_NAMES.updateSizeBytes,
    help: 'Size in bytes of Yjs document updates processed by the gateway',
    buckets: [16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576],
    registers: [registry],
  });

  const broadcastLatency = new Histogram({
    name: METRIC_NAMES.broadcastLatencyMs,
    help: 'Milliseconds from receiving an update until local socket fan-out has been dispatched',
    buckets: [1, 2, 5, 10, 20, 50, 100, 250, 500, 1000],
    registers: [registry],
  });

  const messages = new Counter({
    name: METRIC_NAMES.messagesTotal,
    help: 'WebSocket frames processed, by message type',
    labelNames: ['type'] as const,
    registers: [registry],
  });

  const compactions = new Counter({
    name: METRIC_NAMES.compactionTotal,
    help: 'Successful Yjs snapshot compactions',
    registers: [registry],
  });

  const compactionFailures = new Counter({
    name: METRIC_NAMES.compactionFailuresTotal,
    help: 'Failed Yjs snapshot compactions',
    registers: [registry],
  });

  const rejected = new Counter({
    name: METRIC_NAMES.connectionsRejectedTotal,
    help: 'WebSocket connections rejected before joining a room, by reason',
    labelNames: ['reason'] as const,
    registers: [registry],
  });

  return {
    registry,
    connectionOpened() {
      activeConnections += 1;
      activeGauge.set(activeConnections);
    },
    connectionClosed() {
      activeConnections = Math.max(0, activeConnections - 1);
      activeGauge.set(activeConnections);
    },
    activeConnections() {
      return activeConnections;
    },
    observeUpdateSize(bytes: number) {
      updateSize.observe(bytes);
    },
    observeBroadcastLatency(ms: number) {
      broadcastLatency.observe(Math.max(0, ms));
    },
    recordMessage(type: MessageMetricType) {
      messages.inc({ type });
    },
    recordRejected(reason: ConnectionRejectionReason) {
      rejected.inc({ reason });
    },
    recordCompaction() {
      compactions.inc();
    },
    recordCompactionFailure() {
      compactionFailures.inc();
    },
  };
}
