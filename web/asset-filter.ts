import {
  emptySessionGroup,
  sessionMatcher,
  type groupSessions,
  type Asset,
  type SessionView,
} from '../src/shared';

export const initialFilters = {
  query: '',
  bastionFilter: '',
  assetAvailability: 'all',
  favoriteOnly: false,
  connectedOnly: false,
  runningOnly: false,
  occupiedOnly: false,
};
type Filters = Pick<
  typeof initialFilters,
  'connectedOnly' | 'occupiedOnly' | 'runningOnly' | 'query'
>;

const nameOrder = new Intl.Collator(undefined, { numeric: true });

// The configuration owns display order. Filters and live sessions cannot change it.
export function inventoryOrder(assets: readonly Asset[], sortByName: boolean) {
  const indices = sortByName
    ? Array.from(assets.keys()).sort((a, b) => nameOrder.compare(assets[a].name, assets[b].name))
    : undefined;
  return { assets, indices };
}

export function selectInventory(
  { assets, indices }: ReturnType<typeof inventoryOrder>,
  groups: ReturnType<typeof groupSessions>,
  filters: typeof initialFilters,
  favorites: ReadonlySet<string>,
) {
  const { bastionFilter, favoriteOnly, assetAvailability } = filters;
  const search = sessionMatcher(filters.query);
  const visibleAssets = [];
  const enabledNames: string[] = [];
  for (let i = 0; i < assets.length; i++) {
    const index = indices?.[i] ?? i;
    const a = assets[index];
    if (bastionFilter && a.bastion !== bastionFilter) continue;
    if (favoriteOnly && !favorites.has(a.name)) continue;
    if (assetAvailability !== 'all' && (a.enabled !== false) !== (assetAvailability === 'enabled'))
      continue;
    const { rows, stats } = groups.get(a.name) ?? emptySessionGroup();
    const s = matchingSession(
      a,
      rows.length ? rows : [{ asset: a.name, ip: a.ip, status: 'disconnected' }],
      filters,
      search,
    );
    if (!s) continue;
    visibleAssets.push({ a, index, s, stats });
    if (a.enabled !== false) enabledNames.push(a.name);
  }
  return { visibleAssets, enabledNames };
}

// Each exact field outranks the next, preferring identical case within a field.
function identityRank(row: SessionView, term: string, folded: string) {
  if (row.connected && row.connectedUsername?.toLowerCase() === folded)
    return row.connectedUsername === term ? 6 : 5;
  if (row.lease?.owner.toLowerCase() === folded) return row.lease.owner === term ? 4 : 3;
  if (row.lease?.purpose?.toLowerCase() === folded) return row.lease.purpose === term ? 2 : 1;
  return 0;
}

function activity(row: SessionView) {
  return row.activeOperation ? 3 : row.lease ? 2 : row.connected ? 1 : 0;
}

// A sibling cannot satisfy a filter on behalf of the session we open.
export function matchingSession(
  a: Asset,
  rows: readonly SessionView[],
  { connectedOnly, occupiedOnly, runningOnly, query }: Filters,
  search = sessionMatcher(query),
): SessionView | undefined {
  const matches = search.forAsset(a);
  const term = rows.length > 1 ? search.term : '';
  const folded = search.folded;
  const name = term && a.name.toLowerCase();
  let key: string | undefined;
  if (term && folded !== name) {
    // Accept log, ~log and DEMO~log without folding the case-sensitive shell label.
    const separator = term.indexOf('~');
    key =
      separator > 0 && term.slice(0, separator).toLowerCase() !== name
        ? term
        : a.name + '~' + term.slice(separator + 1);
  }
  const foldedKey = key?.toLowerCase();
  let firstFolded: SessionView | undefined;
  let best: SessionView | undefined;
  let bestRank = -1;
  for (const row of rows) {
    if (
      (connectedOnly && !row.connected) ||
      (occupiedOnly && !row.lease) ||
      (runningOnly && !row.activeOperation) ||
      !matches(row)
    )
      continue;
    if (rows.length === 1) return row;
    if (key) {
      if (row.asset === key) return row;
      if (firstFolded) continue;
      if (row.asset.toLowerCase() === foldedKey) {
        firstFolded = row;
        continue;
      }
    } else if (row.activeOperation) return row;
    const rank = key ? identityRank(row, term, folded) : 0;
    if (!best || rank > bestRank || (rank === bestRank && activity(row) > activity(best))) {
      best = row;
      bestRank = rank;
    }
  }
  return firstFolded ?? best;
}
