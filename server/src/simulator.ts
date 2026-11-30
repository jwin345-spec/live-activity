import type { Catalog, DropAction } from '@live-activity/shared';
import type { ActionResult, DropLedger } from './ledger.js';
import { pick, type Random } from './rng.js';

export interface SimulatorOptions {
  ledger: DropLedger;
  catalog: Catalog;
  random: Random;
  /** Mean time between simulated actions. Arrivals are exponential (a Poisson process). */
  meanIntervalMs?: number;
  /** Size of the simulated collector pool. Small pools hit wallet limits sooner. */
  walletCount?: number;
}

function walletFrom(random: Random): string {
  let hex = '0x';
  for (let i = 0; i < 40; i++) hex += Math.floor(random() * 16).toString(16);
  return hex;
}

/**
 * Generates realistic-looking demo traffic by going through the same ledger as real clients,
 * so sell-outs, wallet limits and reverted transactions all emerge naturally rather than
 * being faked as separate events.
 */
export class Simulator {
  private readonly wallets: string[];
  private readonly meanIntervalMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: SimulatorOptions) {
    this.meanIntervalMs = options.meanIntervalMs ?? 700;
    const count = options.walletCount ?? 40;
    this.wallets = Array.from({ length: count }, () => walletFrom(options.random));
  }

  get running(): boolean {
    return this.timer !== null;
  }

  /** Produce one action and submit it. Exposed so tests can drive the simulator by hand. */
  tick(): ActionResult {
    const { random, catalog, ledger } = this.options;
    const drop = pick(random, catalog.drops);
    const roll = random();
    const action: DropAction = {
      kind: drop.mode,
      dropId: drop.id,
      wallet: pick(random, this.wallets),
      quantity: drop.mode === 'claim' ? 1 : roll < 0.7 ? 1 : roll < 0.9 ? 2 : 3,
    };
    return ledger.submit(action);
  }

  nextDelayMs(): number {
    const u = this.options.random();
    const delay = -Math.log(1 - u) * this.meanIntervalMs;
    return Math.min(Math.max(delay, 30), this.meanIntervalMs * 5);
  }

  start(): void {
    if (this.timer) return;
    const loop = () => {
      this.tick();
      this.timer = setTimeout(loop, this.nextDelayMs());
    };
    this.timer = setTimeout(loop, this.nextDelayMs());
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
