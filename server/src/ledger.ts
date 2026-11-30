import { randomUUID } from 'node:crypto';
import {
  findDrop,
  type ActivityEvent,
  type Catalog,
  type DropAction,
  type FailureReason,
  type RejectCode,
} from '@live-activity/shared';
import type { EventBus } from './bus.js';
import type { Random } from './rng.js';

export type ActionResult =
  | { ok: true; event: ActivityEvent; duplicate: boolean }
  | { ok: false; code: RejectCode; message: string };

export interface LedgerOptions {
  catalog: Catalog;
  bus: EventBus;
  now?: () => number;
  random?: Random;
  /** Probability that an otherwise valid action fails on chain (demo realism). */
  txFailureRate?: number;
  /** How many clientRefs to remember for idempotency. Oldest are evicted first. */
  idempotencyCapacity?: number;
  newId?: () => string;
}

interface DropBook {
  remaining: number;
  perWallet: Map<string, number>;
}

/**
 * The authority on what happened. It turns collector actions into events (a success or a
 * failure with a reason), keeps supply and per-wallet limits, and publishes every outcome on
 * the bus. Actions carrying a clientRef are idempotent: a retry returns the original event
 * instead of minting twice, which is what makes client-side resend-after-reconnect safe.
 */
export class DropLedger {
  private readonly books = new Map<string, DropBook>();
  private readonly seen = new Map<string, ActivityEvent>();
  private readonly now: () => number;
  private readonly random: Random;
  private readonly txFailureRate: number;
  private readonly capacity: number;
  private readonly newId: () => string;

  constructor(private readonly options: LedgerOptions) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.txFailureRate = options.txFailureRate ?? 0;
    this.capacity = options.idempotencyCapacity ?? 10_000;
    this.newId = options.newId ?? (() => `evt_${randomUUID()}`);
    for (const drop of options.catalog.drops) {
      this.books.set(drop.id, { remaining: drop.supply, perWallet: new Map() });
    }
  }

  remaining(dropId: string): number | undefined {
    return this.books.get(dropId)?.remaining;
  }

  submit(action: DropAction, clientRef?: string): ActionResult {
    if (clientRef !== undefined) {
      const previous = this.seen.get(clientRef);
      // First write wins: a retry with the same clientRef returns the original outcome even if
      // the payload differs, exactly like an idempotency key on an HTTP API.
      if (previous) return { ok: true, event: previous, duplicate: true };
    }

    const drop = findDrop(this.options.catalog, action.dropId);
    const book = this.books.get(action.dropId);
    if (!drop || !book) {
      return { ok: false, code: 'unknown_drop', message: `no drop named "${action.dropId}"` };
    }

    const wallet = action.wallet.toLowerCase();
    const held = book.perWallet.get(wallet) ?? 0;
    let failure: FailureReason | null = null;
    if (book.remaining < action.quantity) failure = 'sold_out';
    else if (held + action.quantity > drop.walletLimit) failure = 'wallet_limit';
    else if (this.txFailureRate > 0 && this.random() < this.txFailureRate) failure = 'tx_reverted';

    if (failure === null) {
      book.remaining -= action.quantity;
      book.perWallet.set(wallet, held + action.quantity);
    }

    const base = {
      id: this.newId(),
      creatorId: drop.creatorId,
      dropId: drop.id,
      wallet,
      quantity: action.quantity,
      at: this.now(),
      remaining: book.remaining,
      ...(clientRef !== undefined ? { clientRef } : {}),
    };
    const event: ActivityEvent =
      failure === null
        ? { ...base, kind: action.kind }
        : { ...base, kind: 'failure', attempted: action.kind, reason: failure };

    if (clientRef !== undefined) this.remember(clientRef, event);
    this.options.bus.publish(event);
    return { ok: true, event, duplicate: false };
  }

  private remember(clientRef: string, event: ActivityEvent): void {
    this.seen.set(clientRef, event);
    if (this.seen.size > this.capacity) {
      const oldest = this.seen.keys().next();
      if (!oldest.done) this.seen.delete(oldest.value);
    }
  }
}
