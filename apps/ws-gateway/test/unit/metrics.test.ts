import { describe, expect, it } from 'vitest';
import { createMetrics, METRIC_NAMES } from '../../src/metrics';

describe('gateway metrics', () => {
  it('registers the required Prometheus metric names and types', async () => {
    const metrics = createMetrics();
    const text = await metrics.registry.metrics();

    expect(text).toContain('# HELP websocket_active_connections');
    expect(text).toContain('# TYPE websocket_active_connections gauge');
    expect(text).toContain('# HELP yjs_update_size_bytes');
    expect(text).toContain('# TYPE yjs_update_size_bytes histogram');
    expect(text).toContain('# HELP sync_broadcast_latency_ms');
    expect(text).toContain('# TYPE sync_broadcast_latency_ms histogram');

    expect(METRIC_NAMES.activeConnections).toBe('websocket_active_connections');
    expect(METRIC_NAMES.updateSizeBytes).toBe('yjs_update_size_bytes');
    expect(METRIC_NAMES.broadcastLatencyMs).toBe('sync_broadcast_latency_ms');
  });

  it('uses the documented histogram buckets', async () => {
    const metrics = createMetrics();
    metrics.observeUpdateSize(100);
    metrics.observeBroadcastLatency(5);
    const text = await metrics.registry.metrics();

    const updateLine = text
      .split('\n')
      .find((line) => line.startsWith('yjs_update_size_bytes_bucket') && line.includes('le="16"'));
    expect(updateLine).toBeDefined();
    const latencyLine = text
      .split('\n')
      .find(
        (line) =>
          line.startsWith('sync_broadcast_latency_ms_bucket') && line.includes('le="250"'),
      );
    expect(latencyLine).toBeDefined();
    // 5ms latency falls into the <=5 bucket and the 100-byte update into <=256.
    expect(
      text
        .split('\n')
        .some(
          (line) =>
            line.startsWith('sync_broadcast_latency_ms_bucket') &&
            line.includes('le="250"') &&
            line.trim().endsWith(' 1'),
        ),
    ).toBe(true);
  });

  it('tracks active connections with the gauge', async () => {
    const metrics = createMetrics();
    expect(metrics.activeConnections()).toBe(0);

    metrics.connectionOpened();
    metrics.connectionOpened();
    expect(metrics.activeConnections()).toBe(2);

    metrics.connectionClosed();
    expect(metrics.activeConnections()).toBe(1);

    // Never goes negative even if closed is called spuriously.
    metrics.connectionClosed();
    metrics.connectionClosed();
    expect(metrics.activeConnections()).toBe(0);

    const text = await metrics.registry.metrics();
    expect(text).toMatch(/^websocket_active_connections 0$/m);
  });

  it('records rejection and compaction counters with the exact metric names', async () => {
    const metrics = createMetrics();
    metrics.recordRejected('invalid_token');
    metrics.recordRejected('rate_limited');
    metrics.recordMessage('ping');
    metrics.recordCompaction();
    metrics.recordCompactionFailure();
    const text = await metrics.registry.metrics();

    expect(text).toContain('ws_connections_rejected_total{reason="invalid_token"} 1');
    expect(text).toContain('ws_connections_rejected_total{reason="rate_limited"} 1');
    expect(text).toContain('ws_messages_total{type="ping"} 1');
    expect(text).toContain('compaction_total 1');
    expect(text).toContain('compaction_failures_total 1');
  });
});
