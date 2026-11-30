import type { ActivityEvent, FailureReason } from '@live-activity/shared';
import type { PendingItem } from '../lib/session.js';

interface Props {
  events: readonly ActivityEvent[];
  pending: readonly PendingItem[];
  /** clientRefs this browser submitted, so confirmed events can be marked "you". */
  mine: ReadonlySet<string>;
  titleOf: (dropId: string) => string;
}

const REASONS: Record<FailureReason, string> = {
  sold_out: 'sold out',
  wallet_limit: 'wallet limit reached',
  tx_reverted: 'transaction reverted',
};

export function shortWallet(wallet: string): string {
  return `${wallet.slice(0, 6)}…${wallet.slice(-4)}`;
}

function describe(event: ActivityEvent): string {
  if (event.kind === 'failure') {
    return `${event.attempted} of ${event.quantity} failed: ${REASONS[event.reason]}`;
  }
  return `${event.kind === 'mint' ? 'minted' : 'claimed'} ${event.quantity}`;
}

const time = new Intl.DateTimeFormat('en-US', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export function ActivityFeed({ events, pending, mine, titleOf }: Props) {
  if (events.length === 0 && pending.length === 0) {
    return <p className="empty">No activity yet. Events appear here as they happen.</p>;
  }
  return (
    <ol className="feed" aria-label="Activity">
      {[...pending].reverse().map((item) => (
        <li key={item.clientRef} className="feed-item feed-pending" data-testid="pending-item">
          <span className="kind kind-pending">pending</span>
          <span>
            You · {item.action.kind} {item.action.quantity} · {titleOf(item.action.dropId)}
          </span>
          <span className="muted">waiting for server</span>
        </li>
      ))}
      {events.map((event) => (
        <li key={event.id} className="feed-item" data-testid="feed-item">
          <span className={`kind kind-${event.kind}`}>{event.kind}</span>
          <span>
            {event.clientRef && mine.has(event.clientRef) ? 'You' : shortWallet(event.wallet)} ·{' '}
            {describe(event)} · {titleOf(event.dropId)}
          </span>
          <time className="muted" dateTime={new Date(event.at).toISOString()}>
            {time.format(event.at)}
          </time>
        </li>
      ))}
    </ol>
  );
}
