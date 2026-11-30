import { z } from 'zod';
import { activityEventSchema, type ActivityEvent } from './events.js';

/** How many recent events a channel snapshot carries. Older events only live in counters. */
export const RECENT_LIMIT = 50;

export const channelCountersSchema = z.strictObject({
  mints: z.number().int().nonnegative(),
  claims: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
  /** Tokens successfully minted or claimed (sum of quantities). */
  volume: z.number().int().nonnegative(),
});

export const channelStateSchema = z.strictObject({
  counters: channelCountersSchema,
  /** Remaining supply per drop, as of the latest event seen for that drop. */
  remaining: z.record(z.string(), z.number().int().nonnegative()),
  /** Newest first, at most RECENT_LIMIT entries. */
  recent: z.array(activityEventSchema).max(RECENT_LIMIT),
});

export type ChannelCounters = z.infer<typeof channelCountersSchema>;
export type ChannelState = z.infer<typeof channelStateSchema>;

export function emptyChannelState(): ChannelState {
  return { counters: { mints: 0, claims: 0, failures: 0, volume: 0 }, remaining: {}, recent: [] };
}

/**
 * Folds one event into a channel's state. Pure and immutable: the server uses it to keep the
 * authoritative state and the client uses the very same function to apply deltas, so a client
 * that applied every delta in order holds exactly what a fresh snapshot would contain.
 */
export function reduceEvent(state: ChannelState, event: ActivityEvent): ChannelState {
  const counters = { ...state.counters };
  switch (event.kind) {
    case 'mint':
      counters.mints += 1;
      counters.volume += event.quantity;
      break;
    case 'claim':
      counters.claims += 1;
      counters.volume += event.quantity;
      break;
    case 'failure':
      counters.failures += 1;
      break;
  }
  const recent = [event, ...state.recent];
  if (recent.length > RECENT_LIMIT) recent.length = RECENT_LIMIT;
  return {
    counters,
    remaining: { ...state.remaining, [event.dropId]: event.remaining },
    recent,
  };
}
