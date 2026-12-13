import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Operation } from '../src/shared.js';
import { filterHistory, mergeSnapshot } from '../web/command-history.js';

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
  assert.deepEqual(filterHistory(rows, ' /SRV/web ', 'all'), [failure, success]);
  assert.deepEqual(filterHistory(rows, 'web', 'nonzero'), [failure]);
  assert.deepEqual(filterHistory(rows, 'PWD', 'all'), rows);
  assert.deepEqual(filterHistory(rows, 'FIRST', 'all'), [base]);

  const session = { ...success, executionMode: 'session' as const };
  const subshell = { ...failure, executionMode: 'subshell' as const };
  const mixed = [session, subshell, base];
  assert.deepEqual(filterHistory(mixed, '', 'all', 'unspecified'), [base]);
  assert.deepEqual(filterHistory(mixed, 'web', 'nonzero', 'session'), []);
  assert.deepEqual(filterHistory(mixed, 'web', 'nonzero', 'subshell'), [subshell]);
  assert.deepEqual(filterHistory(mixed, 'first', 'all', 'session'), []);
  const dropped = { ...session, outputDropped: true };
  const partial = { ...base, status: 'unknown' as const, exitCode: null, outputDropped: true };
  const capped = [subshell, dropped, partial];
  assert.deepEqual(filterHistory(capped, '', 'dropped'), [dropped, partial]);
  assert.deepEqual(filterHistory(capped, 'web', 'dropped', 'session'), [dropped]);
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
});
