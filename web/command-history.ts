import type { Operation } from '../src/shared';

export function executionLabel(operation: Operation) {
  if (operation.executionMode === 'session') return '当前 Shell';
  if (operation.executionMode === 'subshell') return '独立子 Shell';
  return '';
}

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
