import type { Batch } from '../src/shared.js';

// Batch login follows the displayed order, not the order in which boxes were checked.
export function batchSelection(enabledNames: readonly string[], selected: readonly string[]) {
  const checked = new Set(selected);
  const eligible = new Set(enabledNames);
  return {
    checked,
    visibleSelection: enabledNames.filter((name) => checked.has(name)),
    hiddenSelection: selected.filter((name) => !eligible.has(name)),
  };
}

const outcomeLabels = new Map([
  ['已连接', '已连接'],
  ['已跳过', '已跳过'],
  ['资产已移除或停用，已跳过', '已跳过'],
  ['复用已有连接（占用中）', '复用连接（占用中）'],
  ['无结果记录', '无结果记录'],
]);

export function outcomeCategory(outcome: string) {
  return outcomeLabels.get(outcome) ?? '其他结果';
}

// Cancellation can leave the current target and the rest of the queue without a result.
export function batchReport({ assets, results }: Pick<Batch, 'assets' | 'results'>) {
  const outcomes = new Map(results.map(({ asset, outcome }) => [asset, outcome]));
  const counts = new Map<string, number>();
  const rows = assets.map((asset) => {
    const outcome = outcomes.get(asset) || '无结果记录';
    const label = outcomeCategory(outcome);
    counts.set(label, (counts.get(label) ?? 0) + 1);
    return { asset, outcome };
  });
  return {
    rows,
    counts,
    summary: Array.from(counts, ([label, count]) => label + ' ' + count).join(' · '),
  };
}
