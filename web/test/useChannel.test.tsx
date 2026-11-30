import { StrictMode, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelId, DropAction } from '@live-activity/shared';
import { useChannel, type UseChannelOptions } from '../src/hooks/useChannel.js';
import { delta, event, snapshot, stateOf, wallet } from './fixtures.js';
import { mockSocketFactory, type MockSocket } from './mockSocket.js';

const CH: ChannelId = 'drop:aurora-genesis';
const claim: DropAction = {
  kind: 'mint',
  dropId: 'aurora-genesis',
  wallet: wallet(99),
  quantity: 1,
};

let mock: ReturnType<typeof mockSocketFactory>;

beforeEach(() => {
  vi.useFakeTimers();
  mock = mockSocketFactory();
});

afterEach(() => {
  vi.useRealTimers();
});

function setup(options: UseChannelOptions = {}, channel: ChannelId = CH) {
  const hook = renderHook(
    ({ ch }: { ch: ChannelId }) =>
      useChannel(ch, {
        url: 'ws://test/ws',
        createSocket: mock.factory,
        backoffBaseMs: 100,
        backoffMaxMs: 1_000,
        staleAfterMs: 5_000,
        pendingTimeoutMs: 3_000,
        ...options,
      }),
    { initialProps: { ch: channel } },
  );
  return hook;
}

function latest(): MockSocket {
  const socket = mock.sockets.at(-1);
  if (!socket) throw new Error('no socket created');
  return socket;
}

/** Open the latest socket and answer its subscribe with a snapshot. */
function connectLive(seq = 0, state = stateOf()) {
  act(() => latest().open());
  act(() => latest().receive(snapshot(CH, seq, state)));
}

describe('useChannel: connection and sync', () => {
  it('connects, subscribes on open and goes live on the first snapshot', () => {
    const { result } = setup();
    expect(result.current.status).toBe('connecting');
    expect(latest().url).toBe('ws://test/ws');

    act(() => latest().open());
    expect(result.current.status).toBe('open');
    expect(result.current.synced).toBe(false);
    expect(latest().sentOfType('subscribe')).toEqual([{ type: 'subscribe', channel: CH }]);

    act(() => latest().receive(snapshot(CH, 4, stateOf(event(), event({ kind: 'claim' })))));
    expect(result.current.synced).toBe(true);
    expect(result.current.seq).toBe(4);
    expect(result.current.counters).toMatchObject({ mints: 1, claims: 1 });
  });

  it('applies deltas in order and ignores duplicates and stale ones', () => {
    const { result } = setup();
    connectLive(10);
    const e11 = event();
    act(() => latest().receive(delta(CH, 11, e11)));
    act(() => latest().receive(delta(CH, 11, e11)));
    act(() => latest().receive(delta(CH, 9)));
    act(() =>
      latest().receive(
        delta(CH, 12, event({ kind: 'failure', attempted: 'mint', reason: 'sold_out' } as never)),
      ),
    );
    expect(result.current.seq).toBe(12);
    expect(result.current.counters).toMatchObject({ mints: 1, failures: 1 });
    expect(result.current.events.map((e) => e.id)).toHaveLength(2);
    expect(latest().sentOfType('resync')).toHaveLength(0);
  });

  it('requests a resync on a sequence gap and holds deltas until the snapshot', () => {
    const { result } = setup();
    connectLive(3, stateOf(event()));
    act(() => latest().receive(delta(CH, 5)));
    expect(latest().sentOfType('resync')).toEqual([{ type: 'resync', channel: CH, lastSeq: 3 }]);
    expect(result.current.synced).toBe(false);
    expect(result.current.stale).toBe(true);
    expect(result.current.counters.mints).toBe(1); // last known data still shown

    act(() => latest().receive(delta(CH, 6)));
    expect(result.current.seq).toBe(3);
    expect(latest().sentOfType('resync')).toHaveLength(1); // no resync storm

    act(() => latest().receive(snapshot(CH, 6, stateOf(event(), event(), event()))));
    expect(result.current.synced).toBe(true);
    expect(result.current.stale).toBe(false);
    expect(result.current.counters.mints).toBe(3);
    expect(result.current.resyncs).toBe(1);
  });

  it('ignores frames for other channels and frames that fail validation', () => {
    const { result } = setup();
    connectLive(1);
    act(() => latest().receive(delta('drop:other', 2)));
    act(() => latest().receiveRaw('{"type":"delta","channel":"drop:aurora-genesis","seq":2}'));
    act(() => latest().receiveRaw('not json'));
    act(() => latest().receiveRaw(new ArrayBuffer(4)));
    expect(result.current.seq).toBe(1);
    expect(result.current.synced).toBe(true);
    act(() => latest().receive(delta(CH, 2)));
    expect(result.current.seq).toBe(2);
  });
});

