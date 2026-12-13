import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Operation } from '../src/shared.js';
import {
  commandPreview,
  findOutput,
  historyExitCodes,
  filterHistory,
  historyTime,
  mergeSnapshot,
} from '../web/command-history.js';

test('history distinguishes identical commands by requested directory alongside exit status', () => {
  const base: Operation = {
    id: 'first',
    asset: 'example',
    command: 'pwd',
    status: 'completed',
    exitCode: 0,
    createdAt: 1,
    outputDropped: false,
  };
  const success = { ...base, id: 'second', cwd: '/srv/Web' };
  const failure = { ...success, id: 'third', exitCode: 1 };
  const rows = [failure, success, base];
  assert.deepEqual(filterHistory(rows, { query: ' /SRV/web ' }), [failure, success]);
  assert.deepEqual(filterHistory(rows, { query: 'web', status: 'nonzero' }), [failure]);
  assert.deepEqual(filterHistory(rows, { query: 'PWD' }), rows);
  assert.deepEqual(filterHistory(rows, { query: 'FIRST' }), [base]);

  const overlap = [success, { ...base, command: 'ls /srv/Web' }, { ...failure, id: 'web' }];
  const scoped = (field: 'command' | 'cwd' | 'id', term = ' WEB ', status = 'all') =>
    filterHistory(overlap, { query: term, status, field });
  assert.deepEqual(scoped('command'), [overlap[1]]);
  assert.deepEqual(scoped('cwd'), [success, overlap[2]]);
  assert.deepEqual(scoped('cwd', 'web', 'nonzero'), [overlap[2]]);
  assert.deepEqual(scoped('id'), [overlap[2]]);
  assert.deepEqual(scoped('cwd', '  '), overlap);

  const session = { ...success, executionMode: 'session' as const };
  const subshell = { ...failure, executionMode: 'subshell' as const };
  const mixed = [session, subshell, base];
  assert.deepEqual(filterHistory(mixed, { mode: 'unspecified' }), [base]);
  assert.deepEqual(filterHistory(mixed, { query: 'web', status: 'nonzero', mode: 'session' }), []);
  assert.deepEqual(filterHistory(mixed, { query: 'web', status: 'nonzero', mode: 'subshell' }), [
    subshell,
  ]);
  assert.deepEqual(filterHistory(mixed, { query: 'first', mode: 'session' }), []);
  const dropped = { ...session, outputDropped: true };
  const partial = { ...base, status: 'unknown' as const, exitCode: null, outputDropped: true };
  const capped = [subshell, dropped, partial];
  assert.deepEqual(filterHistory(capped, { status: 'dropped' }), [dropped, partial]);
  assert.deepEqual(filterHistory(capped, { query: 'web', status: 'dropped', mode: 'session' }), [
    dropped,
  ]);
});

test('exact exit filters only match completed commands and survive history rotation', () => {
  const row: Operation = {
    id: 'one',
    asset: 'example',
    command: 'grep',
    status: 'completed',
    exitCode: 2,
    createdAt: 1,
    outputDropped: false,
    executionMode: 'session',
  };
  const ok = { ...row, id: 'two', exitCode: 0 };
  const rows = [
    { ...row, id: 'three', exitCode: 127 },
    row,
    ok,
    { ...row, id: 'four', command: 'diff' },
    { ...row, id: 'five', exitCode: null },
    { ...row, id: 'six', status: 'interrupted' as const, exitCode: 2 },
    { ...row, id: 'seven', status: 'unknown' as const, exitCode: 7 },
  ];
  assert.deepEqual(historyExitCodes(rows, 'all'), [0, 2, 127]);
  assert.deepEqual(historyExitCodes(rows, 'exit:9'), [0, 2, 9, 127]);
  assert.deepEqual(filterHistory(rows, { status: 'exit:9' }), []);
  assert.deepEqual(filterHistory(rows, { status: 'exit:0' }), [ok]);
  assert.deepEqual(filterHistory(rows, { query: 'grep', status: 'exit:2', mode: 'session' }), [
    row,
  ]);
  assert.deepEqual(filterHistory(rows, { query: 'grep', status: 'exit:2', mode: 'subshell' }), []);
});

