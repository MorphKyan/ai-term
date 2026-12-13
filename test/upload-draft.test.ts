import assert from 'node:assert/strict';
import { test } from 'node:test';
import { duplicateUploadName } from '../web/upload-draft.js';

test('upload preflight detects nonadjacent collisions without changing names or order', () => {
  const names = ['一.txt', 'b.txt', '一.txt', 'b.txt'];
  const files = names.map((name) => ({ name }));
  assert.equal(duplicateUploadName(files), '一.txt');
  assert.deepEqual(
    files.map((file) => file.name),
    names,
  );
});

test('reselection checks the new batch independently with exact remote names', () => {
  assert.equal(duplicateUploadName([{ name: 'a' }, { name: 'a' }]), 'a');
  assert.equal(duplicateUploadName([{ name: 'a' }, { name: 'A' }, { name: ' a' }]), undefined);
});
