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
  let matching = rows.filter(
    (row) =>
      (!connectedOnly || row.connected) &&
      (!occupiedOnly || row.lease) &&
      (!runningOnly || row.activeOperation) &&
      matchesAsset(a, row, query),
  );
  // A pasted connection key should open that shell, not a busy sibling
  // whose longer key or command also contains it. Keep bare asset ranking.
  const term = query.trim();
  if (term && term.toLowerCase() !== a.name.toLowerCase()) {
    // Accept a short label with or without its separator (log, ~log, demo~log).
    // Canonicalize only the asset prefix: log and LOG can be distinct shells.
    const separator = term.indexOf('~');
    const key =
      separator > 0 && term.slice(0, separator).toLowerCase() !== a.name.toLowerCase()
        ? term
        : a.name + '~' + term.slice(separator + 1);
    const folded = key.toLowerCase();
    const exact =
      matching.find((row) => row.asset === key) ??
      matching.find((row) => row.asset.toLowerCase() === folded);
    if (exact) return exact;

    // Prefer observed accounts, then lease identity over partial command/metadata hits.
    // Keep activity ranking among equally good matches.
    const normalized = term.toLowerCase();
    const fields = [
      (row: SessionView) => (row.connected ? row.connectedUsername : undefined),
      (row: SessionView) => row.lease?.owner,
      (row: SessionView) => row.lease?.purpose,
    ];
    for (const field of fields) {
      const hits = matching.filter((row) => field(row)?.toLowerCase() === normalized);
      if (!hits.length) continue;
      const sameCase = hits.filter((row) => field(row) === term);
      matching = sameCase.length ? sameCase : hits;
      break;
    }
  }
  return (
    matching.find((row) => row.activeOperation) ??
    matching.find((row) => row.lease) ??
    matching.find((row) => row.connected) ??
    matching[0]
  );
}
