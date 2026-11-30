import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  PROTOCOL_VERSION,
  parseClientMessage,
  type ChannelId,
  type ClientMessage,
  type ErrorCode,
  type ServerMessage,
} from '@live-activity/shared';
import type { Delivery, EventBus } from './bus.js';
import type { DropLedger } from './ledger.js';
import { silentLogger, type Logger } from './logger.js';

export interface ActivityServerOptions {
  bus: EventBus;
  ledger: DropLedger;
  /** 0 picks an ephemeral port. */
  port?: number;
  host?: string;
  path?: string;
  /** How often to ping clients. A client that misses one full interval is terminated. */
  heartbeatIntervalMs?: number;
  /**
   * Backpressure guard. If a socket already has more than this many bytes queued (the client is
   * not reading fast enough), the client is dropped instead of letting memory grow unbounded.
   * It will reconnect and resync from a snapshot, which is cheaper than replaying a backlog.
   */
  maxBufferedBytes?: number;
  maxSubscriptionsPerClient?: number;
  maxPayloadBytes?: number;
  /** Invalid messages tolerated per connection before it is closed with 1008. */
  maxInvalidMessages?: number;
  logger?: Logger;
}

export interface ServerStats {
  clients: number;
  channels: number;
  slowClientsDropped: number;
  deadClientsTerminated: number;
}

export interface ActivityServer {
  readonly port: number;
  /** WebSocket URL, e.g. ws://127.0.0.1:54321/ws */
  readonly url: string;
  stats(): ServerStats;
  close(): Promise<void>;
}

/** Close codes in the 4000-4999 range are application-defined. */
export const CLOSE_SLOW_CONSUMER = 4008;
export const CLOSE_POLICY_VIOLATION = 1008;

class Connection {
  alive = true;
  invalidMessages = 0;
  closed = false;
  readonly channels = new Set<ChannelId>();
  constructor(
    readonly id: number,
    readonly ws: WebSocket,
  ) {}
}

interface ChannelMembers {
  readonly members: Set<Connection>;
  readonly unsubscribe: () => void;
}

