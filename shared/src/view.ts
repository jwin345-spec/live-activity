import type { ChannelId } from './channels.js';
import type { ActivityEvent } from './events.js';
import { reduceEvent, type ChannelState } from './state.js';

/**
 * Client-side sync state machine for one channel.
 *
 * - `idle`: not subscribed.
 * - `awaiting_snapshot`: subscribe sent, no baseline yet. Deltas are meaningless without one.
 * - `live`: holding state as of `seq`; a delta applies only when it carries exactly `seq + 1`.
 * - `resyncing`: a gap was seen, or the connection was re-established. The last known state is
 *   kept for display (as stale data) and every delta is ignored until the next snapshot.
 */
export type SyncPhase = 'idle' | 'awaiting_snapshot' | 'live' | 'resyncing';

export interface ChannelView {
  readonly channel: ChannelId;
  readonly phase: SyncPhase;
  readonly seq: number;
  readonly state: ChannelState | null;
  readonly stats: { readonly applied: number; readonly duplicates: number; readonly gaps: number };
}

export type DeltaOutcome = 'applied' | 'duplicate' | 'gap' | 'ignored';

export function initialView(channel: ChannelId): ChannelView {
  return {
    channel,
    phase: 'idle',
    seq: 0,
    state: null,
    stats: { applied: 0, duplicates: 0, gaps: 0 },
  };
}

/** Call when (re)subscribing. Any previous state is kept, but as stale data. */
export function beginSync(view: ChannelView): ChannelView {
  return { ...view, phase: view.state ? 'resyncing' : 'awaiting_snapshot' };
}

/**
 * Snapshots are authoritative and always replace local state, even when their seq is lower
 * than ours. That happens legitimately after a server restart; the server always wins.
 */
export function applySnapshot(view: ChannelView, seq: number, state: ChannelState): ChannelView {
  return { ...view, phase: 'live', seq, state };
}

export function applyDelta(
  view: ChannelView,
  seq: number,
  event: ActivityEvent,
): { view: ChannelView; outcome: DeltaOutcome } {
  if (view.phase !== 'live' || view.state === null) {
    return { view, outcome: 'ignored' };
  }
  if (seq <= view.seq) {
    // A duplicate, or a late delivery of something already folded in by a snapshot.
    return {
      view: { ...view, stats: { ...view.stats, duplicates: view.stats.duplicates + 1 } },
      outcome: 'duplicate',
    };
  }
  if (seq > view.seq + 1) {
    // Something between view.seq and seq was lost. Applying this event would leave the
    // counters silently wrong, so stop applying and ask for a snapshot instead.
    return {
      view: { ...view, phase: 'resyncing', stats: { ...view.stats, gaps: view.stats.gaps + 1 } },
      outcome: 'gap',
    };
  }
  return {
    view: {
      ...view,
      seq,
      state: reduceEvent(view.state, event),
      stats: { ...view.stats, applied: view.stats.applied + 1 },
    },
    outcome: 'applied',
  };
}
