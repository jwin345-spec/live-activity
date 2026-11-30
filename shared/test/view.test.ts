import { describe, expect, it } from 'vitest';
import {
  applyDelta,
  applySnapshot,
  beginSync,
  emptyChannelState,
  initialView,
  reduceEvent,
  type ActivityEvent,
  type ChannelState,
  type ChannelView,
} from '../src/index.js';
import { mint } from './fixtures.js';

function liveAt(seq: number, state: ChannelState = emptyChannelState()): ChannelView {
  return applySnapshot(beginSync(initialView('drop:aurora-genesis')), seq, state);
}

describe('channel view state machine', () => {
  it('ignores deltas until the first snapshot arrives', () => {
    const view = beginSync(initialView('drop:aurora-genesis'));
    expect(view.phase).toBe('awaiting_snapshot');
    const result = applyDelta(view, 1, mint());
    expect(result.outcome).toBe('ignored');
    expect(result.view).toBe(view);
  });

  it('applies a snapshot and then contiguous deltas', () => {
    let view = liveAt(10);
    expect(view.phase).toBe('live');
    const a = applyDelta(view, 11, mint());
    const b = applyDelta(a.view, 12, mint({ kind: 'claim' }));
    view = b.view;
    expect([a.outcome, b.outcome]).toEqual(['applied', 'applied']);
    expect(view.seq).toBe(12);
    expect(view.state?.counters).toMatchObject({ mints: 1, claims: 1 });
    expect(view.stats.applied).toBe(2);
  });

  it('ignores duplicate deltas without changing state', () => {
    const event = mint();
    const first = applyDelta(liveAt(4), 5, event);
    const again = applyDelta(first.view, 5, event);
    expect(again.outcome).toBe('duplicate');
    expect(again.view.state).toBe(first.view.state);
    expect(again.view.stats.duplicates).toBe(1);
  });

  it('ignores out-of-order (older) deltas', () => {
    const view = liveAt(20);
    const late = applyDelta(view, 3, mint());
    expect(late.outcome).toBe('duplicate');
    expect(late.view.seq).toBe(20);
    expect(late.view.state?.counters.mints).toBe(0);
  });

  it('detects a gap, stops applying and waits for a snapshot', () => {
    const gap = applyDelta(liveAt(7), 9, mint());
    expect(gap.outcome).toBe('gap');
    expect(gap.view.phase).toBe('resyncing');
    expect(gap.view.seq).toBe(7);
    expect(gap.view.state?.counters.mints).toBe(0);
    expect(gap.view.stats.gaps).toBe(1);

    // Even the "missing" seq is not applied while resyncing: only a snapshot is trusted.
    const meanwhile = applyDelta(gap.view, 8, mint());
    expect(meanwhile.outcome).toBe('ignored');

    const fresh = reduceEvent(reduceEvent(emptyChannelState(), mint()), mint());
    const resynced = applySnapshot(meanwhile.view, 9, fresh);
    expect(resynced.phase).toBe('live');
    expect(resynced.state?.counters.mints).toBe(2);
    expect(applyDelta(resynced, 10, mint()).outcome).toBe('applied');
  });

  it('accepts a snapshot with a lower seq (server restarted): the server wins', () => {
    const view = applySnapshot(liveAt(500), 2, emptyChannelState());
    expect(view.seq).toBe(2);
    expect(applyDelta(view, 3, mint()).outcome).toBe('applied');
  });

  it('keeps stale state visible while re-syncing after a reconnect', () => {
    const live = applyDelta(liveAt(1), 2, mint()).view;
    const reconnecting = beginSync(live);
    expect(reconnecting.phase).toBe('resyncing');
    expect(reconnecting.state?.counters.mints).toBe(1);
  });

  it('converges to the server state when every delta is applied in order', () => {
    const events: ActivityEvent[] = Array.from({ length: 80 }, (_, i) =>
      mint({ kind: i % 3 === 0 ? 'claim' : 'mint', quantity: (i % 3) + 1, remaining: 1000 - i }),
    );
    // Server side: fold everything. Client side: snapshot after 30 events, then deltas, with
    // duplicates thrown in.
    const server = events.reduce(reduceEvent, emptyChannelState());
    const atThirty = events.slice(0, 30).reduce(reduceEvent, emptyChannelState());
    let view = liveAt(30, atThirty);
    for (let seq = 31; seq <= events.length; seq++) {
      view = applyDelta(view, seq, events[seq - 1]!).view;
      if (seq % 7 === 0) view = applyDelta(view, seq - 1, events[seq - 2]!).view;
    }
    expect(view.state).toEqual(server);
  });
});