test('late reads cannot erase a running operation’s confirmed output loss', () => {
  const early = {
    id: 'op',
    asset: 'example',
    command: 'demo',
    status: 'running' as const,
    exitCode: null,
    createdAt: 1,
    outputDropped: false,
    output: 'prefix',
    cursor: 6,
    totalBytes: 12,
    truncated: true,
  };
  const limit = 64 * 1024 * 1024;
  const poll = { ...early, outputDropped: true, totalBytes: limit };
  const delayedPage = { ...early, output: 'prefixsuffix', cursor: 12, truncated: false };
  const merged = mergeSnapshot(poll, delayedPage);
  assert.equal(merged.outputDropped, true);
  assert.equal(merged.output, 'prefixsuffix');
  assert.equal(merged.totalBytes, limit);
  assert.equal(merged.truncated, true);
  assert.deepEqual(mergeSnapshot(delayedPage, poll), merged);
  assert.equal(mergeSnapshot(early, delayedPage).outputDropped, false);
  const page = { ...delayedPage, output: 'suffix' };
  assert.deepEqual(mergeSnapshot(poll, page, 6), merged);
  assert.equal(mergeSnapshot(merged, page, 6), merged);
  // A page may contain only cleaned control bytes, but its cursor still advances.
  const cleaned = mergeSnapshot(early, { ...page, output: '' }, 6);
  assert.equal(cleaned.output, 'prefix');
  assert.equal(cleaned.cursor, 12);
});

test('history dates use local midnight and narrow other filters without dropping undated rows by default', () => {
  const midnight = new Date(2026, 0, 1).getTime();
  const row: Operation = {
    id: 'first',
    asset: 'example',
    command: 'pwd',
    status: 'completed',
    exitCode: 1,
    createdAt: midnight - 1,
    outputDropped: false,
    executionMode: 'session',
  };
  const later = { ...row, id: 'second', createdAt: midnight };
  const invalid = { ...row, id: 'third', createdAt: 1e20 };
  const rows = [later, row, invalid];
  assert.equal(historyTime(row.createdAt), '2025-12-31 23:59:59');
  assert.equal(historyTime(midnight), '2026-01-01 00:00:00');
  assert.equal(historyTime(invalid.createdAt), '');
  assert.equal(historyTime(row.createdAt, 'milliseconds'), '2025-12-31 23:59:59.999');
  assert.equal(historyTime(midnight + 5, 'milliseconds'), '2026-01-01 00:00:00.005');
  assert.equal(historyTime(invalid.createdAt, 'milliseconds'), '');
  assert.deepEqual(
    filterHistory(rows, { query: 'pwd', status: 'nonzero', mode: 'session', day: '2025-12-31' }),
    [row],
  );
  assert.deepEqual(
    filterHistory(rows, { query: 'pwd', status: 'nonzero', mode: 'subshell', day: '2026-01-01' }),
    [],
  );
  assert.deepEqual(filterHistory(rows, { day: '2026-01-01' }), [later]);
  assert.deepEqual(filterHistory(rows), rows);
});

test('day matching follows the exact displayed date at local leap-day boundaries', () => {
  const start = new Date(2024, 1, 29).getTime();
  const end = new Date(2024, 2, 1).getTime();
  const rows = [start - 1, start, end - 1, end].map((createdAt, i): Operation => ({
    id: String(i),
    asset: 'demo',
    command: 'fixture',
    status: 'completed',
    exitCode: 0,
    createdAt,
    outputDropped: false,
  }));
  assert.deepEqual(filterHistory(rows, { day: '2024-02-29' }), rows.slice(1, 3));
  assert.deepEqual(filterHistory(rows, { day: '2024-2-29' }), []);
});

