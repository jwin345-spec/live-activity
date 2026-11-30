import { describe, expect, it, vi } from 'vitest';
import { DEMO_CATALOG } from '@live-activity/shared';
import { EventBus } from '../src/bus.js';
import { DropLedger } from '../src/ledger.js';
import { seededRandom } from '../src/rng.js';
import { Simulator } from '../src/simulator.js';
import { action, TEST_CATALOG, wallet } from './helpers.js';

function setup(options: Partial<ConstructorParameters<typeof DropLedger>[0]> = {}) {
  const bus = new EventBus();
  const ledger = new DropLedger({ catalog: TEST_CATALOG, bus, now: () => 42, ...options });
  return { bus, ledger };
}

describe('EventBus', () => {
  it('numbers each channel independently and monotonically', () => {
    const { bus, ledger } = setup();
    ledger.submit(action('d1'));
    ledger.submit(action('d2'));
    ledger.submit(action('d1'));
    expect(bus.snapshot('creator:c1').seq).toBe(3);
    expect(bus.snapshot('drop:d1').seq).toBe(2);
    expect(bus.snapshot('drop:d2').seq).toBe(1);
    expect(bus.snapshot('drop:unknown')).toMatchObject({ seq: 0 });
  });

  it('isolates a throwing listener from the rest', () => {
    const errors: unknown[] = [];
    const bus = new EventBus((error) => errors.push(error));
    const ledger = new DropLedger({ catalog: TEST_CATALOG, bus });
    const good = vi.fn();
    bus.subscribe('drop:d1', () => {
      throw new Error('boom');
    });
    bus.subscribe('drop:d1', good);
    ledger.submit(action('d1'));
    expect(good).toHaveBeenCalledOnce();
    expect(errors).toHaveLength(1);
    expect(bus.snapshot('drop:d1').seq).toBe(1);
  });

  it('lets a listener unsubscribe itself during delivery', () => {
    const bus = new EventBus();
    const ledger = new DropLedger({ catalog: TEST_CATALOG, bus });
    const calls: number[] = [];
    const off = bus.subscribe('drop:d1', (d) => {
      calls.push(d.seq);
      off();
    });
    ledger.submit(action('d1'));
    ledger.submit(action('d1'));
    expect(calls).toEqual([1]);
    expect(bus.listenerCount('drop:d1')).toBe(0);
  });
});

describe('DropLedger', () => {
  it('decrements supply on success and reports remaining on every event', () => {
    const { ledger } = setup();
    const result = ledger.submit(action('d3', { quantity: 2 }));
    expect(result).toMatchObject({
      ok: true,
      duplicate: false,
      event: { kind: 'mint', remaining: 3 },
    });
    expect(ledger.remaining('d3')).toBe(3);
  });

  it('fails with sold_out when supply cannot cover the quantity', () => {
    const { ledger } = setup();
    ledger.submit(action('d3', { wallet: wallet(1), quantity: 2 }));
    ledger.submit(action('d3', { wallet: wallet(2), quantity: 2 }));
    const result = ledger.submit(action('d3', { wallet: wallet(3), quantity: 2 }));
    expect(result).toMatchObject({
      ok: true,
      event: { kind: 'failure', attempted: 'mint', reason: 'sold_out', remaining: 1 },
    });
    expect(ledger.remaining('d3')).toBe(1);
  });

  it('enforces per-wallet limits case-insensitively', () => {
    const { ledger } = setup();
    const upper = `0x${'AB'.repeat(20)}`;
    ledger.submit(action('d3', { wallet: upper, quantity: 2 }));
    const result = ledger.submit(action('d3', { wallet: upper.toLowerCase() }));
    expect(result).toMatchObject({ event: { kind: 'failure', reason: 'wallet_limit' } });
  });

  it('is idempotent per clientRef: first write wins and nothing is published twice', () => {
    const { bus, ledger } = setup();
    const first = ledger.submit(action('d1'), 'ref');
    const second = ledger.submit(action('d1', { quantity: 9 }), 'ref');
    expect(second).toMatchObject({ ok: true, duplicate: true });
    if (first.ok && second.ok) expect(second.event).toBe(first.event);
    expect(bus.snapshot('drop:d1').seq).toBe(1);
  });

  it('forgets the oldest clientRefs beyond its capacity', () => {
    const { ledger } = setup({ idempotencyCapacity: 2 });
    ledger.submit(action('d1'), 'a');
    ledger.submit(action('d1'), 'b');
    ledger.submit(action('d1'), 'c');
    expect(ledger.submit(action('d1'), 'a')).toMatchObject({ duplicate: false });
    expect(ledger.submit(action('d1'), 'c')).toMatchObject({ duplicate: true });
  });

  it('simulates reverted transactions without consuming supply', () => {
    const { ledger } = setup({ txFailureRate: 1 });
    const result = ledger.submit(action('d3'));
    expect(result).toMatchObject({
      event: { kind: 'failure', reason: 'tx_reverted', remaining: 5 },
    });
    expect(ledger.remaining('d3')).toBe(5);
  });

  it('rejects unknown drops', () => {
    const { bus, ledger } = setup();
    expect(ledger.submit(action('ghost'))).toMatchObject({ ok: false, code: 'unknown_drop' });
    expect(bus.snapshot('drop:ghost').seq).toBe(0);
  });
});

describe('Simulator', () => {
  function run(seed: number, ticks: number) {
    const bus = new EventBus();
    const random = seededRandom(seed);
    const ledger = new DropLedger({
      catalog: DEMO_CATALOG,
      bus,
      random,
      txFailureRate: 0.05,
      now: () => 0,
      newId: (() => {
        let i = 0;
        return () => `e${i++}`;
      })(),
    });
    const sim = new Simulator({ ledger, catalog: DEMO_CATALOG, random, walletCount: 10 });
    const events = Array.from({ length: ticks }, () => {
      const result = sim.tick();
      if (!result.ok) throw new Error('simulator produced a rejected action');
      return result.event;
    });
    return { events, sim };
  }

  it('is deterministic for a given seed', () => {
    expect(run(7, 200).events).toEqual(run(7, 200).events);
    expect(run(7, 50).events).not.toEqual(run(8, 50).events);
  });

  it('produces a realistic mix of mints, claims and failures', () => {
    const { events } = run(1, 1500);
    const kinds = new Set(events.map((e) => e.kind));
    expect(kinds).toEqual(new Set(['mint', 'claim', 'failure']));
    const reasons = new Set(events.flatMap((e) => (e.kind === 'failure' ? [e.reason] : [])));
    expect(reasons.has('wallet_limit')).toBe(true);
    expect(reasons.has('tx_reverted')).toBe(true);
  });

  it('keeps inter-arrival delays within bounds and starts/stops cleanly', () => {
    vi.useFakeTimers();
    try {
      const { sim } = run(3, 0);
      for (let i = 0; i < 100; i++) {
        const d = sim.nextDelayMs();
        expect(d).toBeGreaterThanOrEqual(30);
        expect(d).toBeLessThanOrEqual(3500);
      }
      sim.start();
      expect(sim.running).toBe(true);
      sim.stop();
      expect(sim.running).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
