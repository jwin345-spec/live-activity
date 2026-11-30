import {
  emptyChannelState,
  reduceEvent,
  type ActivityEvent,
  type ChannelId,
  type ChannelState,
  type ServerMessage,
} from '@live-activity/shared';

let n = 0;

export function wallet(i: number): string {
  return `0x${i.toString(16).padStart(40, '0')}`;
}

export function event(overrides: Partial<ActivityEvent> = {}): ActivityEvent {
  n += 1;
  return {
    id: `evt_${n}`,
    kind: 'mint',
    creatorId: 'aurora-labs',
    dropId: 'aurora-genesis',
    wallet: wallet(n),
    quantity: 1,
    at: 1_700_000_000_000 + n,
    remaining: 500,
    ...overrides,
  } as ActivityEvent;
}

export function stateOf(...events: ActivityEvent[]): ChannelState {
  return events.reduce(reduceEvent, emptyChannelState());
}

export function snapshot(
  channel: ChannelId,
  seq: number,
  state: ChannelState = emptyChannelState(),
): ServerMessage {
  return { type: 'snapshot', channel, seq, state };
}

export function delta(channel: ChannelId, seq: number, e: ActivityEvent = event()): ServerMessage {
  return { type: 'delta', channel, seq, event: e };
}
