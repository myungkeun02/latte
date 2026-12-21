import { loadConfigFromEnv } from './config.js';
import { createRelayPushServer } from './server.js';

async function main(): Promise<void> {
  const config = loadConfigFromEnv(process.env);
  const relay = createRelayPushServer({ config });
  await relay.listen(config.port, config.host);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    relay.markShuttingDown();
    process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), level: 'info', event: 'shutdown_started', reason: signal })}\n`);
    await relay.close();
    process.exit(0);
  };

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => void shutdown(sig));
  }
}

void main().catch((err: unknown) => {
  const reason = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level: 'error', event: 'fatal', reason })}\n`);
  process.exit(1);
});
