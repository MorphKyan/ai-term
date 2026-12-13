import type { Operation, OperationResult } from '../src/shared';

export function executionLabel(operation: Operation) {
  if (operation.executionMode === 'session') return '当前 Shell';
  if (operation.executionMode === 'subshell') return '独立子 Shell';
  return '';
}

export function filterHistory(
  operations: Operation[],
  historyQuery: string,
  historyStatus: string,
  historyMode = 'all',
) {
  const historyTerm = historyQuery.trim().toLowerCase();
  return operations.filter(
    (operation) =>
      (historyMode === 'all' || (operation.executionMode ?? 'unspecified') === historyMode) &&
      (historyStatus === 'all' ||
        operation.status === historyStatus ||
        (historyStatus === 'dropped' && operation.outputDropped) ||
        (historyStatus === 'nonzero' &&
          operation.status === 'completed' &&
          operation.exitCode !== null &&
          operation.exitCode !== 0)) &&
      (operation.command.toLowerCase().includes(historyTerm) ||
        operation.id.toLowerCase().includes(historyTerm) ||
        operation.cwd?.toLowerCase().includes(historyTerm)),
  );
}

export function mergeSnapshot(previous: OperationResult, next: OperationResult): OperationResult {
  // Status, loaded prefix and file size can advance independently when reads race a poll.
  const status = previous.status !== 'running' && next.status === 'running' ? previous : next;
  const prefix =
    next.cursor > previous.cursor || (next.cursor === previous.cursor && status === next)
      ? next
      : previous;
  const totalBytes = Math.max(previous.totalBytes ?? 0, next.totalBytes ?? 0, prefix.cursor);
  return {
    ...status,
    // Once the cap drops bytes, an earlier page cannot restore them.
    outputDropped: previous.outputDropped || next.outputDropped,
    output: prefix.output,
    cursor: prefix.cursor,
    totalBytes,
    truncated: prefix.truncated || totalBytes > prefix.cursor,
  };
}
