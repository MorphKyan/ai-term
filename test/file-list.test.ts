import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isRemoteFilePath } from '../src/shared.js';
import { fileLabel } from '../web/file-names.js';
import { fileDetails, fileSizeSummary, readEntries, reconcileEntries } from '../web/file-panel.js';

const file = { name: 'a.txt', path: '/a.txt', type: 'file', size: 1, mtime: 0 };

test('edit and transfer paths accept only absolute, distinct file components', () => {
  for (const name of ['/a', '/.hidden', '/ 子目录 / ... ', '/logs/a.b'])
    assert.equal(isRemoteFilePath(name), true);
  for (const name of [null, '', '/', 'a', '/a/', '//a', '/a//b', '/a/./b', '/a/../b', '/a\0b'])
    assert.equal(isRemoteFilePath(name), false);
});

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
    { ...file, name: 'a\0b', path: '/a\0b' },
    file,
  ]) {
    assert.throws(() => readEntries([file, bad], '/'), /目录数据无效/);
  }
  assert.throws(() => readEntries([folder, file], '/work'), /目录数据无效/);
});

test('SFTP snapshots reject missing rows and nonnumeric metadata before rendering', () => {
  for (const row of [
    null,
    { ...file, size: '1' },
    { ...file, mtime: null },
    { ...file, size: Infinity },
  ])
    assert.throws(() => readEntries([row], '/'), /目录数据无效/);
  assert.throws(() => readEntries(new Array(1), '/'), /目录数据无效/);
});

test('only an identical checked listing can reuse its sort and active filters', () => {
  const sibling = { ...file, name: 'b', path: '/b' };
  const initial = readEntries([file, sibling], '/');
  assert.equal(reconcileEntries(initial, structuredClone(initial)), initial);
  for (const next of [
    [],
    [file],
    [sibling, file],
    [file, { ...sibling, name: 'c', path: '/c' }],
    ...[{ type: 'link' }, { size: 0 }, { mtime: 1 }, { mode: 0 }, { uid: 0 }, { gid: 0 }].map(
      (change) => [file, { ...sibling, ...change }],
    ),
  ]) {
    const listing = readEntries(next, '/');
    assert.equal(reconcileEntries(initial, listing), listing);
  }
});

test('SFTP totals cover all matching regular files, not just the first 100 rows', () => {
  const others = ['directory', 'link'].map((type) => ({ ...file, type, size: 4096 }));
  const matches = Array.from({ length: 128 }, () => ({ ...file, size: 8 }));
  assert.equal(fileSizeSummary([...others, ...matches]), '1.0 KiB');
  assert.equal(fileSizeSummary(others), null);
  assert.equal(fileSizeSummary([{ ...file, size: 0 }]), '0 B');
  assert.equal(fileSizeSummary([file, { ...file, size: -1 }]), '大小未知');
});

test('SFTP details strip file type bits, preserve special permissions and distinguish missing metadata from root', () => {
  const [folder] = readEntries(
    [{ ...file, type: 'directory', mode: 0o41777, uid: 0, gid: 101 }],
    '/',
  );
  assert.equal(fileDetails(folder), '修改 未知 · 权限 1777 · UID 0 · GID 101');
  assert.match(
    fileDetails({ ...file, mtime: 1700000000000, mode: 0o100064 }),
    /^修改 (?!未知).+ · 权限 0064 · UID 未知 · GID 未知$/,
  );
  assert.equal(
    fileDetails({ ...file, mtime: 1e30, mode: -1, uid: '0', gid: {} }),
    '修改 未知 · 权限 未知 · UID 未知 · GID 未知',
  );
});

test('SFTP labels distinguish whitespace without changing the remote path', () => {
  const names = ['a b', 'a  b', ' a b', 'a b ', 'a\tb', '"a␣␣b"', 'a ␣b '];
  const rows = readEntries(
    names.map((name) => ({ ...file, name, path: '/' + name })),
    '/',
  );
  const labels = rows.map((row) => fileLabel(row.name));
  assert.equal(labels[0], 'a b');
  assert.equal(labels[1], '"a␣␣b"');
  assert.equal(new Set(labels).size, names.length);
  assert.deepEqual(
    rows.map((row) => row.path),
    names.map((name) => '/' + name),
  );
});

test('SFTP details distinguish files with the same rounded size without claiming unsafe byte counts', () => {
  for (const size of [2048, 2049, Number.MAX_SAFE_INTEGER]) {
    const row = { ...file, size };
    if (size < 2050) assert.equal(fileSizeSummary([row]), '2.0 KiB');
    assert.ok(fileDetails(row).endsWith(' · ' + size + ' 字节'));
  }
  for (const size of [-1, 1023, 2048.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.doesNotMatch(fileDetails({ ...file, size }), /字节/);
  }
  for (const type of ['link', 'directory', 'other']) {
    assert.doesNotMatch(fileDetails({ ...file, type, size: 4096 }), /字节/);
  }
});

test('SFTP details distinguish changes within a minute and show the local UTC offset', () => {
  const mtime = Date.UTC(2026, 10, 1, 5, 30, 15);
  const first = fileDetails({ ...file, mtime });
  assert.notEqual(first, fileDetails({ ...file, mtime: mtime + 1000 }));
  assert.match(first, /GMT/);
  assert.match(first, /\d{2}:\d{2}:15/);
  // The same wall clock hour repeats in New York when daylight saving ends.
  assert.notEqual(first, fileDetails({ ...file, mtime: mtime + 3600000 }));
});

test('SFTP labels expose direction controls and invisible separators without changing names', () => {
  for (const control of ['\u202e', '\u2066', '\u200f', '\u061c', '\u200b', '\ufeff']) {
    const name = '报' + control + '告.txt';
    const escaped = '报\\u' + control.charCodeAt(0).toString(16).padStart(4, '0') + '告.txt';
    const [row] = readEntries([{ ...file, name, path: '/' + name }], '/');
    assert.equal(fileLabel(row.name), '"' + escaped + '"');
    assert.notEqual(fileLabel(row.name), fileLabel(escaped));
    assert.notEqual(fileLabel(row.name), fileLabel('"' + escaped + '"'));
    assert.equal(row.path, '/' + name);
  }
  assert.equal(fileLabel('a\u2067b\u2069'), '"a\\u2067b\\u2069"');
  for (const name of ['报告.txt', '👩‍💻.txt', 'تقرير.txt']) assert.equal(fileLabel(name), name);
});
