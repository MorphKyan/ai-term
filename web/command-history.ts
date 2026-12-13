import type { Operation } from '../src/shared';

export function filterHistory(
  operations: Operation[],
  historyQuery: string,
  historyStatus: string,
) {
  const historyTerm = historyQuery.trim().toLowerCase();
  return operations.filter(
    (operation) =>
      (historyStatus === 'all' ||
        operation.status === historyStatus ||
        (historyStatus === 'nonzero' &&
          operation.status === 'completed' &&
          operation.exitCode !== null &&
          operation.exitCode !== 0)) &&
      (operation.command.toLowerCase().includes(historyTerm) ||
        operation.id.toLowerCase().includes(historyTerm) ||
        operation.cwd?.toLowerCase().includes(historyTerm)),
  );
}
