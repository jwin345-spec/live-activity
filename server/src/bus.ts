import {
  channelsForEvent,
  emptyChannelState,
  reduceEvent,
  type ActivityEvent,
  type ChannelId,
  type ChannelState,
} from '@live-activity/shared';

export interface Delivery {
  readonly channel: ChannelId;
  readonly seq: number;
  readonly event: ActivityEvent;
}

export type Listener = (delivery: Delivery) => void;

interface ChannelLog {
  seq: number;
  state: ChannelState;
}

/**
 * In-memory event bus. Each channel keeps a monotonically increasing sequence number and a
 * folded state (via the shared reducer), so a snapshot is always consistent with the deltas
 * that follow it. Delivery is synchronous: by the time publish() returns, every listener has
 * seen the event, which is what lets the server take a snapshot and register a subscriber in
 * the same tick without a race.
 */
export class EventBus {
  private readonly logs = new Map<ChannelId, ChannelLog>();
  private readonly listeners = new Map<ChannelId, Set<Listener>>();

  constructor(private readonly onListenerError: (error: unknown) => void = () => undefined) {}

  publish(event: ActivityEvent): Delivery[] {
    const deliveries: Delivery[] = [];
    for (const channel of channelsForEvent(event)) {
      const log = this.logs.get(channel) ?? { seq: 0, state: emptyChannelState() };
      log.seq += 1;
      log.state = reduceEvent(log.state, event);
      this.logs.set(channel, log);
      deliveries.push({ channel, seq: log.seq, event });
    }
    for (const delivery of deliveries) {
      // Copy so listeners may unsubscribe (or be dropped) while we iterate.
      for (const listener of [...(this.listeners.get(delivery.channel) ?? [])]) {
        try {
          listener(delivery);
        } catch (error) {
          // One broken subscriber must not starve the others or corrupt sequencing.
          this.onListenerError(error);
        }
      }
    }
    return deliveries;
  }

  /** Current state of a channel. Unknown channels read as empty without allocating a log. */
  snapshot(channel: ChannelId): { seq: number; state: ChannelState } {
    const log = this.logs.get(channel);
    return log ? { seq: log.seq, state: log.state } : { seq: 0, state: emptyChannelState() };
  }

  subscribe(channel: ChannelId, listener: Listener): () => void {
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(channel);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(channel);
    };
  }

  listenerCount(channel: ChannelId): number {
    return this.listeners.get(channel)?.size ?? 0;
  }
}
