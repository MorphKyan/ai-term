import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileSizeSummary, readEntries } from '../web/file-panel.js';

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

test('SFTP totals cover all matching regular files, not just the first 100 rows', () => {
  const others = ['directory', 'link'].map((type) => ({ ...file, type, size: 4096 }));
  const matches = Array.from({ length: 128 }, () => ({ ...file, size: 8 }));
  assert.equal(fileSizeSummary([...others, ...matches]), '1.0 KiB');
  assert.equal(fileSizeSummary(others), null);
  assert.equal(fileSizeSummary([{ ...file, size: 0 }]), '0 B');
  assert.equal(fileSizeSummary([file, { ...file, size: -1 }]), '大小未知');
});
