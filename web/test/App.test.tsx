import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ChannelId, ClientMessage } from '@live-activity/shared';
import { App } from '../src/App.js';
import { describeStatus } from '../src/components/ConnectionBadge.js';
import { delta, event, snapshot, stateOf } from './fixtures.js';
import { mockSocketFactory } from './mockSocket.js';

const CH: ChannelId = 'drop:aurora-genesis';

function renderApp() {
  const mock = mockSocketFactory();
  render(
    <App
      initialChannel={CH}
      channelOptions={{ url: 'ws://test/ws', createSocket: mock.factory, staleAfterMs: 60_000 }}
    />,
  );
  const socket = () => mock.sockets.at(-1)!;
  return { mock, socket };
}

describe('App', () => {
  it('renders counters, supply and the feed from a snapshot', () => {
    const { socket } = renderApp();
    expect(screen.getByRole('status')).toHaveTextContent('Connecting');
    act(() => socket().open());
    expect(screen.getByRole('status')).toHaveTextContent('Syncing');
    act(() =>
      socket().receive(
        snapshot(CH, 3, stateOf(event({ quantity: 2, remaining: 775 }), event({ remaining: 774 }))),
      ),
    );
    expect(screen.getByRole('status')).toHaveTextContent('Live');
    expect(screen.getByTestId('counter-Mints')).toHaveTextContent('2');
    expect(screen.getByTestId('counter-Tokens out')).toHaveTextContent('3');
    expect(screen.getByLabelText('Supply')).toHaveTextContent('774 / 777');
    expect(screen.getAllByTestId('feed-item')).toHaveLength(2);
  });

  it('shows an optimistic item, then replaces it with the confirmed event', () => {
    const { socket } = renderApp();
    act(() => socket().open());
    act(() => socket().receive(snapshot(CH, 0)));

    fireEvent.click(screen.getByRole('button', { name: /Mint 1/ }));
    expect(screen.getByTestId('pending-item')).toHaveTextContent('waiting for server');
    const sent = socket().sent.find(
      (m): m is Extract<ClientMessage, { type: 'action' }> => m.type === 'action',
    );
    expect(sent?.action).toMatchObject({ kind: 'mint', dropId: 'aurora-genesis', quantity: 1 });

    act(() =>
      socket().receive(
        delta(
          CH,
          1,
          event({ clientRef: sent!.clientRef, wallet: sent!.action.wallet, remaining: 776 }),
        ),
      ),
    );
    expect(screen.queryByTestId('pending-item')).toBeNull();
    const item = screen.getByTestId('feed-item');
    expect(within(item).getByText(/You/)).toBeInTheDocument();
    expect(item).toHaveTextContent('minted 1');
  });

  it('warns while showing stale data during a resync', () => {
    const { socket } = renderApp();
    act(() => socket().open());
    act(() => socket().receive(snapshot(CH, 1, stateOf(event()))));
    act(() => socket().receive(delta(CH, 3)));
    expect(screen.getByRole('alert')).toHaveTextContent('Resyncing');
  });
});

describe('describeStatus', () => {
  it('labels each connection state', () => {
    expect(describeStatus('open', true, null)).toEqual({ tone: 'ok', label: 'Live' });
    expect(describeStatus('reconnecting', false, 3).label).toBe('Reconnecting in 3s');
    expect(describeStatus('reconnecting', false, 0).label).toBe('Reconnecting');
    expect(describeStatus('closed', false, null).tone).toBe('idle');
  });
});
