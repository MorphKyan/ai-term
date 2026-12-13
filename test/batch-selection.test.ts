import assert from 'node:assert/strict';
import { test } from 'node:test';
import { batchSelection } from '../web/batch-selection.js';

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
