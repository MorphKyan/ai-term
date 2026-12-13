import type { Operation, OperationResult } from '../src/shared';

// Keep distinguishing suffixes visible without splitting UTF-16 surrogate pairs.
export function commandPreview(command: string, query = '') {
  if (command.length <= 100) return command;
  const head = command.slice(0, 60).replace(/[\uD800-\uDBFF]$/, '');
  const tail = command.slice(-40).replace(/^[\uDC00-\uDFFF]/, '');
  const term = query.trim().toLowerCase();
  const preview = head + ' … ' + tail;
  if (!term || head.toLowerCase().includes(term) || tail.toLowerCase().includes(term))
    return preview;

  const folded = command.toLowerCase();
  const match = folded.indexOf(term);
  if (match < 0) return preview;
  // Lowercasing can expand a character (İ), shifting offsets in the original.
  let offset = match;
  if (folded.length !== command.length) {
    offset = 0;
    let seen = 0;
    for (const char of command) {
      seen += char.toLowerCase().length;
      if (seen > match) break;
      offset += char.length;
    }
  }
  const context = Math.max(0, Math.floor((100 - term.length) / 2));
  const start = Math.max(0, Math.min(offset - context, command.length - 100));
  const snippet = command
    .slice(start, start + 100)
    .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
  return (start ? '… ' : '') + snippet + (start + 100 < command.length ? ' …' : '');
}

export function executionLabel(operation: Operation) {
  if (operation.executionMode === 'session') return '当前 Shell';
  if (operation.executionMode === 'subshell') return '独立子 Shell';
  return '';
}

function pad(value: number) {
  return String(value).padStart(2, '0');
}

// Display and filtering use the same local calendar, including DST boundaries.
function localDay(date: Date) {
  if (!Number.isFinite(date.getTime())) return '';
  const year = String(date.getFullYear()).padStart(4, '0');
  return `${year}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function historyTime(createdAt: number, precision: 'seconds' | 'milliseconds' = 'seconds') {
  const date = new Date(createdAt);
  const day = localDay(date);
  if (!day) return '';
  const stamp = `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return precision === 'milliseconds'
    ? stamp + '.' + String(date.getMilliseconds()).padStart(3, '0')
    : stamp;
}

export function elapsedMs(operation: Operation) {
  if (operation.status === 'running' || operation.finishedAt === undefined) return;
  const ms = operation.finishedAt - operation.createdAt;
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

// Preserve snapshot order for ties and leave unmeasured operations at the end.
export function longestFirst(a: Operation, b: Operation) {
  return (elapsedMs(b) ?? -1) - (elapsedMs(a) ?? -1);
}

export function historyExitCodes(operations: Operation[], status: string) {
  const codes = new Set<number>();
  for (const op of operations) {
    if (op.status === 'completed' && op.exitCode !== null) codes.add(op.exitCode);
  }
  // A poll can evict the last match. Keep the selected filter visible until cleared.
  if (status.startsWith('exit:')) codes.add(Number(status.slice(5)));
  return [...codes].sort((a, b) => a - b);
}

export type HistoryField = 'all' | 'command' | 'cwd' | 'id' | 'requestId';

export function filterHistory(
  operations: Operation[],
  historyQuery: string,
  historyStatus: string,
  historyMode = 'all',
  historyDay = '',
  field: HistoryField = 'all',
) {
  const historyTerm = historyQuery.trim().toLowerCase();
  function matches(operation: Operation) {
    // Request IDs are opaque: neither case folding nor prefix matches identify a request.
    if (field === 'requestId') return !historyQuery || operation.requestId === historyQuery;
    if (!historyTerm) return true;
    if (field !== 'all') return operation[field]?.toLowerCase().includes(historyTerm);
    return (
      operation.requestId === historyQuery ||
      operation.command.toLowerCase().includes(historyTerm) ||
      operation.id.toLowerCase().includes(historyTerm) ||
      operation.cwd?.toLowerCase().includes(historyTerm)
    );
  }
  return operations.filter(
    (operation) =>
      (historyMode === 'all' || (operation.executionMode ?? 'unspecified') === historyMode) &&
      (historyStatus === 'all' ||
        operation.status === historyStatus ||
        (historyStatus === 'dropped' && operation.outputDropped) ||
        (operation.status === 'completed' &&
          operation.exitCode !== null &&
          (historyStatus === 'nonzero'
            ? operation.exitCode !== 0
            : historyStatus === `exit:${operation.exitCode}`))) &&
      (!historyDay || localDay(new Date(operation.createdAt)) === historyDay) &&
      matches(operation),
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

// Keep just the neighboring offsets, even for millions of repeated log characters.
export function findOutput(output: string, query: string, selected = 0) {
  if (!query) return;
  const at = output.startsWith(query, selected) ? selected : output.indexOf(query);
  if (at < 0) return;
  return {
    at,
    previous: at === 0 ? -1 : output.lastIndexOf(query, at - 1),
    next: output.indexOf(query, at + 1),
  };
}
