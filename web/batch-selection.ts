import type { Asset, Batch } from '../src/shared.js';

// Reconcile against the full snapshot, never the filtered view.
export function retainEnabled(selected: string[], assets: readonly Asset[]) {
  if (!selected.length) return selected;
  const enabled = new Set<string>();
  for (const asset of assets) if (asset.enabled !== false) enabled.add(asset.name);
  const eligible = (name: string) => enabled.has(name);
  return selected.every(eligible) ? selected : selected.filter(eligible);
}

// Submit visible names in display order; the daemon schedules them in configuration order.
export function batchSelection(enabledNames: readonly string[], selected: readonly string[]) {
  const checked = new Set(selected);
  // Index the matching checks, not every unselected asset in the inventory.
  const visibleSelection = checked.size ? enabledNames.filter((name) => checked.has(name)) : [];
  const hiddenSelection: string[] = [];
  if (checked.size) {
    const visible = new Set(visibleSelection);
    for (const name of selected) if (!visible.has(name)) hiddenSelection.push(name);
  }
  const allVisible = enabledNames.length > 0 && visibleSelection.length === enabledNames.length;
  return {
    checked,
    visibleSelection,
    hiddenSelection,
    allVisible,
    toggleVisible: () => (allVisible ? hiddenSelection : [...hiddenSelection, ...enabledNames]),
  };
}

const outcomeLabels = new Map([
  ['已连接', '已连接'],
  ['已跳过', '已跳过'],
  ['资产已移除或停用，已跳过', '已跳过'],
  ['复用已有连接（占用中）', '复用连接（占用中）'],
  ['无结果记录', '无结果记录'],
]);

function outcomeCategory(outcome: string) {
  return outcomeLabels.get(outcome) ?? '其他结果';
}

// Cancellation can leave the current target and the rest of the queue without a result.
export function batchReport({ assets, results }: Pick<Batch, 'assets' | 'results'>) {
  const outcomes = new Map<string, string>();
  for (const { asset, outcome } of results) outcomes.set(asset, outcome);
  const outcomeFor = (asset: string) => outcomes.get(asset) || '无结果记录';
  const counts = new Map<string, number>();
  for (const asset of assets) {
    const label = outcomeCategory(outcomeFor(asset));
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return {
    counts,
    summary: Array.from(counts, ([label, count]) => label + ' ' + count).join(' · '),
    // A collapsed report needs only the counts. Materialize matching rows on demand.
    rows(category = '') {
      const rows = [];
      for (const asset of assets) {
        const outcome = outcomeFor(asset);
        if (!category || outcomeCategory(outcome) === category) rows.push({ asset, outcome });
      }
      return rows;
    },
  };
}
