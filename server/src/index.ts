import { DEMO_CATALOG } from '@live-activity/shared';
import { EventBus } from './bus.js';
import { DropLedger } from './ledger.js';
import { jsonLogger } from './logger.js';
import { seededRandom } from './rng.js';
import { startActivityServer } from './server.js';
import { Simulator } from './simulator.js';

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0)
    throw new Error(`${name} must be a non-negative integer`);
  return value;
}

async function main(): Promise<void> {
  const logger = jsonLogger();
  const random = seededRandom(intFromEnv('SEED', Date.now() % 2 ** 31));
  const bus = new EventBus((error) => logger.warn('listener failed', { error: String(error) }));
  const ledger = new DropLedger({ catalog: DEMO_CATALOG, bus, random, txFailureRate: 0.04 });

  const server = await startActivityServer({
    bus,
    ledger,
    port: intFromEnv('PORT', 8787),
    host: process.env.HOST ?? '127.0.0.1',
    heartbeatIntervalMs: intFromEnv('HEARTBEAT_MS', 10_000),
    logger,
  });

  const simulator = new Simulator({
    ledger,
    catalog: DEMO_CATALOG,
    random,
    meanIntervalMs: intFromEnv('SIM_INTERVAL_MS', 700),
  });
  if (process.env.SIMULATOR !== 'off') simulator.start();
  logger.info('ready', { url: server.url, simulator: simulator.running });

  const shutdown = (signal: string) => {
    logger.info('shutting down', { signal });
    simulator.stop();
    void server.close().then(() => process.exit(0));
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`);
  process.exit(1);
});
