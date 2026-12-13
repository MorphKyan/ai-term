import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareUpload } from '../web/file-names.js';

const draft = (...names: string[]) =>
  prepareUpload(
    names.map((name) => new File([], name)),
    '/work',
  );

test('upload preflight detects nonadjacent collisions without changing names or order', () => {
  const names = ['一.txt', 'b.txt', '一.txt', 'b.txt'];
  const { warning, files } = draft(...names);
  assert.match(warning!, /文件名重复：一.txt/);
  assert.deepEqual(
    files.map(({ file }) => file.name),
    names,
  );
});

test('reselection checks the new batch independently with exact remote names', () => {
  assert.match(draft('a', 'a').warning!, /文件名重复/);
  const { warning, files } = draft('a', 'A', ' a');
  assert.equal(warning, undefined);
  assert.deepEqual(
    files.map(({ path }) => path),
    ['/work/a', '/work/A', '/work/ a'],
  );
});

test('each uploaded name must be a single nonempty path component', () => {
  for (const name of ['', '.', '..', 'nested/file', 'a\0b'])
    assert.match(draft('first', name).warning!, /文件名无效/);
});
