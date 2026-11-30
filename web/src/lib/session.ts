import {
  applyDelta,
  applySnapshot,
  beginSync,
  initialView,
  parseServerMessage,
  type ActivityEvent,
  type ChannelId,
  type ChannelView,
  type ClientMessage,
  type DropAction,
  type ServerMessage,
} from '@live-activity/shared';
import { backoffDelay, DEFAULT_BACKOFF, type BackoffOptions } from './backoff.js';
import { SOCKET_OPEN, type SocketFactory, type SocketLike } from './socket.js';

export type ConnectionStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface PendingItem {
  readonly clientRef: string;
  readonly action: DropAction;
  readonly submittedAt: number;
}

export interface Notice {
  readonly clientRef: string;
  readonly kind: 'rejected' | 'timeout';
  readonly message: string;
  readonly at: number;
}

export interface SessionState {
  readonly status: ConnectionStatus;
  readonly view: ChannelView;
  /** Optimistic actions the server has not confirmed yet, oldest first. */
  readonly pending: readonly PendingItem[];
  /** Recent actions that ended without an event (rejected or timed out), newest first. */
  readonly notices: readonly Notice[];
  /** Consecutive failed connection attempts. Reset once a snapshot arrives. */
  readonly attempt: number;
  readonly nextRetryAt: number | null;
  readonly resyncs: number;
  readonly invalidFrames: number;
}

export interface SessionOptions {
  readonly url: string;
  readonly channel: ChannelId;
  readonly createSocket: SocketFactory;
  readonly backoff?: BackoffOptions;
  readonly random?: () => number;
  /**
   * Silence (no frame at all, heartbeats included) after which the connection is presumed dead
   * and replaced. Defaults to 2.5x the heartbeat interval announced by the server's hello.
   */
  readonly staleAfterMs?: number;
  readonly pendingTimeoutMs?: number;
  readonly now?: () => number;
  readonly newClientRef?: () => string;
}

const FALLBACK_STALE_MS = 30_000;
const MAX_NOTICES = 5;
const CLOSE_STALE = 4000;

let refCounter = 0;
function defaultClientRef(): string {
  refCounter += 1;
  const random = Math.floor(Math.random() * 2 ** 32).toString(36);
  return `c${Date.now().toString(36)}-${refCounter.toString(36)}-${random}`;
}

/**
 * Owns one channel subscription end to end: the socket, reconnects with backoff, the
 * snapshot-plus-delta sync state machine, and optimistic actions. It is framework-agnostic;
 * the React hook is a thin useSyncExternalStore wrapper around it.
 */
export class ChannelSession {
  private state: SessionState;
  private socket: SocketLike | null = null;
  /** Incremented per socket; lets us tell whether a pending action went out on this one. */
  private generation = 0;
  private readonly sentOn = new Map<string, number>();
  private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private staleTimer: ReturnType<typeof setTimeout> | null = null;
  private staleAfterMs: number;
  private readonly listeners = new Set<() => void>();
  private started = false;

  private readonly backoff: BackoffOptions;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly pendingTimeoutMs: number;
  private readonly newClientRef: () => string;

  constructor(private readonly options: SessionOptions) {
    this.backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    this.pendingTimeoutMs = options.pendingTimeoutMs ?? 15_000;
    this.newClientRef = options.newClientRef ?? defaultClientRef;
    this.staleAfterMs = options.staleAfterMs ?? FALLBACK_STALE_MS;
    this.state = {
      status: 'idle',
      view: initialView(options.channel),
      pending: [],
      notices: [],
      attempt: 0,
      nextRetryAt: null,
      resyncs: 0,
      invalidFrames: 0,
    };
  }

