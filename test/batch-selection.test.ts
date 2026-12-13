import assert from 'node:assert/strict';
import { test } from 'node:test';
import { batchReport, batchSelection, retainEnabled } from '../web/batch-selection.js';

test('keeping visible checks removes hidden selections even after clearing filters', () => {
  const selected = ['z', 'hidden', 'a'];
  const { visibleSelection, hiddenSelection } = batchSelection(['a', 'b', 'z'], selected);
  assert.deepEqual(visibleSelection, ['a', 'z']);
  assert.deepEqual(hiddenSelection, ['hidden']);
  const restored = batchSelection(['z', 'hidden', 'a', 'b'], visibleSelection);
  assert.deepEqual(restored.visibleSelection, ['z', 'a']);
  assert.equal(restored.checked.has('hidden'), false);
  assert.deepEqual(selected, ['z', 'hidden', 'a']);
});

test('a filter hiding every check yields no batch targets', () => {
  const { visibleSelection, hiddenSelection } = batchSelection(['other'], ['one', 'two']);
  assert.deepEqual(visibleSelection, []);
  assert.deepEqual(hiddenSelection, ['one', 'two']);
});

test('select all toggles only the visible eligible scope, preserving hidden checks', () => {
  const names = ['z', 'a'];
  const some = batchSelection(names, ['a', 'hidden']);
  assert.equal(some.allVisible, false);
  const all = batchSelection(names, some.toggleVisible());
  assert.equal(all.allVisible, true);
  assert.deepEqual(all.visibleSelection, names);
  assert.deepEqual(all.toggleVisible(), ['hidden']);
  const none = batchSelection([], all.toggleVisible());
  assert.equal(none.allVisible, false);
  assert.deepEqual(none.toggleVisible(), ['hidden']);
});

test('completed batches distinguish skipped and occupied targets without losing details', () => {
  const results = [
    { asset: 'a', outcome: '已连接' },
    { asset: 'b', outcome: '已跳过' },
    { asset: 'c', outcome: '资产已移除或停用，已跳过' },
    { asset: 'd', outcome: '复用已有连接（占用中）' },
  ];
  const report = batchReport({ assets: ['a', 'b', 'c', 'd'], results });
  assert.equal(report.summary, '已连接 1 · 已跳过 2 · 复用连接（占用中） 1');
  assert.deepEqual(report.rows(), results);
  assert.equal(report.counts.get('已跳过'), 2);
  assert.deepEqual(report.rows('已跳过'), results.slice(1, 3));
});

test('unrecorded and unfamiliar results never count as a success or skip', () => {
  const result = { asset: 'constructor', outcome: '新状态' };
  const report = batchReport({ assets: ['a', 'constructor', 'c'], results: [result] });
  assert.equal(report.summary, '无结果记录 2 · 其他结果 1');
  assert.deepEqual(report.rows(), [
    { asset: 'a', outcome: '无结果记录' },
    result,
    { asset: 'c', outcome: '无结果记录' },
  ]);
});

test('snapshots drop disabled and removed checks only, preserving order and unchanged state', () => {
  const base = { ip: '192.0.2.1', bastion: 'fixture' };
  const assets = [
    { ...base, name: 'constructor' },
    { ...base, name: 'disabled', enabled: false },
    { ...base, name: 'hidden', enabled: true },
  ];
  const selected = ['hidden', 'disabled', 'removed', 'constructor'];
  const kept = retainEnabled(selected, assets);
  assert.deepEqual(kept, ['hidden', 'constructor']);
  assert.deepEqual(selected, ['hidden', 'disabled', 'removed', 'constructor']);
  assert.equal(retainEnabled(kept, assets), kept);
  assert.deepEqual(retainEnabled(kept, []), []);
});

test('filtered report rows preserve asset order and use the last recorded outcome', () => {
  const report = batchReport({
    assets: ['x', 'constructor', 'z', 'a'],
    results: [
      { asset: 'a', outcome: '已跳过' },
      { asset: 'x', outcome: '已连接' },
      { asset: 'x', outcome: '已跳过' },
      { asset: 'unrelated', outcome: '已连接' },
    ],
  });
  assert.equal(report.summary, '已跳过 2 · 无结果记录 2');
  assert.deepEqual(
    report.rows('已跳过').map((r) => r.asset),
    ['x', 'a'],
  );
  assert.deepEqual(
    report.rows('无结果记录').map((r) => r.asset),
    ['constructor', 'z'],
  );
  assert.deepEqual(report.rows('已连接'), []);
});
