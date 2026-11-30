import type { ChannelCounters, Drop } from '@live-activity/shared';

interface Props {
  counters: ChannelCounters;
  remaining: Readonly<Record<string, number>>;
  drops: readonly Drop[];
}

const format = new Intl.NumberFormat('en-US');

export function Counters({ counters, remaining, drops }: Props) {
  const tiles = [
    { label: 'Mints', value: counters.mints },
    { label: 'Claims', value: counters.claims },
    { label: 'Failures', value: counters.failures },
    { label: 'Tokens out', value: counters.volume },
  ];
  return (
    <section aria-label="Counters" className="panel">
      <div className="tiles">
        {tiles.map((tile) => (
          <div key={tile.label} className="tile">
            <div className="tile-label">{tile.label}</div>
            <div className="tile-value" data-testid={`counter-${tile.label}`}>
              {format.format(tile.value)}
            </div>
          </div>
        ))}
      </div>
      <ul className="supply" aria-label="Supply">
        {drops.map((drop) => {
          const left = remaining[drop.id] ?? drop.supply;
          const pct = drop.supply === 0 ? 0 : (left / drop.supply) * 100;
          return (
            <li key={drop.id}>
              <div className="supply-row">
                <span>{drop.title}</span>
                <span className="muted">
                  {left === 0
                    ? 'Sold out'
                    : `${format.format(left)} / ${format.format(drop.supply)}`}
                </span>
              </div>
              <div className="bar" aria-hidden="true">
                <div className="bar-fill" style={{ width: `${pct}%` }} />
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
