import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readEntries } from '../web/file-panel.js';

const file = { name: 'a.txt', path: '/a.txt', type: 'file', size: 1, mtime: 0 };

test('SFTP rows bind the displayed basename to the requested directory', () => {
  const folder = { ...file, name: ' 子目录 ', path: '/work/ 子目录 ', type: 'directory' };
  assert.deepEqual(readEntries([file], '/'), [file]);
  assert.deepEqual(readEntries([folder], '/work'), [folder]);
  for (const bad of [
    { ...file, path: '/b.txt' },
    { ...file, path: '/other/a.txt' },
    { ...file, name: 'other/a.txt', path: '/other/a.txt' },
    { ...file, name: '..', path: '/..' },
    { ...file, name: '.', path: '/.' },
    { ...file, name: '', path: '/' },
    file,
  ]) {
    assert.throws(() => readEntries([file, bad], '/'), /目录数据无效/);
  }
  assert.throws(() => readEntries([folder, file], '/work'), /目录数据无效/);
});
