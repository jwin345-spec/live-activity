import { describe, expect, it } from 'vitest';
import { parseClientMessage, parseServerMessage } from '../src/index.js';
import { wallet } from './fixtures.js';

const action = { kind: 'mint', dropId: 'aurora-genesis', wallet: wallet(1), quantity: 2 };

describe('client message validation', () => {
  it('accepts well-formed messages', () => {
    expect(parseClientMessage(JSON.stringify({ type: 'subscribe', channel: 'drop:a' })).ok).toBe(
      true,
    );
    const parsed = parseClientMessage(JSON.stringify({ type: 'action', clientRef: 'r-1', action }));
    expect(parsed).toEqual({ ok: true, value: { type: 'action', clientRef: 'r-1', action } });
  });

  it('reports bad JSON separately from schema errors', () => {
    expect(parseClientMessage('{nope')).toEqual({ ok: false, error: 'bad_json' });
    const result = parseClientMessage(JSON.stringify({ type: 'subscribe', channel: 'x:y' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('channel');
  });

  it.each([
    ['unknown type', { type: 'publish', channel: 'drop:a' }],
    ['extra field', { type: 'subscribe', channel: 'drop:a', admin: true }],
    ['zero quantity', { type: 'action', clientRef: 'r', action: { ...action, quantity: 0 } }],
    ['huge quantity', { type: 'action', clientRef: 'r', action: { ...action, quantity: 11 } }],
    ['bad wallet', { type: 'action', clientRef: 'r', action: { ...action, wallet: '0x12' } }],
    ['bad clientRef', { type: 'action', clientRef: 'a b', action }],
    ['negative seq', { type: 'resync', channel: 'drop:a', lastSeq: -1 }],
  ])('rejects %s', (_name, message) => {
    expect(parseClientMessage(JSON.stringify(message)).ok).toBe(false);
  });
});

describe('server message validation', () => {
  it('rejects a delta with seq 0 and a failure event without a reason', () => {
    const event = {
      id: 'e1',
      kind: 'failure',
      attempted: 'mint',
      creatorId: 'c',
      dropId: 'd',
      wallet: wallet(2),
      quantity: 1,
      at: 1,
      remaining: 0,
    };
    expect(
      parseServerMessage(
        JSON.stringify({
          type: 'delta',
          channel: 'drop:d',
          seq: 1,
          event: { ...event, reason: 'sold_out' },
        }),
      ).ok,
    ).toBe(true);
    expect(
      parseServerMessage(JSON.stringify({ type: 'delta', channel: 'drop:d', seq: 1, event })).ok,
    ).toBe(false);
    expect(
      parseServerMessage(
        JSON.stringify({
          type: 'delta',
          channel: 'drop:d',
          seq: 0,
          event: { ...event, reason: 'sold_out' },
        }),
      ).ok,
    ).toBe(false);
  });
});