test('slowest first ranks measured durations, not end times, without reordering ties or the source', () => {
  const row: Operation = {
    id: 'first',
    asset: 'demo',
    command: 'pwd',
    createdAt: 10,
    status: 'completed',
    exitCode: 0,
    outputDropped: false,
  };
  const rows = [
    row,
    { ...row, id: 'zero', finishedAt: 10 },
    { ...row, id: 'invalid', finishedAt: 8 },
    { ...row, id: 'a', finishedAt: 30 },
    { ...row, id: 'b', createdAt: 20, finishedAt: 40 },
    { ...row, id: 'running', status: 'running' as const, finishedAt: 900 },
    { ...row, id: 'slow', createdAt: 1, finishedAt: 25 },
  ];
  const sorted = filterHistory(rows, { sort: 'duration' });
  assert.deepEqual(
    filterHistory(rows, { status: 'completed', sort: 'oldest' }).map((op) => op.id),
    ['slow', 'first', 'zero', 'invalid', 'a', 'b'],
  );
  assert.deepEqual(
    sorted.map((o) => o.id),
    ['slow', 'a', 'b', 'zero', 'first', 'invalid', 'running'],
  );
  assert.equal(rows[0], row);
});

test('history previews distinguish long commands without splitting surrogate pairs', () => {
  const short = 'a'.repeat(100);
  assert.equal(commandPreview(short), short);
  assert.equal(commandPreview(short + 'A'), 'a'.repeat(60) + ' … ' + 'a'.repeat(39) + 'A');
  const head = '前'.repeat(59);
  const tail = '后'.repeat(39);
  assert.equal(commandPreview(head + '😀中😀' + tail), head + ' … ' + tail);
});

test('history search reveals a hidden match without expanding the entire command', () => {
  const command = 'x'.repeat(130) + 'Find[Me]' + 'y'.repeat(140);
  const preview = commandPreview(command, ' find[ME] ');
  assert.ok(preview.includes('Find[Me]'));
  assert.ok(preview.length <= 106);
  for (const query of ['', 'xxx', 'yy', 'other-directory']) {
    assert.equal(commandPreview(command, query), commandPreview(command));
  }
  const unicode = 'İ'.repeat(120) + '😀'.repeat(50) + 'TARGET' + '😀'.repeat(50);
  const snippet = commandPreview(unicode, 'target');
  assert.ok(snippet.includes('TARGET'));
  assert.equal(Buffer.from(snippet).toString(), snippet);
});

test('loaded output search is literal, bounded, and follows appended text', () => {
  const log = '😀[.*] end [.';
  assert.deepEqual(findOutput(log, '[.*]'), { at: 2, previous: -1, next: -1 });
  const more = log + '*]';
  assert.deepEqual(findOutput(more, '[.*]', 2), { at: 2, previous: -1, next: 11 });
  assert.deepEqual(findOutput(more, '[.*]', 11), { at: 11, previous: 2, next: -1 });
  assert.deepEqual(findOutput(log, '[.*]', 11), findOutput(log, '[.*]'));
  assert.deepEqual(findOutput('aaaa', 'aa', 1), { at: 1, previous: 0, next: 2 });
  assert.equal(findOutput(log, ''), undefined);
  assert.equal(findOutput(log, 'END'), undefined);
  assert.equal(findOutput(log, ' end ')?.at, 6);
});

test('recover by exact request ID even after the pending UI is gone', () => {
  const op: Operation = {
    id: 'same',
    asset: 'demo',
    command: 'same',
    status: 'completed',
    exitCode: 0,
    createdAt: 1,
    outputDropped: false,
  };
  const target = { ...op, id: 'wanted', requestId: 'same' };
  const rows = [
    op,
    target,
    { ...op, id: 'other', requestId: 'Same' },
    { ...op, id: 'longer', requestId: 'same-2' },
  ];
  const search = (query: string, status = 'all') =>
    filterHistory(rows, { query, status, field: 'requestId' });
  assert.deepEqual(search('same'), [target]);
  assert.deepEqual(search('sam'), []);
  assert.deepEqual(filterHistory(rows, { query: 'same-2' }), [rows[3]]);
  assert.deepEqual(search('same', 'nonzero'), []);
  assert.deepEqual(search(''), rows);
});
