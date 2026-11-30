import { WebSocket, type ClientOptions } from 'ws';
import {
  parseServerMessage,
  type Catalog,
  type ClientMessage,
  type DropAction,
  type ServerMessage,
} from '@live-activity/shared';
import { EventBus } from '../src/bus.js';
import { DropLedger } from '../src/ledger.js';
import { startActivityServer, type ActivityServerOptions } from '../src/server.js';

export const TEST_CATALOG: Catalog = {
  creators: [
    { id: 'c1', name: 'Creator One' },
    { id: 'c2', name: 'Creator Two' },
  ],
  drops: [
    {
      id: 'd1',
      creatorId: 'c1',
      title: 'Drop 1',
      mode: 'mint',
      supply: 1_000_000,
      walletLimit: 1e9,
    },
    {
      id: 'd2',
      creatorId: 'c1',
      title: 'Drop 2',
      mode: 'claim',
      supply: 1_000_000,
      walletLimit: 1e9,
    },
    { id: 'd3', creatorId: 'c2', title: 'Drop 3', mode: 'mint', supply: 5, walletLimit: 2 },
  ],
};

export function wallet(i: number): string {
  return `0x${i.toString(16).padStart(40, '0')}`;
}

export function action(dropId: string, overrides: Partial<DropAction> = {}): DropAction {
  const drop = TEST_CATALOG.drops.find((d) => d.id === dropId);
  return { kind: drop?.mode ?? 'mint', dropId, wallet: wallet(1), quantity: 1, ...overrides };
}

export async function startTestServer(overrides: Partial<ActivityServerOptions> = {}) {
  const bus = new EventBus();
  const ledger = new DropLedger({ catalog: TEST_CATALOG, bus });
  const server = await startActivityServer({ bus, ledger, port: 0, ...overrides });
  return { bus, ledger, server };
}

type Predicate = (message: ServerMessage) => boolean;

/** A real `ws` client that records every frame and lets tests await specific ones. */
export class TestClient {
  readonly messages: ServerMessage[] = [];
  private readonly taken = new Set<number>();
  private waiters: (() => void)[] = [];
  closeCode: number | null = null;
  readonly closed: Promise<number>;

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const parsed = parseServerMessage(data.toString());
      if (!parsed.ok) throw new Error(`server sent an invalid frame: ${parsed.error}`);
      this.messages.push(parsed.value);
      this.notify();
    });
    this.closed = new Promise((resolve) => {
      ws.on('close', (code) => {
        this.closeCode = code;
        this.notify();
        resolve(code);
      });
    });
  }

  static async connect(url: string, options?: ClientOptions): Promise<TestClient> {
    const ws = new WebSocket(url, options);
    const client = new TestClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await client.next((m) => m.type === 'hello');
    return client;
  }

  private notify(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter();
  }

  send(message: ClientMessage | string): void {
    this.ws.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  /** Resolve with the first not-yet-consumed message matching the predicate. */
  next<T extends ServerMessage['type']>(
    predicate: T | Predicate,
    timeoutMs = 2_000,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const match: Predicate =
      typeof predicate === 'string' ? (m) => m.type === predicate : predicate;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`timed out waiting for message (${String(predicate)})`));
      }, timeoutMs);
      const check = () => {
        const index = this.messages.findIndex((m, i) => !this.taken.has(i) && match(m));
        if (index >= 0) {
          this.taken.add(index);
          clearTimeout(timer);
          resolve(this.messages[index] as Extract<ServerMessage, { type: T }>);
          return;
        }
        if (this.closeCode !== null) {
          clearTimeout(timer);
          reject(new Error(`socket closed (${this.closeCode}) while waiting`));
          return;
        }
        this.waiters.push(check);
      };
      check();
    });
  }

  async subscribe(channel: `${'creator' | 'drop'}:${string}`) {
    this.send({ type: 'subscribe', channel });
    return this.next((m) => m.type === 'snapshot' && m.channel === channel) as Promise<
      Extract<ServerMessage, { type: 'snapshot' }>
    >;
  }

  deltas(channel?: string): Extract<ServerMessage, { type: 'delta' }>[] {
    return this.messages.filter(
      (m): m is Extract<ServerMessage, { type: 'delta' }> =>
        m.type === 'delta' && (channel === undefined || m.channel === channel),
    );
  }

  close(): void {
    this.ws.close();
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll until the condition holds; fails the test with a clear message otherwise. */
export async function eventually(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await delay(10);
  }
}
