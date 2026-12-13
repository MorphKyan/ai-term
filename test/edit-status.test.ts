import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editPollMs, stopEditWarning } from '../web/edit-status.js';

test('only recent, confirmed clean edits can stop without a warning', () => {
  for (const status of ['监听中', '已同步 14:20:15']) {
    assert.equal(stopEditWarning('/a', status, 0, editPollMs), undefined);
    for (const checkedAt of [undefined, 0]) {
      assert.match(
        stopEditWarning('/a', status, checkedAt, 2 * editPollMs)!,
        /状态未确认.*\/a.*未同步/,
      );
    }
  }
  for (const status of [
    '已同步  ',
    '待同步',
    '上传中',
    '同步失败，修复后重新保存。',
    '编辑器退出异常',
    '未知',
  ]) {
    assert.match(stopEditWarning('/a', status, 0, 1)!, /\/a.*未同步/);
  }
});
