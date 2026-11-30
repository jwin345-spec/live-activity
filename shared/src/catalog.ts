import type { ActionKind } from './events.js';

export interface Creator {
  readonly id: string;
  readonly name: string;
}

export interface Drop {
  readonly id: string;
  readonly creatorId: string;
  readonly title: string;
  /** `mint` drops are paid editions, `claim` drops are free claim pages. */
  readonly mode: ActionKind;
  readonly supply: number;
  /** Max tokens a single wallet may take from this drop. */
  readonly walletLimit: number;
}

export interface Catalog {
  readonly creators: readonly Creator[];
  readonly drops: readonly Drop[];
}

/** Fictional demo data used by the simulator and by the dashboard's channel picker. */
export const DEMO_CATALOG: Catalog = {
  creators: [
    { id: 'aurora-labs', name: 'Aurora Labs' },
    { id: 'kiln-studio', name: 'Kiln Studio' },
    { id: 'night-shift', name: 'Night Shift' },
  ],
  drops: [
    {
      id: 'aurora-genesis',
      creatorId: 'aurora-labs',
      title: 'Genesis Editions',
      mode: 'mint',
      supply: 777,
      walletLimit: 5,
    },
    {
      id: 'aurora-pass',
      creatorId: 'aurora-labs',
      title: 'Holder Pass',
      mode: 'claim',
      supply: 300,
      walletLimit: 1,
    },
    {
      id: 'kiln-ceramics',
      creatorId: 'kiln-studio',
      title: 'Ceramics I',
      mode: 'mint',
      supply: 2000,
      walletLimit: 10,
    },
    {
      id: 'night-tape',
      creatorId: 'night-shift',
      title: 'Tape Loops',
      mode: 'claim',
      supply: 1500,
      walletLimit: 3,
    },
  ],
};

export function findDrop(catalog: Catalog, dropId: string): Drop | undefined {
  return catalog.drops.find((drop) => drop.id === dropId);
}
