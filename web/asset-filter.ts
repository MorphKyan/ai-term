import { matchesAsset, type Asset, type SessionView } from '../src/shared';

interface Filters {
  connectedOnly: boolean;
  occupiedOnly: boolean;
  runningOnly: boolean;
  query: string;
}

// A sibling cannot satisfy a filter on behalf of the session we open.
export function matchingSession(
  a: Asset,
  rows: readonly SessionView[],
  { connectedOnly, occupiedOnly, runningOnly, query }: Filters,
): SessionView | undefined {
  const matching = rows.filter(
    (row) =>
      (!connectedOnly || row.connected) &&
      (!occupiedOnly || row.lease) &&
      (!runningOnly || row.activeOperation) &&
      matchesAsset(a, row, query),
  );
  // A pasted connection key should open that shell, not a busy sibling
  // whose longer key or command also contains it. Keep bare asset ranking.
  const key = query.trim();
  if (key.includes('~')) {
    const folded = key.toLowerCase();
    const exact =
      matching.find((row) => row.asset === key) ??
      matching.find((row) => row.asset.toLowerCase() === folded);
    if (exact) return exact;
  }
  return (
    matching.find((row) => row.activeOperation) ??
    matching.find((row) => row.lease) ??
    matching.find((row) => row.connected) ??
    matching[0]
  );
}
