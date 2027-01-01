import { loadGatewayConfig } from './config';
import { createGateway } from './gateway';

async function main(): Promise<void> {
  try {
    // Optional local .env support (Node >= 22.9). Containers inject env vars.
    process.loadEnvFile?.();
  } catch {
    // No .env file present: fall back to process.env.
  }

  const config = loadGatewayConfig(process.env);
  const gateway = createGateway(config);
  const { port } = await gateway.start();
  console.log(`ws-gateway listening on :${port} (instance ${config.instanceId})`);

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`ws-gateway received ${signal}; shutting down`);
    gateway.stop().then(
      () => {
        process.exit(0);
      },
      (error: unknown) => {
        console.error('ws-gateway shutdown failed', error);
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
}

main().catch((error: unknown) => {
  console.error('ws-gateway failed to start', error);
  process.exit(1);
});
