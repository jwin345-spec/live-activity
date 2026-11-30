import { useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  emptyChannelState,
  type ActivityEvent,
  type ChannelCounters,
  type ChannelId,
  type DropAction,
} from '@live-activity/shared';
import { DEFAULT_BACKOFF } from '../lib/backoff.js';
import {
  ChannelSession,
  type ConnectionStatus,
  type Notice,
  type PendingItem,
} from '../lib/session.js';
import { browserSocketFactory, defaultSocketUrl, type SocketFactory } from '../lib/socket.js';

export interface UseChannelOptions {
  /** Defaults to ws(s)://<host>/ws. */
  url?: string;
  /** Must be referentially stable (define it at module level); a new one reconnects. */
  createSocket?: SocketFactory;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  staleAfterMs?: number;
  pendingTimeoutMs?: number;
}

export interface UseChannelResult {
  status: ConnectionStatus;
  /** True once a snapshot is applied and no gap is outstanding. */
  synced: boolean;
  /** True while showing last-known data that is waiting for a fresh snapshot. */
  stale: boolean;
  seq: number;
  counters: ChannelCounters;
  remaining: Readonly<Record<string, number>>;
  events: readonly ActivityEvent[];
  pending: readonly PendingItem[];
  notices: readonly Notice[];
  attempt: number;
  nextRetryAt: number | null;
  resyncs: number;
  submit: (action: DropAction) => string;
  resync: () => void;
}

const EMPTY = emptyChannelState();

export function useChannel(channel: ChannelId, options: UseChannelOptions = {}): UseChannelResult {
  const {
    url,
    createSocket = browserSocketFactory,
    backoffBaseMs = DEFAULT_BACKOFF.baseMs,
    backoffMaxMs = DEFAULT_BACKOFF.maxMs,
    staleAfterMs,
    pendingTimeoutMs,
  } = options;

  // One session per (channel, connection settings). Creating it has no side effects; the
  // effect below starts and stops it, which keeps StrictMode's double-invoke harmless.
  const session = useMemo(
    () =>
      new ChannelSession({
        url: url ?? defaultSocketUrl(),
        channel,
        createSocket,
        backoff: { baseMs: backoffBaseMs, maxMs: backoffMaxMs },
        ...(staleAfterMs !== undefined ? { staleAfterMs } : {}),
        ...(pendingTimeoutMs !== undefined ? { pendingTimeoutMs } : {}),
      }),
    [url, channel, createSocket, backoffBaseMs, backoffMaxMs, staleAfterMs, pendingTimeoutMs],
  );

  useEffect(() => {
    session.start();
    return () => session.stop();
  }, [session]);

  const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const channelState = state.view.state ?? EMPTY;

  return {
    status: state.status,
    synced: state.view.phase === 'live',
    stale: state.view.phase === 'resyncing' && state.view.state !== null,
    seq: state.view.seq,
    counters: channelState.counters,
    remaining: channelState.remaining,
    events: channelState.recent,
    pending: state.pending,
    notices: state.notices,
    attempt: state.attempt,
    nextRetryAt: state.nextRetryAt,
    resyncs: state.resyncs,
    submit: session.submit,
    resync: session.resync,
  };
}
