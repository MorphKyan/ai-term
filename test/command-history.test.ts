import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Operation } from '../src/shared.js';
import { filterHistory } from '../web/command-history.js';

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
});
