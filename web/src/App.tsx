import { useCallback, useMemo, useState } from 'react';
import {
  DEMO_CATALOG,
  parseChannel,
  type Catalog,
  type ChannelId,
  type Drop,
} from '@live-activity/shared';
import { ActivityFeed } from './components/ActivityFeed.js';
import { ConnectionBadge } from './components/ConnectionBadge.js';
import { Counters } from './components/Counters.js';
import { useChannel, type UseChannelOptions } from './hooks/useChannel.js';

interface Props {
  catalog?: Catalog;
  channelOptions?: UseChannelOptions;
  initialChannel?: ChannelId;
}

function randomWallet(): string {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function dropsFor(catalog: Catalog, channel: ChannelId): Drop[] {
  const { kind, id } = parseChannel(channel);
  return catalog.drops.filter((drop) => (kind === 'drop' ? drop.id === id : drop.creatorId === id));
}

export function App({ catalog = DEMO_CATALOG, channelOptions, initialChannel }: Props) {
  const [channel, setChannel] = useState<ChannelId>(
    initialChannel ?? `creator:${catalog.creators[0]?.id ?? 'unknown'}`,
  );
  const [wallet] = useState(randomWallet);
  const [mine, setMine] = useState<ReadonlySet<string>>(() => new Set());
  const live = useChannel(channel, channelOptions);

  const drops = useMemo(() => dropsFor(catalog, channel), [catalog, channel]);
  const titleOf = useCallback(
    (dropId: string) => catalog.drops.find((drop) => drop.id === dropId)?.title ?? dropId,
    [catalog],
  );

  const { submit } = live;
  const act = useCallback(
    (drop: Drop) => {
      const ref = submit({ kind: drop.mode, dropId: drop.id, wallet, quantity: 1 });
      setMine((prev) => new Set(prev).add(ref));
    },
    [submit, wallet],
  );

  return (
    <div className="app">
      <header className="header">
        <div>
          <h1>Drop activity</h1>
          <p className="muted">
            Channel <code>{channel}</code> · seq {live.seq}
          </p>
        </div>
        <ConnectionBadge
          status={live.status}
          synced={live.synced}
          attempt={live.attempt}
          nextRetryAt={live.nextRetryAt}
        />
      </header>

      <div className="controls">
        <label>
          <span className="muted">Watch</span>{' '}
          <select
            value={channel}
            onChange={(event) => setChannel(event.target.value as ChannelId)}
            aria-label="Channel"
          >
            <optgroup label="Creators">
              {catalog.creators.map((creator) => (
                <option key={creator.id} value={`creator:${creator.id}`}>
                  {creator.name}
                </option>
              ))}
            </optgroup>
            <optgroup label="Drops">
              {catalog.drops.map((drop) => (
                <option key={drop.id} value={`drop:${drop.id}`}>
                  {drop.title}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        <div className="actions">
          {drops.map((drop) => (
            <button key={drop.id} type="button" onClick={() => act(drop)}>
              {drop.mode === 'mint' ? 'Mint' : 'Claim'} 1 · {drop.title}
            </button>
          ))}
        </div>
      </div>

      {live.stale && (
        <p className="banner" role="alert">
          Resyncing. Showing the last known data until a fresh snapshot arrives.
        </p>
      )}
      {live.notices.map((notice) => (
        <p key={notice.clientRef} className="banner banner-bad">
          Action {notice.kind === 'timeout' ? 'timed out' : 'rejected'}: {notice.message}
        </p>
      ))}

      <Counters counters={live.counters} remaining={live.remaining} drops={drops} />

      <section className="panel">
        <h2>Activity</h2>
        <ActivityFeed events={live.events} pending={live.pending} mine={mine} titleOf={titleOf} />
      </section>
    </div>
  );
}
