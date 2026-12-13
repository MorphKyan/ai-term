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
