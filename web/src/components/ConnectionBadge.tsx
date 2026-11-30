import { useEffect, useState } from 'react';
import type { ConnectionStatus } from '../lib/session.js';

interface Props {
  status: ConnectionStatus;
  synced: boolean;
  attempt: number;
  nextRetryAt: number | null;
}

function useSecondsUntil(at: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === null) return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [at]);
  return at === null ? null : Math.max(0, Math.ceil((at - now) / 1000));
}

export function describeStatus(
  status: ConnectionStatus,
  synced: boolean,
  seconds: number | null,
): { tone: 'ok' | 'warn' | 'bad' | 'idle'; label: string } {
  switch (status) {
    case 'open':
      return synced ? { tone: 'ok', label: 'Live' } : { tone: 'warn', label: 'Syncing' };
    case 'connecting':
      return { tone: 'warn', label: 'Connecting' };
    case 'reconnecting':
      return {
        tone: 'bad',
        label: seconds !== null && seconds > 0 ? `Reconnecting in ${seconds}s` : 'Reconnecting',
      };
    case 'closed':
      return { tone: 'idle', label: 'Offline' };
    case 'idle':
      return { tone: 'idle', label: 'Idle' };
  }
}

export function ConnectionBadge({ status, synced, attempt, nextRetryAt }: Props) {
  const seconds = useSecondsUntil(status === 'reconnecting' ? nextRetryAt : null);
  const { tone, label } = describeStatus(status, synced, seconds);
  return (
    <span
      className={`badge badge-${tone}`}
      role="status"
      aria-live="polite"
      title={attempt > 0 ? `Attempt ${attempt}` : undefined}
    >
      <span className="badge-dot" aria-hidden="true" />
      {label}
    </span>
  );
}
