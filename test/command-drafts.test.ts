import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rememberDraft, type CommandDraft } from '../web/command-drafts.js';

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
