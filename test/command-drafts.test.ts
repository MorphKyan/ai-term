import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandBlocker, rememberDraft, type CommandDraft } from '../web/command-drafts.js';

const blank = { command: '', cwd: '', subshell: false };

test('clearing temporary drafts frees slots without evicting unsent work', () => {
  const drafts = new Map<string, CommandDraft>();
  const first = { ...blank, command: 'unsent' };
  rememberDraft(drafts, 'first', first);
  for (let i = 0; i < 30; i++) {
    const key = 'temporary-' + i;
    rememberDraft(drafts, key, { ...blank, command: 'temporary' });
    rememberDraft(drafts, key, blank);
  }
  assert.deepEqual(drafts.get('first'), first);
  assert.equal(drafts.size, 1);
});

test('directory-only and mode-only drafts count toward the 30 most recently edited slots', () => {
  const drafts = new Map<string, CommandDraft>();
  const directory = { ...blank, cwd: '/example' };
  const mode = { ...blank, subshell: true };
  rememberDraft(drafts, 'directory', directory);
  for (let i = 0; i < 29; i++) {
    rememberDraft(drafts, String(i), { ...blank, command: String(i) });
  }
  rememberDraft(drafts, 'directory', directory);
  rememberDraft(drafts, 'mode', mode);
  assert.equal(drafts.size, 30);
  assert.equal(drafts.has('0'), false);
  assert.deepEqual(drafts.get('directory'), directory);
  assert.deepEqual(drafts.get('mode'), mode);
});

test('command hints distinguish connection readiness from ownership in both shell modes', () => {
  const ready = { status: 'ready' } as const;
  const occupied = {
    ...ready,
    lease: { owner: 'example', kind: 'human', expiresAt: 100 },
  } as const;
  for (const subshell of [false, true]) {
    assert.match(commandBlocker(undefined, false, subshell)!, /先连接/);
    assert.match(commandBlocker({ status: 'needs_host_verification' }, false, subshell)!, /指纹/);
    assert.match(commandBlocker({ status: 'recovering' }, true, subshell)!, /中断确认中/);
    assert.match(commandBlocker(occupied, false, subshell)!, /等待释放/);
    assert.equal(commandBlocker(occupied, true, subshell), undefined);
  }
  assert.match(commandBlocker(ready, false, false)!, /接管终端/);
  assert.equal(commandBlocker(ready, false, true), undefined);
});