export async function startActivityServer(options: ActivityServerOptions): Promise<ActivityServer> {
  const {
    bus,
    ledger,
    port = 0,
    host = '127.0.0.1',
    path = '/ws',
    heartbeatIntervalMs = 15_000,
    maxBufferedBytes = 1024 * 1024,
    maxSubscriptionsPerClient = 16,
    maxPayloadBytes = 16 * 1024,
    maxInvalidMessages = 20,
    logger = silentLogger,
  } = options;

  const connections = new Set<Connection>();
  const channels = new Map<ChannelId, ChannelMembers>();
  const counters = { slowClientsDropped: 0, deadClientsTerminated: 0 };
  let nextId = 1;

  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, clients: connections.size }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  const wss = new WebSocketServer({ server: http, path, maxPayload: maxPayloadBytes });

  // ------------------------------------------------------------------ sending

  function cleanup(conn: Connection): void {
    if (conn.closed) return;
    conn.closed = true;
    connections.delete(conn);
    for (const channel of conn.channels) leaveChannel(conn, channel);
  }

  function dropSlowConsumer(conn: Connection): void {
    counters.slowClientsDropped += 1;
    logger.warn('dropping slow client', { conn: conn.id, buffered: conn.ws.bufferedAmount });
    cleanup(conn);
    // A close frame would sit behind the very backlog we are giving up on, so terminate.
    conn.ws.terminate();
  }

  /** Returns false when the frame was not sent (socket gone or client dropped). */
  function sendRaw(conn: Connection, frame: string): boolean {
    if (conn.closed || conn.ws.readyState !== WebSocket.OPEN) return false;
    if (conn.ws.bufferedAmount + Buffer.byteLength(frame) > maxBufferedBytes) {
      dropSlowConsumer(conn);
      return false;
    }
    conn.ws.send(frame);
    return true;
  }

  function send(conn: Connection, message: ServerMessage): boolean {
    return sendRaw(conn, JSON.stringify(message));
  }

  function sendError(conn: Connection, code: ErrorCode, message: string): void {
    send(conn, { type: 'error', code, message });
  }

  // ------------------------------------------------------------------ channels

  function broadcast(delivery: Delivery): void {
    const entry = channels.get(delivery.channel);
    if (!entry) return;
    // Serialize once per channel, not once per subscriber.
    const frame = JSON.stringify({
      type: 'delta',
      channel: delivery.channel,
      seq: delivery.seq,
      event: delivery.event,
    } satisfies ServerMessage);
    for (const conn of [...entry.members]) sendRaw(conn, frame);
  }

  function sendSnapshot(conn: Connection, channel: ChannelId): void {
    const { seq, state } = bus.snapshot(channel);
    send(conn, { type: 'snapshot', channel, seq, state });
  }

  function joinChannel(conn: Connection, channel: ChannelId): void {
    if (!conn.channels.has(channel)) {
      if (conn.channels.size >= maxSubscriptionsPerClient) {
        sendError(
          conn,
          'too_many_subscriptions',
          `at most ${maxSubscriptionsPerClient} channels per connection`,
        );
        return;
      }
      let entry = channels.get(channel);
      if (!entry) {
        entry = { members: new Set(), unsubscribe: bus.subscribe(channel, broadcast) };
        channels.set(channel, entry);
      }
      entry.members.add(conn);
      conn.channels.add(channel);
    }
    // Snapshot and membership happen in the same synchronous step, so the first delta this
    // connection sees is exactly snapshot.seq + 1. Re-subscribing is idempotent: it just
    // returns a fresh snapshot.
    sendSnapshot(conn, channel);
  }

  function leaveChannel(conn: Connection, channel: ChannelId): void {
    conn.channels.delete(channel);
    const entry = channels.get(channel);
    if (!entry) return;
    entry.members.delete(conn);
    if (entry.members.size === 0) {
      entry.unsubscribe();
      channels.delete(channel);
    }
  }

  // ------------------------------------------------------------------ messages

  function handle(conn: Connection, message: ClientMessage): void {
    switch (message.type) {
      case 'subscribe':
        joinChannel(conn, message.channel);
        return;
      case 'unsubscribe':
        leaveChannel(conn, message.channel);
        send(conn, { type: 'unsubscribed', channel: message.channel });
        return;
      case 'resync':
        if (!conn.channels.has(message.channel)) {
          sendError(conn, 'not_subscribed', `subscribe to ${message.channel} before resyncing`);
          return;
        }
        logger.info('resync', { conn: conn.id, channel: message.channel, from: message.lastSeq });
        sendSnapshot(conn, message.channel);
        return;
      case 'action': {
        const result = ledger.submit(message.action, message.clientRef);
        if (result.ok) {
          // The ledger already published, so any delta for this event was queued before the ack.
          send(conn, {
            type: 'ack',
            clientRef: message.clientRef,
            eventId: result.event.id,
            duplicate: result.duplicate,
          });
        } else {
          send(conn, {
            type: 'rejected',
            clientRef: message.clientRef,
            code: result.code,
            message: result.message,
          });
        }
        return;
      }
    }
  }

  function onInvalid(conn: Connection, code: ErrorCode, message: string): void {
    conn.invalidMessages += 1;
    if (conn.invalidMessages > maxInvalidMessages) {
      cleanup(conn);
      conn.ws.close(CLOSE_POLICY_VIOLATION, 'too many invalid messages');
      return;
    }
    sendError(conn, code, message);
  }

  function onMessage(conn: Connection, data: RawData, isBinary: boolean): void {
    conn.alive = true;
    if (isBinary) {
      onInvalid(conn, 'invalid_message', 'binary frames are not supported');
      return;
    }
    const raw = Array.isArray(data) ? Buffer.concat(data).toString('utf8') : data.toString();
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      if (parsed.error === 'bad_json') onInvalid(conn, 'bad_json', 'message is not valid JSON');
      else onInvalid(conn, 'invalid_message', parsed.error);
      return;
    }
    handle(conn, parsed.value);
  }

  wss.on('connection', (ws) => {
    const conn = new Connection(nextId++, ws);
    connections.add(conn);
    logger.info('client connected', { conn: conn.id });

    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('message', (data, isBinary) => onMessage(conn, data, isBinary));
    ws.on('close', () => {
      cleanup(conn);
      logger.info('client disconnected', { conn: conn.id });
    });
    ws.on('error', (error) => {
      logger.warn('socket error', { conn: conn.id, error: error.message });
    });

    send(conn, { type: 'hello', protocol: PROTOCOL_VERSION, heartbeatMs: heartbeatIntervalMs });
  });

  // ------------------------------------------------------------------ heartbeat

  const heartbeat = setInterval(() => {
    const at = Date.now();
    for (const conn of [...connections]) {
      if (!conn.alive) {
        counters.deadClientsTerminated += 1;
        logger.warn('terminating unresponsive client', { conn: conn.id });
        cleanup(conn);
        conn.ws.terminate();
        continue;
      }
      conn.alive = false;
      conn.ws.ping();
      // Browsers cannot see protocol pings, so give the client something to time out on too.
      send(conn, { type: 'heartbeat', at });
    }
  }, heartbeatIntervalMs);
  heartbeat.unref();

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, host, () => {
      http.off('error', reject);
      resolve();
    });
  });
  const address = http.address() as AddressInfo;
  logger.info('listening', { host, port: address.port, path });

  return {
    port: address.port,
    url: `ws://${host}:${address.port}${path}`,
    stats: () => ({
      clients: connections.size,
      channels: channels.size,
      ...counters,
    }),
    close: async () => {
      clearInterval(heartbeat);
      for (const conn of [...connections]) {
        cleanup(conn);
        conn.ws.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        http.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