describe('useChannel: reconnects', () => {
  it('reconnects with backoff, resubscribes and keeps stale data meanwhile', () => {
    const { result } = setup();
    connectLive(2, stateOf(event(), event()));
    act(() => latest().drop());
    expect(result.current.status).toBe('reconnecting');
    expect(result.current.attempt).toBe(1);
    expect(result.current.counters.mints).toBe(2);
    expect(mock.sockets).toHaveLength(1);

    // attempt 0 waits between baseMs/2 and baseMs
    act(() => vi.advanceTimersByTime(100));
    expect(mock.sockets).toHaveLength(2);
    act(() => latest().open());
    expect(latest().sentOfType('subscribe')).toHaveLength(1);
    expect(result.current.stale).toBe(true);

    act(() => latest().receive(snapshot(CH, 7, stateOf(event()))));
    expect(result.current.synced).toBe(true);
    expect(result.current.attempt).toBe(0);
    expect(result.current.counters.mints).toBe(1); // the server's snapshot wins
  });

  it('backs off exponentially across consecutive failures', () => {
    const { result } = setup();
    act(() => latest().drop()); // never opened
    act(() => vi.advanceTimersByTime(100));
    act(() => latest().drop());
    expect(result.current.attempt).toBe(2);
    // attempt 1 ceiling is 200ms, floor 100ms
    act(() => vi.advanceTimersByTime(99));
    expect(mock.sockets).toHaveLength(2);
    act(() => vi.advanceTimersByTime(101));
    expect(mock.sockets).toHaveLength(3);
    act(() => latest().drop());
    act(() => vi.advanceTimersByTime(199));
    expect(mock.sockets).toHaveLength(3);
    act(() => vi.advanceTimersByTime(201));
    expect(mock.sockets).toHaveLength(4);
  });

  it('replaces a connection that goes silent past the stale timeout', () => {
    const { result } = setup({ staleAfterMs: 1_000 });
    connectLive(0);
    act(() => vi.advanceTimersByTime(900));
    act(() => latest().receive({ type: 'heartbeat', at: 1 }));
    act(() => vi.advanceTimersByTime(900));
    expect(mock.sockets).toHaveLength(1); // heartbeat reset the timer

    act(() => vi.advanceTimersByTime(200));
    expect(mock.sockets[0]!.closedWith).toEqual({ code: 4000, reason: 'heartbeat timeout' });
    expect(result.current.status).toBe('reconnecting');
    act(() => vi.advanceTimersByTime(100));
    expect(mock.sockets).toHaveLength(2);
  });

  it('derives the stale timeout from the server hello when not configured', () => {
    const { result } = renderHook(() =>
      useChannel(CH, { url: 'ws://test/ws', createSocket: mock.factory, backoffBaseMs: 100 }),
    );
    act(() => latest().open());
    act(() => latest().receive({ type: 'hello', protocol: 1, heartbeatMs: 400 }));
    act(() => vi.advanceTimersByTime(999));
    expect(result.current.status).toBe('open');
    act(() => vi.advanceTimersByTime(2));
    expect(result.current.status).toBe('reconnecting');
  });

  it('ignores late events from a socket it already replaced', () => {
    const { result } = setup();
    connectLive(1);
    const old = latest();
    const onmessage = old.onmessage;
    act(() => old.drop());
    act(() => vi.advanceTimersByTime(100));
    act(() => onmessage?.({ data: JSON.stringify(delta(CH, 2)) }));
    expect(result.current.seq).toBe(1);
  });

  it('closes the socket and stops retrying on unmount', () => {
    const { unmount } = setup();
    connectLive(0);
    const socket = latest();
    unmount();
    expect(socket.closedWith?.code).toBe(1000);
    act(() => vi.advanceTimersByTime(60_000));
    expect(mock.sockets).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('switches channels by replacing the session', () => {
    const { rerender, result } = setup();
    connectLive(5);
    const first = latest();
    rerender({ ch: 'creator:aurora-labs' });
    expect(first.closedWith?.code).toBe(1000);
    act(() => latest().open());
    expect(latest().sentOfType('subscribe')).toEqual([
      { type: 'subscribe', channel: 'creator:aurora-labs' },
    ]);
    expect(result.current.seq).toBe(0);
  });

  it('keeps exactly one live socket under StrictMode double effects', () => {
    renderHook(() => useChannel(CH, { url: 'ws://test/ws', createSocket: mock.factory }), {
      wrapper: ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>,
    });
    const open = mock.sockets.filter((s) => s.closedWith === null);
    expect(open).toHaveLength(1);
  });
});

describe('useChannel: optimistic actions', () => {
  it('shows a pending item until the confirmed event arrives, and the server wins', () => {
    const { result } = setup();
    connectLive(0);
    let ref = '';
    act(() => {
      ref = result.current.submit(claim);
    });
    expect(result.current.pending.map((p) => p.clientRef)).toEqual([ref]);
    expect(latest().sentOfType('action')).toEqual([
      { type: 'action', clientRef: ref, action: claim },
    ]);

    // We hoped for a mint; the server says it failed. The failure is what gets shown.
    const confirmed = event({
      kind: 'failure',
      attempted: 'mint',
      reason: 'sold_out',
      clientRef: ref,
    } as never);
    act(() => latest().receive(delta(CH, 1, confirmed)));
    expect(result.current.pending).toHaveLength(0);
    expect(result.current.events[0]).toEqual(confirmed);
    expect(result.current.counters).toMatchObject({ mints: 0, failures: 1 });
    // The ack that follows is a no-op.
    act(() =>
      latest().receive({ type: 'ack', clientRef: ref, eventId: confirmed.id, duplicate: false }),
    );
    expect(result.current.notices).toHaveLength(0);
  });

  it('clears pending on ack when the event belongs to another channel', () => {
    const { result } = setup();
    connectLive(0);
    let ref = '';
    act(() => {
      ref = result.current.submit({ ...claim, dropId: 'kiln-ceramics' });
    });
    act(() => latest().receive({ type: 'ack', clientRef: ref, eventId: 'e', duplicate: false }));
    expect(result.current.pending).toHaveLength(0);
  });

  it('queues actions while offline and sends them once live again', () => {
    const { result } = setup();
    let ref = '';
    act(() => {
      ref = result.current.submit(claim);
    });
    expect(result.current.pending).toHaveLength(1);
    act(() => latest().open());
    expect(latest().sentOfType('action')).toHaveLength(0); // not before the snapshot
    act(() => latest().receive(snapshot(CH, 0)));
    expect(
      latest()
        .sentOfType('action')
        .map((m) => m.clientRef),
    ).toEqual([ref]);
  });

  it('resends unconfirmed actions after a reconnect, unless the snapshot already has them', () => {
    const { result } = setup();
    connectLive(0);
    let lost = '';
    let landed = '';
    act(() => {
      lost = result.current.submit(claim);
      landed = result.current.submit({ ...claim, quantity: 2 });
    });
    act(() => latest().drop());
    act(() => vi.advanceTimersByTime(100));
    act(() => latest().open());
    act(() => latest().receive(snapshot(CH, 1, stateOf(event({ clientRef: landed })))));

    expect(result.current.pending.map((p) => p.clientRef)).toEqual([lost]);
    expect(
      latest()
        .sentOfType('action')
        .map((m) => m.clientRef),
    ).toEqual([lost]);

    // A resync on the same socket must not send it a second time.
    act(() => latest().receive(delta(CH, 3)));
    act(() => latest().receive(snapshot(CH, 3, stateOf(event({ clientRef: landed })))));
    expect(latest().sentOfType('action')).toHaveLength(1);
  });

  it('drops a rejected action and surfaces a notice', () => {
    const { result } = setup();
    connectLive(0);
    let ref = '';
    act(() => {
      ref = result.current.submit({ ...claim, dropId: 'ghost' });
    });
    act(() =>
      latest().receive({ type: 'rejected', clientRef: ref, code: 'unknown_drop', message: 'nope' }),
    );
    expect(result.current.pending).toHaveLength(0);
    expect(result.current.notices).toMatchObject([{ clientRef: ref, kind: 'rejected' }]);
  });

  it('times out actions the server never confirms', () => {
    const { result } = setup({ pendingTimeoutMs: 2_000 });
    connectLive(0);
    act(() => {
      result.current.submit(claim);
    });
    act(() => vi.advanceTimersByTime(1_999));
    expect(result.current.pending).toHaveLength(1);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.pending).toHaveLength(0);
    expect(result.current.notices[0]?.kind).toBe('timeout');
  });
});