  // ------------------------------------------------------------ external store API

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): SessionState => this.state;

  private update(patch: Partial<SessionState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  // ------------------------------------------------------------ lifecycle

  start(): void {
    if (this.started) return;
    this.started = true;
    this.update({ attempt: 0, nextRetryAt: null });
    this.connect();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.clearTimer('retry');
    this.clearTimer('stale');
    this.dropSocket(1000, 'client stopped');
    for (const timer of this.pendingTimers.values()) clearTimeout(timer);
    this.pendingTimers.clear();
    this.sentOn.clear();
    this.update({ status: 'closed', nextRetryAt: null, pending: [] });
  }

  /** Ask the server for a fresh snapshot (also used automatically on a sequence gap). */
  readonly resync = (): void => {
    if (!this.isOpen()) return;
    this.update({ view: beginSync(this.state.view), resyncs: this.state.resyncs + 1 });
    this.send({ type: 'resync', channel: this.options.channel, lastSeq: this.state.view.seq });
  };

  /**
   * Record an optimistic action and send it (now, or as soon as the channel is live again).
   * The pending item disappears when the server's word arrives: the confirmed event (which
   * may be a failure, not what we hoped for), an ack, a rejection, or the timeout.
   */
  readonly submit = (action: DropAction): string => {
    const clientRef = this.newClientRef();
    const item: PendingItem = { clientRef, action, submittedAt: this.now() };
    this.update({ pending: [...this.state.pending, item] });
    this.pendingTimers.set(
      clientRef,
      setTimeout(() => {
        if (this.removePending(clientRef)) {
          this.addNotice({
            clientRef,
            kind: 'timeout',
            message: 'No confirmation from the server in time.',
            at: this.now(),
          });
        }
      }, this.pendingTimeoutMs),
    );
    if (this.isOpen() && this.state.view.phase === 'live') this.sendAction(item);
    return clientRef;
  };

  // ------------------------------------------------------------ connection

  private connect(): void {
    this.retryTimer = null;
    const hadState = this.state.view.state !== null || this.state.attempt > 0;
    this.update({ status: hadState ? 'reconnecting' : 'connecting', nextRetryAt: null });

    const socket = this.options.createSocket(this.options.url);
    this.socket = socket;
    this.generation += 1;
    socket.onopen = () => this.onOpen(socket);
    socket.onmessage = (event) => this.onFrame(socket, event.data);
    socket.onclose = () => this.onDisconnect(socket);
    socket.onerror = () => this.onDisconnect(socket);
    // Also guards the handshake: a connect that hangs counts as stale.
    this.armStaleTimer();
  }

  private onOpen(socket: SocketLike): void {
    if (socket !== this.socket) return;
    this.update({ status: 'open', view: beginSync(this.state.view) });
    this.send({ type: 'subscribe', channel: this.options.channel });
    this.armStaleTimer();
  }

  private onDisconnect(socket: SocketLike): void {
    if (socket !== this.socket) return; // a socket we already gave up on
    this.dropSocket();
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (!this.started) return;
    this.clearTimer('stale');
    const attempt = this.state.attempt;
    const delay = backoffDelay(attempt, this.backoff, this.random);
    this.update({
      status: 'reconnecting',
      attempt: attempt + 1,
      nextRetryAt: this.now() + delay,
    });
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  /** Detach first so late events from the old socket can never touch the new state. */
  private dropSocket(code?: number, reason?: string): void {
    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close(code, reason);
    } catch {
      // Closing a socket that never opened can throw in some environments; it is gone anyway.
    }
  }

  private armStaleTimer(): void {
    this.clearTimer('stale');
    if (!this.started) return;
    this.staleTimer = setTimeout(() => {
      this.staleTimer = null;
      this.dropSocket(CLOSE_STALE, 'heartbeat timeout');
      this.scheduleReconnect();
    }, this.staleAfterMs);
  }

  private clearTimer(which: 'retry' | 'stale'): void {
    const timer = which === 'retry' ? this.retryTimer : this.staleTimer;
    if (timer) clearTimeout(timer);
    if (which === 'retry') this.retryTimer = null;
    else this.staleTimer = null;
  }

  private isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === SOCKET_OPEN;
  }

  private send(message: ClientMessage): void {
    if (this.isOpen()) this.socket?.send(JSON.stringify(message));
  }

  // ------------------------------------------------------------ inbound frames

  private onFrame(socket: SocketLike, data: unknown): void {
    if (socket !== this.socket) return;
    this.armStaleTimer();
    if (typeof data !== 'string') {
      this.update({ invalidFrames: this.state.invalidFrames + 1 });
      return;
    }
    const parsed = parseServerMessage(data);
    if (!parsed.ok) {
      // Never let a malformed frame corrupt state; count it and move on.
      this.update({ invalidFrames: this.state.invalidFrames + 1 });
      return;
    }
    this.onMessage(parsed.value);
  }

  private onMessage(message: ServerMessage): void {
    switch (message.type) {
      case 'hello':
        if (this.options.staleAfterMs === undefined) {
          this.staleAfterMs = Math.round(message.heartbeatMs * 2.5);
          this.armStaleTimer();
        }
        return;
      case 'snapshot': {
        if (message.channel !== this.options.channel) return;
        const view = applySnapshot(this.state.view, message.seq, message.state);
        this.update({ view, attempt: 0 });
        // Anything the snapshot already contains is confirmed; whatever is left and has not
        // gone out on this socket is (re)sent. The server dedupes by clientRef.
        this.reconcile(message.state.recent);
        this.flushPending();
        return;
      }
      case 'delta': {
        if (message.channel !== this.options.channel) return;
        const { view, outcome } = applyDelta(this.state.view, message.seq, message.event);
        if (outcome === 'gap') {
          this.update({ view, resyncs: this.state.resyncs + 1 });
          this.send({ type: 'resync', channel: this.options.channel, lastSeq: view.seq });
          return;
        }
        if (view !== this.state.view) this.update({ view });
        if (outcome === 'applied') this.reconcile([message.event]);
        return;
      }
      case 'ack':
        // The confirmed event (if it belongs to this channel) was delivered before the ack.
        this.removePending(message.clientRef);
        return;
      case 'rejected':
        if (this.removePending(message.clientRef)) {
          this.addNotice({
            clientRef: message.clientRef,
            kind: 'rejected',
            message: message.message,
            at: this.now(),
          });
        }
        return;
      case 'error':
        if (message.code === 'not_subscribed') {
          this.send({ type: 'subscribe', channel: this.options.channel });
        }
        return;
      case 'unsubscribed':
      case 'heartbeat':
        return;
    }
  }

  // ------------------------------------------------------------ optimistic actions

  private sendAction(item: PendingItem): void {
    if (!this.isOpen()) return;
    this.sentOn.set(item.clientRef, this.generation);
    this.send({ type: 'action', clientRef: item.clientRef, action: item.action });
  }

  private flushPending(): void {
    for (const item of this.state.pending) {
      if (this.sentOn.get(item.clientRef) !== this.generation) this.sendAction(item);
    }
  }

  private reconcile(events: readonly ActivityEvent[]): void {
    if (this.state.pending.length === 0) return;
    const confirmed = new Set(events.map((event) => event.clientRef).filter(Boolean));
    if (confirmed.size === 0) return;
    for (const item of this.state.pending) {
      if (confirmed.has(item.clientRef)) this.removePending(item.clientRef);
    }
  }

  private removePending(clientRef: string): boolean {
    if (!this.state.pending.some((item) => item.clientRef === clientRef)) return false;
    const timer = this.pendingTimers.get(clientRef);
    if (timer) clearTimeout(timer);
    this.pendingTimers.delete(clientRef);
    this.sentOn.delete(clientRef);
    this.update({ pending: this.state.pending.filter((item) => item.clientRef !== clientRef) });
    return true;
  }

  private addNotice(notice: Notice): void {
    this.update({ notices: [notice, ...this.state.notices].slice(0, MAX_NOTICES) });
  }
}
