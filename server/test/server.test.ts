import type { Socket } from 'node:net';
import type { ClientOptions } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { reduceEvent } from '@live-activity/shared';
import { CLOSE_POLICY_VIOLATION } from '../src/server.js';
import { action, delay, eventually, startTestServer, TestClient, wallet } from './helpers.js';

type Harness = Awaited<ReturnType<typeof startTestServer>>;
const cleanups: (() => Promise<void> | void)[] = [];

async function harness(overrides: Parameters<typeof startTestServer>[0] = {}): Promise<Harness> {
  const h = await startTestServer(overrides);
  cleanups.push(() => h.server.close());
  return h;
}

async function client(h: Harness, options?: ClientOptions) {
  const c = await TestClient.connect(h.server.url, options);
  cleanups.push(() => c.ws.terminate());
  return c;
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

describe('subscribe and snapshot', () => {
  it('greets with hello, then answers subscribe with an empty seq-0 snapshot', async () => {
    const h = await harness({ heartbeatIntervalMs: 5_000 });
    const c = await client(h);
    expect(c.messages[0]).toEqual({ type: 'hello', protocol: 1, heartbeatMs: 5_000 });
    const snap = await c.subscribe('drop:d1');
    expect(snap.seq).toBe(0);
    expect(snap.state.counters).toEqual({ mints: 0, claims: 0, failures: 0, volume: 0 });
  });

  it('snapshot reflects earlier events and deltas continue at seq + 1', async () => {
    const h = await harness();
    h.ledger.submit(action('d1'));
    h.ledger.submit(action('d1', { quantity: 3 }));
    const c = await client(h);
    const snap = await c.subscribe('drop:d1');
    expect(snap.seq).toBe(2);
    expect(snap.state.counters.volume).toBe(4);

    h.ledger.submit(action('d1'));
    const delta = await c.next('delta');
    expect(delta.seq).toBe(3);
  });

  it('re-subscribing is idempotent and simply returns a fresh snapshot', async () => {
    const h = await harness();
    const c = await client(h);
    await c.subscribe('drop:d1');
    h.ledger.submit(action('d1'));
    const again = await c.subscribe('drop:d1');
    expect(again.seq).toBe(1);
    expect(h.server.stats().channels).toBe(1);
    h.ledger.submit(action('d1'));
    await c.next((m) => m.type === 'delta' && m.seq === 2);
    // Exactly one delta per event even though subscribe was sent twice.
    await delay(30);
    expect(c.deltas('drop:d1').filter((d) => d.seq === 2)).toHaveLength(1);
  });
});

describe('fan-out', () => {
  it('delivers to every subscriber of a channel and to no one else', async () => {
    const h = await harness();
    const [a, b, other] = await Promise.all([client(h), client(h), client(h)]);
    await a.subscribe('drop:d1');
    await b.subscribe('drop:d1');
    await other.subscribe('drop:d2');

    h.ledger.submit(action('d1'));
    const [da, db] = await Promise.all([a.next('delta'), b.next('delta')]);
    expect(da.event.id).toBe(db.event.id);
    await delay(30);
    expect(other.deltas()).toHaveLength(0);
  });

  it('gives creator channels their own independent sequence', async () => {
    const h = await harness();
    const c = await client(h);
    await c.subscribe('creator:c1');
    await c.subscribe('drop:d2');
    h.ledger.submit(action('d1'));
    h.ledger.submit(action('d2'));
    h.ledger.submit(action('d1'));
    await eventually(() => c.deltas().length === 4);
    expect(c.deltas('creator:c1').map((d) => [d.seq, d.event.dropId])).toEqual([
      [1, 'd1'],
      [2, 'd2'],
      [3, 'd1'],
    ]);
    expect(c.deltas('drop:d2').map((d) => d.seq)).toEqual([1]);
  });

  it('stops delivering after unsubscribe and frees the channel', async () => {
    const h = await harness();
    const c = await client(h);
    await c.subscribe('drop:d1');
    c.send({ type: 'unsubscribe', channel: 'drop:d1' });
    await c.next('unsubscribed');
    expect(h.server.stats().channels).toBe(0);
    expect(h.bus.listenerCount('drop:d1')).toBe(0);
    h.ledger.submit(action('d1'));
    await delay(30);
    expect(c.deltas()).toHaveLength(0);
  });
});

describe('resync', () => {
  it('returns a snapshot equal to what the client built from deltas', async () => {
    const h = await harness();
    const c = await client(h);
    const snap = await c.subscribe('drop:d1');
    for (let i = 0; i < 10; i++) h.ledger.submit(action('d1', { wallet: wallet(i) }));
    await eventually(() => c.deltas().length === 10);
    const local = c.deltas().reduce((state, d) => reduceEvent(state, d.event), snap.state);

    c.send({ type: 'resync', channel: 'drop:d1', lastSeq: 7 });
    const fresh = await c.next((m) => m.type === 'snapshot' && m.seq === 10);
    if (fresh.type !== 'snapshot') throw new Error('expected a snapshot');
    expect(fresh.state).toEqual(local);
  });

  it('refuses to resync a channel the client is not subscribed to', async () => {
    const h = await harness();
    const c = await client(h);
    c.send({ type: 'resync', channel: 'drop:d1' });
    const error = await c.next('error');
    expect(error.code).toBe('not_subscribed');
  });

  it('a reconnecting client picks up from a fresh snapshot', async () => {
    const h = await harness();
    const first = await client(h);
    await first.subscribe('drop:d1');
    h.ledger.submit(action('d1'));
    await first.next('delta');
    first.close();
    await first.closed;

    h.ledger.submit(action('d1')); // happens while the client is away
    const second = await client(h);
    const snap = await second.subscribe('drop:d1');
    expect(snap.seq).toBe(2);
    expect(snap.state.recent).toHaveLength(2);
  });
});

describe('actions', () => {
  it('publishes the confirmed event before acking, and dedupes by clientRef', async () => {
    const h = await harness();
    const c = await client(h);
    await c.subscribe('drop:d1');
    c.send({ type: 'action', clientRef: 'ref-1', action: action('d1') });
    const ack = await c.next('ack');
    const order = c.messages.map((m) => m.type);
    expect(order.indexOf('delta')).toBeLessThan(order.indexOf('ack'));
    const delta = c.deltas()[0]!;
    expect(delta.event.clientRef).toBe('ref-1');
    expect(ack).toMatchObject({ clientRef: 'ref-1', eventId: delta.event.id, duplicate: false });

    c.send({ type: 'action', clientRef: 'ref-1', action: action('d1') });
    const retry = await c.next('ack');
    expect(retry).toMatchObject({ eventId: delta.event.id, duplicate: true });
    expect(c.deltas()).toHaveLength(1);
    expect(h.bus.snapshot('drop:d1').seq).toBe(1);
  });

  it('turns an over-limit action into a failure event, not an error', async () => {
    const h = await harness();
    const c = await client(h);
    await c.subscribe('drop:d3');
    c.send({ type: 'action', clientRef: 'big', action: action('d3', { quantity: 3 }) });
    const delta = await c.next('delta');
    expect(delta.event).toMatchObject({ kind: 'failure', reason: 'wallet_limit', remaining: 5 });
  });

  it('rejects actions on unknown drops without publishing anything', async () => {
    const h = await harness();
    const c = await client(h);
    c.send({ type: 'action', clientRef: 'x', action: action('nope') });
    const rejected = await c.next('rejected');
    expect(rejected).toMatchObject({ clientRef: 'x', code: 'unknown_drop' });
  });
});

describe('validation', () => {
  it('answers bad frames with errors and keeps the connection usable', async () => {
    const h = await harness();
    const c = await client(h);
    c.send('{not json');
    expect((await c.next('error')).code).toBe('bad_json');
    c.send({ type: 'subscribe', channel: 'wallet:0x1' } as never);
    expect((await c.next('error')).code).toBe('invalid_message');
    c.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    expect((await c.next('error')).code).toBe('invalid_message');
    const snap = await c.subscribe('drop:d1');
    expect(snap.seq).toBe(0);
  });

  it('closes connections that keep sending garbage', async () => {
    const h = await harness({ maxInvalidMessages: 3 });
    const c = await client(h);
    for (let i = 0; i < 5; i++) c.send('garbage');
    expect(await c.closed).toBe(CLOSE_POLICY_VIOLATION);
  });

  it('caps subscriptions per connection', async () => {
    const h = await harness({ maxSubscriptionsPerClient: 2 });
    const c = await client(h);
    await c.subscribe('drop:d1');
    await c.subscribe('drop:d2');
    c.send({ type: 'subscribe', channel: 'drop:d3' });
    expect((await c.next('error')).code).toBe('too_many_subscriptions');
  });

  it('enforces the max payload size', async () => {
    const h = await harness({ maxPayloadBytes: 1024 });
    const c = await client(h);
    c.send('x'.repeat(4096));
    expect(await c.closed).toBe(1009);
  });
});

describe('liveness and backpressure', () => {
  it('terminates clients that stop answering pings, and keeps healthy ones', async () => {
    const h = await harness({ heartbeatIntervalMs: 60 });
    const healthy = await client(h);
    const zombie = await client(h, { autoPong: false });
    await zombie.closed;
    expect(h.server.stats().deadClientsTerminated).toBe(1);
    await delay(200);
    expect(healthy.closeCode).toBeNull();
    expect(healthy.messages.some((m) => m.type === 'heartbeat')).toBe(true);
    expect(h.server.stats().clients).toBe(1);
  });

  it('drops a client that stops reading, without affecting fast clients', async () => {
    const h = await harness({ maxBufferedBytes: 64 * 1024 });
    const fast = await client(h);
    const slow = await client(h);
    await fast.subscribe('drop:d1');
    await slow.subscribe('drop:d1');
    // Stop reading on the slow client: the kernel buffers fill up, then ws starts buffering.
    (slow.ws as unknown as { _socket: Socket })._socket.pause();

    let published = 0;
    for (let batch = 0; batch < 500 && h.server.stats().slowClientsDropped === 0; batch++) {
      for (let i = 0; i < 200; i++) {
        h.ledger.submit(action('d1', { wallet: wallet(published++) }));
      }
      await delay(2);
    }
    expect(h.server.stats().slowClientsDropped).toBe(1);
    expect(h.server.stats().clients).toBe(1);

    // The fast client keeps receiving a gap-free stream.
    h.ledger.submit(action('d1'));
    published++;
    await eventually(() => fast.deltas().length === published, 10_000);
    const seqs = fast.deltas().map((d) => d.seq);
    expect(seqs.every((seq, i) => seq === i + 1)).toBe(true);
    expect(fast.closeCode).toBeNull();
  });
});

describe('http', () => {
  it('serves a health check', async () => {
    const h = await harness();
    await client(h);
    const res = await fetch(`http://127.0.0.1:${h.server.port}/healthz`);
    expect(await res.json()).toEqual({ ok: true, clients: 1 });
    expect((await fetch(`http://127.0.0.1:${h.server.port}/nope`)).status).toBe(404);
  });

  it('close() disconnects every client', async () => {
    const h = await startTestServer();
    const c = await TestClient.connect(h.server.url);
    await h.server.close();
    await c.closed;
    expect(c.closeCode).not.toBeNull();
  });
});
