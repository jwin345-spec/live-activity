import { describe, expect, it } from 'vitest';
import {
  RECENT_LIMIT,
  channelsForEvent,
  emptyChannelState,
  isChannelId,
  parseChannel,
  reduceEvent,
} from '../src/index.js';
import { failure, mint } from './fixtures.js';

describe('reduceEvent', () => {
  it('counts mints, claims and failures and sums only successful quantity', () => {
    let state = emptyChannelState();
    state = reduceEvent(state, mint({ quantity: 3 }));
    state = reduceEvent(state, mint({ kind: 'claim', quantity: 1 }));
    state = reduceEvent(state, failure({ quantity: 5 }));
    expect(state.counters).toEqual({ mints: 1, claims: 1, failures: 1, volume: 4 });
  });

  it('tracks remaining supply per drop from the latest event', () => {
    let state = emptyChannelState();
    state = reduceEvent(state, mint({ dropId: 'a', remaining: 9 }));
    state = reduceEvent(state, mint({ dropId: 'b', remaining: 4 }));
    state = reduceEvent(state, mint({ dropId: 'a', remaining: 7 }));
    expect(state.remaining).toEqual({ a: 7, b: 4 });
  });

  it('keeps recent events newest first and capped', () => {
    let state = emptyChannelState();
    const events = Array.from({ length: RECENT_LIMIT + 5 }, () => mint());
    for (const event of events) state = reduceEvent(state, event);
    expect(state.recent).toHaveLength(RECENT_LIMIT);
    expect(state.recent[0]).toBe(events.at(-1));
    expect(state.counters.mints).toBe(RECENT_LIMIT + 5);
  });

  it('never mutates its input', () => {
    const before = emptyChannelState();
    const frozen = structuredClone(before);
    reduceEvent(before, mint());
    expect(before).toEqual(frozen);
  });
});

describe('channels', () => {
  it('validates channel ids', () => {
    expect(isChannelId('creator:aurora-labs')).toBe(true);
    expect(isChannelId('drop:x1')).toBe(true);
    expect(isChannelId('drop:')).toBe(false);
    expect(isChannelId('wallet:abc')).toBe(false);
    expect(isChannelId('drop:UPPER')).toBe(false);
    expect(isChannelId(`drop:${'a'.repeat(65)}`)).toBe(false);
  });

  it('fans an event out to its creator and drop channels', () => {
    expect(channelsForEvent({ creatorId: 'c1', dropId: 'd1' })).toEqual(['creator:c1', 'drop:d1']);
    expect(parseChannel('drop:d1')).toEqual({ kind: 'drop', id: 'd1' });
  });
});
