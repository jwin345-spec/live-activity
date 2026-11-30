import type { ClientMessage, ServerMessage } from '@live-activity/shared';
import { SOCKET_OPEN, type SocketFactory, type SocketLike } from '../src/lib/socket.js';

/** A scriptable stand-in for a browser WebSocket. Tests play the server. */
export class MockSocket implements SocketLike {
  readyState = 0;
  readonly sent: ClientMessage[] = [];
  closedWith: { code: number | undefined; reason: string | undefined } | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string): void {
    if (this.readyState !== SOCKET_OPEN) throw new Error('send on a socket that is not open');
    this.sent.push(JSON.parse(data) as ClientMessage);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = 3;
  }

  // ---------------------------------------------------------- server side

  open(): void {
    this.readyState = SOCKET_OPEN;
    this.onopen?.();
  }

  receive(message: ServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  receiveRaw(data: unknown): void {
    this.onmessage?.({ data });
  }

  /** The server (or network) drops the connection. */
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code, reason: '' });
  }

  sentOfType<T extends ClientMessage['type']>(type: T): Extract<ClientMessage, { type: T }>[] {
    return this.sent.filter((m): m is Extract<ClientMessage, { type: T }> => m.type === type);
  }
}

export function mockSocketFactory(): { factory: SocketFactory; sockets: MockSocket[] } {
  const sockets: MockSocket[] = [];
  return {
    sockets,
    factory: (url) => {
      const socket = new MockSocket(url);
      sockets.push(socket);
      return socket;
    },
  };
}
