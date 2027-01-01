import { createClient } from 'redis';
import {
  docControlChannel,
  encodeControlEvent,
  type DocumentRestoredEvent,
} from '@collab/backend-core';
import type { ControlPublisher } from './services/restore';

export interface RedisControlPublisher extends ControlPublisher {
  close(): Promise<void>;
}

type RedisClient = ReturnType<typeof createClient>;

/**
 * Lazy Redis publisher for control-plane events. Connecting lazily keeps the
 * REST API usable for auth/documents when Redis is temporarily unavailable;
 * publish calls fail fast after a few reconnect attempts.
 */
export function createRedisControlPublisher(redisUrl: string): RedisControlPublisher {
  let client: RedisClient | null = null;
  let connecting: Promise<RedisClient> | null = null;

  const ensureClient = async (): Promise<RedisClient> => {
    if (client?.isReady) return client;
    if (connecting === null) {
      connecting = (async () => {
        const next: RedisClient = createClient({
          url: redisUrl,
          socket: {
            connectTimeout: 2000,
            reconnectStrategy: (retries: number) =>
              retries > 3 ? new Error('Redis unavailable') : Math.min(retries * 100, 500),
          },
        });
        next.on('error', (error: unknown) => {
          console.error('[api] redis control publisher error:', error);
        });
        await next.connect();
        client = next;
        return next;
      })().finally(() => {
        connecting = null;
      });
    }
    return connecting;
  };

  return {
    async publishDocumentRestored(event: DocumentRestoredEvent): Promise<void> {
      const active = await ensureClient();
      await active.publish(docControlChannel(event.docId), encodeControlEvent(event));
    },

    async close(): Promise<void> {
      const active = client;
      client = null;
      if (!active) return;
      try {
        if (active.isOpen) await active.quit();
        else active.destroy();
      } catch {
        // Ignore shutdown errors.
      }
    },
  };
}
