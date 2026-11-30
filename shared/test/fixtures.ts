import type { ActivityEvent } from '../src/index.js';

let n = 0;

export function wallet(i: number): string {
  return `0x${i.toString(16).padStart(40, '0')}`;
}

export function mint(overrides: Partial<ActivityEvent> = {}): ActivityEvent {
  n += 1;
  return {
    id: `evt_${n}`,
    kind: 'mint',
    creatorId: 'aurora-labs',
    dropId: 'aurora-genesis',
    wallet: wallet(n),
    quantity: 1,
    at: 1_700_000_000_000 + n,
    remaining: 100 - n,
    ...overrides,
  } as ActivityEvent;
}

export function failure(overrides: Partial<ActivityEvent> = {}): ActivityEvent {
  return mint({ kind: 'failure', attempted: 'mint', reason: 'sold_out', ...overrides } as never);
}
